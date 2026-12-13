import crypto from "node:crypto";
import { GuardError } from "./ai";
import { dataTokenSet } from "./dataRoutine";
import { db, getSettings } from "./db";
import { notifyHuman } from "./liveNotify";
import { DEV_DESIGN_MAX, PRECHECK_STOP_MAX, askAfterPrecheck, continuedAfterStop, devDesignOutOk, devDesignPrompt, devDesignResult, getProject, logEvent, projectTitle, saveDevRequest, writeDevDesign } from "./loop";
import { RoutineFireError, atMs, fireRoutine, routineConfigured, type Fetch } from "./routine";

// ツールの設計書を、クラウドの Claude Code（ルーティン「案件の設計書を書く」）に書いてもらう（12/13 に運営者が決めた）
// 前は API の AI（Opus）が1回の呼び出しで書き切っていた（1回 約26円）。手元で試すと、ルーティンのように時間をかけて調べ・計算してから書くと、
// #95（宝くじ開封機）で「だれが開けても回収率は約30%で、結果が人ごとに違わない」と分かり、面白さの置き場を変えられた。API の設計書は、そこに気づいていなかった
// 書く指示は API と同じ（devDesignPrompt）。ルーティンには、調べる・計算する・試作する・遊んだつもりで確かめる、を足して頼む
// 入った設計書は、これまでどおり開発待ちになり、ツールを作るルーティンが作る。2回頼んでも入らない・起動できないときは、API の AI で書く（止まったままにしない）
// - 起動の URL とトークン: CLAUDE_DESIGN_ROUTINE_FIRE_URL・CLAUDE_DESIGN_ROUTINE_TOKEN（Railway の変数）
// - ルーティンがダッシュボードに入る合言葉: データを作るルーティンと同じ LAB_DATA_TOKEN（どちらも外のサイトを読むルーティンで、できることを頼んだ依頼の読み書きだけにしている）

const URL_VAR = "CLAUDE_DESIGN_ROUTINE_FIRE_URL";
const TOKEN_VAR = "CLAUDE_DESIGN_ROUTINE_TOKEN";
const WORK_MS = 90 * 60 * 1000; // 頼んでから入れるまでの、作業中とみなす時間
const AUTO_TRIES = 2; // 最初の1回と、入らなかったときの頼み直し1回。使い切ったら API で書く
export const DESIGN_ROUTINE_PER_DAY = 8; // 24時間に頼む数（頼み直しも数える）。超えた分は、次の日に回さず API で書く
const FIRE_TRIES = 3; // 起動できなかったときに、続けて試す回数（使い切ったら API で書く）
const FIRE_WAIT_MS = 30 * 60 * 1000;
const API_LEASE_MS = 15 * 60 * 1000; // API の AI で書き始めてから、終わらなければ止まったとみなして拾い直すまでの時間（デプロイなどで途中で止まったとき）

export type DesignJob = {
  id: number; created_at: string; project_id: number; status: "waiting" | "done" | "api" | "gone" | "failed";
  instruction: string | null; comment: string | null; prev: string | null; job_key: string | null;
  routine_at: string | null; routine_url: string | null; routine_tries: number; fire_errors: number; fire_retry_at: number; api_at: number; error: string | null;
};

export const designRoutineConfigured = () => routineConfigured(URL_VAR, TOKEN_VAR) && dataTokenSet();
export const designRoutineOn = () => { const s = getSettings(); return designRoutineConfigured() && s.toolRoutineAuto && !s.killSwitch; };
export const designWorking = (j: Pick<DesignJob, "status" | "routine_at">, now = Date.now()) => j.status === "waiting" && !!j.routine_at && now - atMs(j.routine_at) < WORK_MS;

const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const designJob = (id: number) => db().prepare("SELECT * FROM design_jobs WHERE id = ?").get(id) as DesignJob | undefined;
// 合い札を持つ作業だけが、その依頼を読み書きできる（頼み直すと新しい合い札になる。入れ終わった・置き換えた・API で書いた依頼には届かない）
export function designJobOk(j: DesignJob | undefined, key: string | null): j is DesignJob {
  return !!j && j.status === "waiting" && !!key && !!j.job_key && crypto.timingSafeEqual(Buffer.from(hash(key)), Buffer.from(j.job_key));
}
export class DesignJobGone extends Error { constructor() { super("この依頼は、もう処理されています"); } }

// 同じ案件の、まだ入っていない依頼を置き換える（新しい指示が来たとき。ルーティンでも API でも、古い依頼の答えは保存しない）
export function dropDesignJobs(projectId: number): void {
  db().prepare("UPDATE design_jobs SET status = 'gone' WHERE project_id = ? AND status IN ('waiting', 'api')").run(projectId);
}

// 設計書を書く依頼を残す（requestDev から）。同じ案件の前の依頼は、新しい指示で置き換える
export function queueDesignJob(projectId: number, o: { instruction?: string; comment?: string; prev?: string | null }): number {
  const id = db().transaction(() => {
    dropDesignJobs(projectId);
    return Number(db().prepare("INSERT INTO design_jobs (project_id, instruction, comment, prev) VALUES (?, ?, ?, ?)").run(projectId, o.instruction ?? null, o.comment ?? null, o.prev ?? null).lastInsertRowid);
  })();
  logEvent(projectId, "system", "design-routine-queued", "設計書を書くのを、クラウドの Claude Code（ルーティン）に頼みます（調べる・計算する・試してから書きます）");
  return id;
}

// 書く前の下調べで「作らない方がよい」と止めてよい依頼か（12/13 に運営者が決めた）
// 止めてよいのは、最初の設計書だけ。運営者の指示で書く・前の設計書を直す・運営者が止めた案をこのまま作ると決めたあとは、止めずに書く
export const canStopDesign = (j: Pick<DesignJob, "project_id" | "comment" | "prev">) => !j.comment && !j.prev && !continuedAfterStop(j.project_id);

// ルーティンに足して頼むこと（API の設計担当と同じ指示の、あとに付ける）
// 関数にしている: loop.ts と互いに読み込むので、読み込みの途中で loop.ts の値（DEV_DESIGN_MAX）を使わないように
// fix: 運営者の指示がない依頼（アイデアを直すかは、下調べで決める）。canStop: 作らない方がよいと止めてよい依頼
export const designRoutineExtra = (fix = false, canStop = false) => `- 書く前に、時間をかけて確かめてよい（それが、クラウドに頼む理由）
  1. 本物の数字・データ・確率を使う作品は、公開の情報で調べ、コードで計算して、結果の出方（人ごとにどれくらい違うか・珍しい結果がどのくらい出るか）を確かめる。だれがやってもほぼ同じ結果になるなら、差がつく所に面白さを移す
  2. 売りの瞬間が見た目・動き・手ざわりなら、小さな HTML かコードで試作して、使えるライブラリで出せるかを確かめる（試作は送らない。分かったことを設計書に書く）
  3. 遊ぶ人として3回遊んだつもりで、選ぶ・迷う所があるか、全部押せば済む・ボタンを押すと結果が出るだけになっていないか、名乗る遊びの形の気持ちよさがあるかを確かめる。足りなければ、設計書の中で直す
- 確かめたことは、設計書（design）の最後に「## 書く前に確かめたこと」として短く書く（調べた出典・計算の結果・試作で分かったこと）。設計書は全体で${DEV_DESIGN_MAX.toLocaleString("en-US")}文字以内${fix ? `
- 下調べで、アイデアの芯（名前・困りごと・何ができるか・作り込む所・仮説）が弱い・ずれていると分かり、直せば面白くなるなら、直してから設計書を書き、JSON に "idea": {"title":"","problem":"","solution":"","deep_plan":"","hypothesis":""}（変える項目だけ）を足す。誰向けとねらいは変えない。直した値は、元の文の書き方（長さ・無料・登録なしなどの決まり）に合わせる。直したことと理由は「## 書く前に確かめたこと」に書く。直さないときは idea を書かない` : ""}${canStop ? `
- 直しても面白くならないと分かったとき（だれがやっても結果がほぼ同じで差を付ける所がない・名乗る遊びの形が出せない・要る本物のデータが手に入らない など）は、設計書を書かずに {"stop":"作らない方がよい理由"} だけを POST する（${PRECHECK_STOP_MAX.toLocaleString("en-US")}文字以内。確かめたこと・数字・出典を入れる）。運営者が、このまま作る・直して作る・見送るを決める。直せば良くなる見込みがあるなら、止めずに直して書く` : ""}
- 答えは、上の「出力はJSONのみ」の形の JSON を、本文として POST する${fix || canStop ? `（${[fix ? "idea を足す" : "", canStop ? "止めるときは stop だけを送る" : ""].filter(Boolean).join("・")}のは、この節に書いた例外）` : ""}`;

// ルーティンが読む依頼文
export function designRequestText(j: DesignJob): string {
  const p = getProject(j.project_id)!;
  const { system, user } = devDesignPrompt(p, j.comment ?? undefined, j.prev);
  return `案件 #${p.id}「${p.title}」のツールの設計書を書いてください。

## 書き方（API の設計担当に渡しているものと同じ指示）
${system}

## 材料
${user}

## クラウドで書くときに足すこと
${designRoutineExtra(!j.comment, canStopDesign(j))}`;
}

// ルーティンが書いた設計書を入れ、開発待ちにする。形が合わなければ理由を投げる（直して入れ直せる）
// 緊急停止の間は、依頼も合い札も変えずに断る（止めたのを解いたら、入れ直せる）
export class DesignPaused extends Error { constructor() { super("緊急停止中です。依頼は消えていません。しばらくしてから入れ直してください"); } }

export function submitRoutineDesign(j: DesignJob, body: unknown): { chars: number; stopped?: true } {
  const p = getProject(j.project_id);
  if (!p) throw new DesignJobGone();
  if (getSettings().killSwitch) throw new DesignPaused();
  if (typeof body === "object" && body !== null && !Array.isArray(body) && Object.hasOwn(body, "stop")) return stopRoutineDesign(j, body as { stop: unknown; design?: unknown });
  const comment = j.comment ?? undefined;
  const spread = p.aim === "spread" && p.kind === "tool";
  // 運営者の指示がない依頼では、下調べに合わせてアイデアを直してよい（書いたなら形を確かめる）
  const mayIdea = !comment;
  if (!devDesignOutOk(body, spread, comment, mayIdea)) {
    throw new Error(`JSON の形が違います。design（設計書の文字・空でない）${spread ? "・moment（what・real・how・checks がちょうど3つ・missing）" : ""}${comment ? "・idea（直す項目だけの {} か null）" : "（idea を書くなら、決めた項目名の文字だけ）"}を書いてください`);
  }
  const out = devDesignResult(body, spread, comment, mayIdea);
  db().transaction(() => {
    // クラウドの作業はこれで終わったので、作業中の枠（routine_at）も空ける
    if (!db().prepare("UPDATE design_jobs SET status = 'done', job_key = NULL, routine_at = NULL WHERE id = ? AND status = 'waiting' AND job_key = ?").run(j.id, j.job_key).changes) throw new DesignJobGone();
    saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, comment, out.moment);
    logEvent(j.project_id, "ai", "design-routine-done", `クラウドの Claude Code（ルーティン）が、設計書を書きました（${out.design.length.toLocaleString("en-US")}文字）`);
  })();
  return { chars: out.design.length };
}

// 下調べで「作らない方がよい」と止めたとき: 依頼を終え、運営者の判断待ちに出す（止めてよい依頼だけ）
function stopRoutineDesign(j: DesignJob, body: { stop: unknown; design?: unknown }): { chars: number; stopped: true } {
  if (Object.keys(body).some((k) => k !== "stop")) throw new Error("止めるときは、{\"stop\": \"理由\"} だけを送ってください（design・idea などは一緒に送らない）");
  if (!canStopDesign(j)) throw new Error("この依頼では止められません（運営者の指示で書く・前の設計書を直す・運営者がこのまま作ると決めた案件）。設計書を書いてください");
  const reason = typeof body.stop === "string" ? body.stop.trim() : "";
  if (!reason) throw new Error("stop には、作らない方がよい理由を文字で書いてください");
  if (reason.length > PRECHECK_STOP_MAX) throw new Error(`stop は${PRECHECK_STOP_MAX.toLocaleString("en-US")}文字以内にしてください（今は${reason.length.toLocaleString("en-US")}文字）`);
  db().transaction(() => {
    if (!db().prepare("UPDATE design_jobs SET status = 'done', job_key = NULL, routine_at = NULL WHERE id = ? AND status = 'waiting' AND job_key = ?").run(j.id, j.job_key).changes) throw new DesignJobGone();
    logEvent(j.project_id, "ai", "design-routine-stop", "クラウドの Claude Code（ルーティン）が、設計書を書く前の下調べで、作らない方がよいと判断しました。運営者の判断待ちに出します");
    askAfterPrecheck(j.project_id, reason);
  })();
  return { chars: 0, stopped: true };
}

// ルーティンで書けなかったとき、API の AI で書く依頼にする（これ以降、ルーティンには頼まない）
function toApi(j: DesignJob, why: string): void {
  db().prepare("UPDATE design_jobs SET status = 'api', job_key = NULL, api_at = 0, error = ? WHERE id = ? AND status = 'waiting'").run(why, j.id);
}

type DesignOut = Awaited<ReturnType<typeof writeDevDesign>>;

// API の AI で書く（これまでの書き方）。保存は、その依頼がまだ最新で自分が書いていて、緊急停止でない時だけにする
// 見回りから書くとき: AI を呼べない間（緊急停止・予算の上限）と、書き終えたら緊急停止だった時は、書き始めを取り消して、あとで書く
// direct: ルーティンを使わず、指示を受けたその場で書くとき（requestDev から）。AI を呼べないときも含め、書けなかった理由は投げ返す
// （呼んだ側が、元の開発待ち・人の作業待ちに戻す。これまでの決まり。運営者がもう一度指示できるように）
async function runApiDesign(j: DesignJob, now: number, write: () => Promise<DesignOut>, direct: boolean): Promise<void> {
  const why = j.error ?? "クラウドの Claude Code で書けませんでした";
  let out: DesignOut;
  try {
    out = await write();
  } catch (e) {
    if (e instanceof GuardError && !direct) {
      db().prepare("UPDATE design_jobs SET api_at = 0 WHERE id = ? AND status = 'api' AND api_at = ?").run(j.id, now);
      return;
    }
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    if (!db().prepare("UPDATE design_jobs SET status = 'failed', error = ? WHERE id = ? AND status = 'api' AND api_at = ?").run(direct ? msg : `${why}。API でも書けませんでした: ${msg}`, j.id, now).changes) return;
    if (direct) throw e;
    logEvent(j.project_id, "system", "design-routine-failed", `${why}。API の AI でも設計書を書けませんでした（${msg}）`);
    notifyHuman(`${projectTitle(j.project_id)}設計書を書けませんでした（${msg}）。案件の画面から、もう一度指示してください`);
    return;
  }
  const stopped = getSettings().killSwitch;
  const saved = db().transaction(() => {
    if (stopped) {
      db().prepare(direct ? "UPDATE design_jobs SET status = 'failed', error = '緊急停止' WHERE id = ? AND status = 'api' AND api_at = ?" : "UPDATE design_jobs SET api_at = 0 WHERE id = ? AND status = 'api' AND api_at = ?").run(j.id, now);
      return false;
    }
    if (!db().prepare("UPDATE design_jobs SET status = 'done' WHERE id = ? AND status = 'api' AND api_at = ?").run(j.id, now).changes) return false;
    saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, j.comment ?? undefined, out.moment);
    return true;
  })();
  if (stopped && direct) throw new GuardError("緊急停止中のため、設計書を保存しませんでした");
  if (saved && !direct) logEvent(j.project_id, "ai", "design-routine-api", `${why}。設計書は API の AI で書きました`);
}

// 見回りから: API で書く依頼を、書き始めの時刻を取ってから書く
async function writeByApi(j: DesignJob, now: number): Promise<void> {
  if (!db().prepare("UPDATE design_jobs SET api_at = ? WHERE id = ? AND status = 'api' AND api_at = ?").run(now, j.id, j.api_at).changes) return;
  const p = getProject(j.project_id)!;
  await runApiDesign(j, now, () => writeDevDesign(p, j.comment ?? undefined, j.prev), false);
}

// ルーティンを使わないとき、指示を受けたその場で API の AI で書く（requestDev から）。依頼を残すので、書いている間に新しい指示が来たら置き換わり、古い答えは保存しない
export async function writeDesignNow(projectId: number, o: { instruction?: string; comment?: string; prev?: string | null }, write: () => Promise<DesignOut>, now = Date.now()): Promise<void> {
  const id = db().transaction(() => {
    dropDesignJobs(projectId);
    return Number(db().prepare("INSERT INTO design_jobs (project_id, status, instruction, comment, prev, api_at) VALUES (?, 'api', ?, ?, ?, ?)").run(projectId, o.instruction ?? null, o.comment ?? null, o.prev ?? null, now).lastInsertRowid);
  })();
  await runApiDesign(designJob(id)!, now, write, true);
}

// 依頼を1件、ルーティンに頼む
async function startDesignRoutine(j: DesignJob, now: number, fetchImpl?: Fetch): Promise<void> {
  const stamp = Math.floor(now / 1000);
  const key = crypto.randomBytes(24).toString("hex");
  // 先に「頼んだ」を記録し、記録できた呼び出しだけが起動する（2回起動しないように）
  if (!db().prepare("UPDATE design_jobs SET job_key = ?, routine_at = datetime(?, 'unixepoch'), routine_url = NULL, routine_tries = routine_tries + 1 WHERE id = ? AND status = 'waiting' AND routine_tries = ?").run(hash(key), stamp, j.id, j.routine_tries).changes) return;
  let url: string | null;
  try {
    url = await fireRoutine(URL_VAR, TOKEN_VAR, `案件 #${j.project_id}「${getProject(j.project_id)?.title ?? ""}」の設計書を書く\n設計書の番号: ${j.id}\n合い札: ${key}`, fetchImpl);
  } catch (e) {
    // 頼んだ数には数えない。続けて起動できない・設定の間違いのときは、API で書く（先頭で止まり続けて、後ろの依頼まで止めないように）
    const errors = j.fire_errors + 1;
    db().prepare("UPDATE design_jobs SET job_key = NULL, routine_at = ?, routine_tries = ?, fire_errors = ?, fire_retry_at = ? WHERE id = ? AND status = 'waiting'").run(j.routine_at, j.routine_tries, errors, now + FIRE_WAIT_MS, j.id);
    if (errors >= FIRE_TRIES || (e instanceof RoutineFireError && e.permanent)) toApi(j, `クラウドの Claude Code を起動できませんでした（${e instanceof RoutineFireError ? `応答 ${e.status}` : "つながらない"}・${errors}回）`);
    throw e;
  }
  // 起動できたら、続けて起動できなかった数を0に戻す（間に成功をはさんだ失敗を、続けての失敗に数えない）
  db().prepare("UPDATE design_jobs SET routine_url = ?, fire_errors = 0, fire_retry_at = 0 WHERE id = ?").run(url, j.id);
  logEvent(j.project_id, "system", "design-routine", "設計書を書くのを、クラウドの Claude Code（ルーティン）に頼みました");
}

const jobsIn = (status: DesignJob["status"]) => db().prepare("SELECT d.* FROM design_jobs d JOIN projects p ON p.id = d.project_id WHERE d.status = ? AND p.demo = 0 ORDER BY d.id").all(status) as DesignJob[];
// クラウドで書いている途中のもの。置き換えた・API に回した古い依頼も、作業中とみなす時間の間は数える（クラウドの作業は止められないので、同時に1件を守る）
// ルーティンが設計書を入れ終えた依頼は、routine_at を消して枠を空ける
const routineBusy = (now: number) => (db().prepare("SELECT routine_at FROM design_jobs WHERE routine_at IS NOT NULL").all() as { routine_at: string }[]).some((r) => now - atMs(r.routine_at) < WORK_MS);

// 見回りから呼ぶ: 同時に1件・1日 DESIGN_ROUTINE_PER_DAY 件まで頼む。頼み直しても入らなかったもの・ルーティンを使わなくなったもの・1日の数を超えたものは、API で書く
// 緊急停止の間は、何も変えずに待つ（止めたのを解いたら、書いていたルーティンがそのまま入れられるように）
export async function autoDesignRoutine(opts: { fetchImpl?: Fetch; now?: number } = {}): Promise<number> {
  // 時刻は、使うたびに取る（前の API の書き込みに時間がかかっても、次の書き始めや起動の時刻がずれないように）
  const clock = () => opts.now ?? Date.now();
  const now = clock();
  if (getSettings().killSwitch) return 0;
  if (!designRoutineOn()) for (const j of jobsIn("waiting")) toApi(j, "クラウドの Claude Code を使わない設定になっています");
  for (const j of jobsIn("waiting").filter((x) => x.routine_tries >= AUTO_TRIES && !designWorking(x, now))) toApi(j, `クラウドの Claude Code に${j.routine_tries}回頼みましたが、設計書が入りませんでした`);
  // API で書く依頼（まだ書き始めていない・止まって待っている・書き始めてから長く終わらない）を書く
  for (const j of jobsIn("api").filter((x) => !x.api_at || now - x.api_at >= API_LEASE_MS)) {
    if (getSettings().killSwitch) return 0; // 書いている間に緊急停止になったら、後ろの依頼には進まない
    await writeByApi(j, clock());
  }
  if (!designRoutineOn() || routineBusy(clock())) return 0;
  // 起動するかは、API で書き終えたあとの時刻で決める（API に時間がかかっても、再試行の時刻・24時間の数え方がずれないように）
  const at = clock();
  const next = jobsIn("waiting").find((j) => j.routine_tries < AUTO_TRIES && j.fire_retry_at <= at);
  if (!next) return 0;
  const today = (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'design-routine' AND at > datetime(?, 'unixepoch', '-1 day')").get(Math.floor(at / 1000)) as { n: number }).n;
  if (today >= DESIGN_ROUTINE_PER_DAY) {
    toApi(next, `クラウドの Claude Code に頼む数が、24時間で${DESIGN_ROUTINE_PER_DAY}件に達しました`);
    await writeByApi({ ...next, status: "api", api_at: 0, error: `クラウドの Claude Code に頼む数が、24時間で${DESIGN_ROUTINE_PER_DAY}件に達しました` }, clock());
    return 0;
  }
  try {
    await startDesignRoutine(next, clock(), opts.fetchImpl);
    return 1;
  } catch (e) {
    logEvent(next.project_id, "system", "design-routine-error", `設計書を書くルーティンに頼めませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return 0;
  }
}

// 書いている途中の依頼（ライブの「作業中」に出す。入れた直後に本番が入れ替わらないように）。API の AI で書いている途中のものも出す
export function designsWorking(now = Date.now()): { id: number; since: number; by: "routine" | "api" }[] {
  return [
    ...jobsIn("waiting").filter((j) => designWorking(j, now)).map((j) => ({ id: j.project_id, since: atMs(j.routine_at!), by: "routine" as const })),
    ...jobsIn("api").filter((j) => j.api_at && now - j.api_at < API_LEASE_MS).map((j) => ({ id: j.project_id, since: j.api_at, by: "api" as const })),
  ];
}
