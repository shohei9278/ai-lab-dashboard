import crypto from "node:crypto";
import { GuardError } from "./ai";
import { dataTokenSet } from "./dataRoutine";
import { db, getSettings } from "./db";
import { notifyHuman } from "./liveNotify";
import { DEV_DESIGN_MAX, devDesignOutOk, devDesignPrompt, devDesignResult, getProject, logEvent, projectTitle, saveDevRequest, writeDevDesign } from "./loop";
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

export type DesignJob = {
  id: number; created_at: string; project_id: number; status: "waiting" | "done" | "api" | "gone" | "failed";
  instruction: string | null; comment: string | null; prev: string | null; job_key: string | null;
  routine_at: string | null; routine_url: string | null; routine_tries: number; fire_errors: number; fire_retry_at: number; error: string | null;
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

// 設計書を書く依頼を残す（requestDev から）。同じ案件の前の依頼は、新しい指示で置き換える
export function queueDesignJob(projectId: number, o: { instruction?: string; comment?: string; prev?: string | null }): number {
  const id = db().transaction(() => {
    db().prepare("UPDATE design_jobs SET status = 'gone' WHERE project_id = ? AND status = 'waiting'").run(projectId);
    return Number(db().prepare("INSERT INTO design_jobs (project_id, instruction, comment, prev) VALUES (?, ?, ?, ?)").run(projectId, o.instruction ?? null, o.comment ?? null, o.prev ?? null).lastInsertRowid);
  })();
  logEvent(projectId, "system", "design-routine-queued", "設計書を書くのを、クラウドの Claude Code（ルーティン）に頼みます（調べる・計算する・試してから書きます）");
  return id;
}

// ルーティンに足して頼むこと（API の設計担当と同じ指示の、あとに付ける）
// 関数にしている: loop.ts と互いに読み込むので、読み込みの途中で loop.ts の値（DEV_DESIGN_MAX）を使わないように
export const designRoutineExtra = () => `- 書く前に、時間をかけて確かめてよい（それが、クラウドに頼む理由）
  1. 本物の数字・データ・確率を使う作品は、公開の情報で調べ、コードで計算して、結果の出方（人ごとにどれくらい違うか・珍しい結果がどのくらい出るか）を確かめる。だれがやってもほぼ同じ結果になるなら、差がつく所に面白さを移す
  2. 売りの瞬間が見た目・動き・手ざわりなら、小さな HTML かコードで試作して、使えるライブラリで出せるかを確かめる（試作は送らない。分かったことを設計書に書く）
  3. 遊ぶ人として3回遊んだつもりで、選ぶ・迷う所があるか、全部押せば済む・ボタンを押すと結果が出るだけになっていないか、名乗る遊びの形の気持ちよさがあるかを確かめる。足りなければ、設計書の中で直す
- 確かめたことは、設計書（design）の最後に「## 書く前に確かめたこと」として短く書く（調べた出典・計算の結果・試作で分かったこと）。設計書は全体で${DEV_DESIGN_MAX.toLocaleString("en-US")}文字以内
- 答えは、上の「出力はJSONのみ」の形の JSON を、本文として POST する`;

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
${designRoutineExtra()}`;
}

// ルーティンが書いた設計書を入れ、開発待ちにする。形が合わなければ理由を投げる（直して入れ直せる）
export function submitRoutineDesign(j: DesignJob, body: unknown): { chars: number } {
  const p = getProject(j.project_id);
  if (!p) throw new DesignJobGone();
  const comment = j.comment ?? undefined;
  const spread = p.aim === "spread" && p.kind === "tool";
  if (!devDesignOutOk(body, spread, comment)) {
    throw new Error(`JSON の形が違います。design（設計書の文字・空でない）${spread ? "・moment（what・real・how・checks がちょうど3つ・missing）" : ""}${comment ? "・idea（直す項目だけの {} か null）" : ""}を書いてください`);
  }
  const out = devDesignResult(body, spread, comment);
  db().transaction(() => {
    if (!db().prepare("UPDATE design_jobs SET status = 'done', job_key = NULL WHERE id = ? AND status = 'waiting' AND job_key = ?").run(j.id, j.job_key).changes) throw new DesignJobGone();
    saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, comment, out.moment);
    logEvent(j.project_id, "ai", "design-routine-done", `クラウドの Claude Code（ルーティン）が、設計書を書きました（${out.design.length.toLocaleString("en-US")}文字）`);
  })();
  return { chars: out.design.length };
}

// ルーティンで書けなかったとき、API の AI で書く（これまでの書き方）。AI を呼べない間（緊急停止・予算の上限）は、待って次の見回りで試す
async function writeByApi(j: DesignJob, why: string): Promise<void> {
  if (!db().prepare("UPDATE design_jobs SET status = 'api', job_key = NULL, error = ? WHERE id = ? AND status = 'waiting'").run(why, j.id).changes) return;
  const p = getProject(j.project_id)!;
  try {
    const out = await writeDevDesign(p, j.comment ?? undefined, j.prev);
    db().transaction(() => {
      saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, j.comment ?? undefined, out.moment);
      db().prepare("UPDATE design_jobs SET status = 'done' WHERE id = ?").run(j.id);
    })();
    logEvent(j.project_id, "ai", "design-routine-api", `${why}。設計書は API の AI で書きました`);
  } catch (e) {
    if (e instanceof GuardError) {
      db().prepare("UPDATE design_jobs SET status = 'waiting' WHERE id = ? AND status = 'api'").run(j.id);
      return;
    }
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    db().prepare("UPDATE design_jobs SET status = 'failed', error = ? WHERE id = ?").run(`${why}。API でも書けませんでした: ${msg}`, j.id);
    logEvent(j.project_id, "system", "design-routine-failed", `${why}。API の AI でも設計書を書けませんでした（${msg}）`);
    notifyHuman(`${projectTitle(j.project_id)}設計書を書けませんでした（${msg}）。案件の画面から、もう一度指示してください`);
  }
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
    if (errors >= FIRE_TRIES || (e instanceof RoutineFireError && e.permanent)) await writeByApi({ ...j, fire_errors: errors }, `クラウドの Claude Code を起動できませんでした（${e instanceof RoutineFireError ? `応答 ${e.status}` : "つながらない"}・${errors}回）`);
    throw e;
  }
  db().prepare("UPDATE design_jobs SET routine_url = ? WHERE id = ?").run(url, j.id);
  logEvent(j.project_id, "system", "design-routine", "設計書を書くのを、クラウドの Claude Code（ルーティン）に頼みました");
}

const waitingJobs = () => db().prepare("SELECT d.* FROM design_jobs d JOIN projects p ON p.id = d.project_id WHERE d.status = 'waiting' AND p.demo = 0 ORDER BY d.id").all() as DesignJob[];

// 見回りから呼ぶ: 同時に1件・1日 DESIGN_ROUTINE_PER_DAY 件まで頼む。頼み直しても入らなかったもの・ルーティンを使わなくなったもの・1日の数を超えたものは、API で書く
export async function autoDesignRoutine(opts: { fetchImpl?: Fetch; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const rows = waitingJobs();
  if (!rows.length) return 0;
  if (!designRoutineOn()) {
    for (const j of rows) await writeByApi(j, "クラウドの Claude Code を使わない設定になっています");
    return 0;
  }
  for (const j of rows.filter((x) => x.routine_tries >= AUTO_TRIES && !designWorking(x, now))) await writeByApi(j, `クラウドの Claude Code に${j.routine_tries}回頼みましたが、設計書が入りませんでした`);
  if (rows.some((j) => designWorking(j, now))) return 0;
  const next = waitingJobs().find((j) => j.routine_tries < AUTO_TRIES && j.fire_retry_at <= now);
  if (!next) return 0;
  const today = (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'design-routine' AND at > datetime(?, 'unixepoch', '-1 day')").get(Math.floor(now / 1000)) as { n: number }).n;
  if (today >= DESIGN_ROUTINE_PER_DAY) {
    await writeByApi(next, `クラウドの Claude Code に頼む数が、24時間で${DESIGN_ROUTINE_PER_DAY}件に達しました`);
    return 0;
  }
  try {
    await startDesignRoutine(next, now, opts.fetchImpl);
    return 1;
  } catch (e) {
    logEvent(next.project_id, "system", "design-routine-error", `設計書を書くルーティンに頼めませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return 0;
  }
}

// 書いている途中の依頼（ライブの「作業中」に出す。入れた直後に本番が入れ替わらないように）
export function designsWorking(now = Date.now()): { id: number; since: number }[] {
  return waitingJobs().filter((j) => designWorking(j, now)).map((j) => ({ id: j.project_id, since: atMs(j.routine_at!) }));
}
