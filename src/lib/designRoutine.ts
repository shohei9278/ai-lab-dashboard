import crypto from "node:crypto";
import { partsIndexText } from "./parts";
import { GuardError } from "./ai";
import { dataTokenSet } from "./dataRoutine";
import { db, getSettings } from "./db";
import { notifyHuman } from "./liveNotify";
import { DEV_DESIGN_MAX, PRECHECK_STOP_MAX, askAfterPrecheck, continueAfterReview, continuedAfterStop, devDesignOutOk, devDesignPrompt, devDesignResult, getProject, lastDevDesign, logEvent, projectTitle, saveDevRequest, writeDevDesign } from "./loop";
import { reviewFixToRoutine } from "./toolRoutine";
import { toolAssets } from "./toolAssets";
import { TOOL_ASSET_KIND_LABEL } from "../../lp-site/src/lp/content";
import { RoutineFireError, atMs, fireRoutine, routineConfigured, type Fetch } from "./routine";
import { MOCK_CHECKS_MAX, MOCK_SIMILAR_MAX, mockExtraOf, saveMockRequest } from "./mockStage";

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
// 24時間に頼む数（頼み直しも数える）。超えた分は、次の日に回さず API で書く
// 8 から 12 に上げた（1/3 に運営者が決めた）。1/2 に #135 のモックの直しを重ね、#136 の直しで8件に達して、モックのない設計書だけが API で書かれたため
export const DESIGN_ROUTINE_PER_DAY = 12;
const FIRE_TRIES = 3; // 起動できなかったときに、続けて試す回数（使い切ったら API で書く）
const FIRE_WAIT_MS = 30 * 60 * 1000;
const API_LEASE_MS = 15 * 60 * 1000; // API の AI で書き始めてから、終わらなければ止まったとみなして拾い直すまでの時間（デプロイなどで途中で止まったとき）

// kind: design（設計書を書く）/ review（作ったツールを、設計書を書いた側が遊んで見直す。12/13 に運営者が決めた）
// 見直しの status: waiting（頼む・見ている）→ pass（直す所がなかった）・skip（頼めない・答えが来ない）→ publishing（公開の判断に進めている。api_at が始めた時刻）→ done（進めた・直しを頼んだ）/ gone（見直している間に新しい版ができた）
export type DesignJob = {
  id: number; created_at: string; project_id: number; status: "waiting" | "done" | "api" | "gone" | "failed" | "pass" | "skip" | "publishing" | "stopped"; kind: "design" | "review"; version: number | null; auto: number; look: string | null; snapshot: string | null;
  instruction: string | null; comment: string | null; prev: string | null; job_key: string | null;
  routine_at: string | null; routine_url: string | null; routine_tries: number; fire_errors: number; fire_retry_at: number; api_at: number; error: string | null;
  // 1 = 作り込む前のモックの対象（頼む前に決めた。mockStage.ts）
  mock: number;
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
  // 運営者が中断した依頼（stopped）も、新しい依頼で置き換える
  db().prepare("UPDATE design_jobs SET status = 'gone' WHERE project_id = ? AND status IN ('waiting', 'api', 'stopped')").run(projectId);
}

// ---- 設計書のルーティンの中断（12/30 に運営者が決めた。docs/design-routine-stop.md） ----
// 方向を変えたいときに、書いている途中の設計書の依頼を止める。中断した依頼は、ルーティンが読んでも 404 になり（合い札が使えない）、結果も入れられない
// ルーティンは、作業の区切りごとに依頼を読み直し、404 なら自分で終える（designRoutineExtra）。運営者は、そのまま再開するか、指示を足して再開する
const STOP_NOTE_MAX = 1500;
export type DesignStopView = { id: number; state: "working" | "queued" | "stopped"; at: string | null };
// 案件の画面に出す、設計書の依頼の様子（中断・再開のボタンのため）。設計書を書く依頼だけ（作ったツールの見直しは出さない）
export function designStopView(projectId: number, now = Date.now()): DesignStopView | null {
  const j = db().prepare("SELECT * FROM design_jobs WHERE project_id = ? AND kind = 'design' AND status IN ('waiting', 'stopped') ORDER BY id DESC LIMIT 1").get(projectId) as DesignJob | undefined;
  if (!j) return null;
  if (j.status === "stopped") return { id: j.id, state: "stopped", at: j.routine_at };
  return { id: j.id, state: designWorking(j, now) ? "working" : "queued", at: j.routine_at };
}
// jobId: 画面に出した依頼の番号。その依頼だけを操作する（古い画面から押して、置き換わった新しい依頼を止めないように。PR の手元のレビューの指摘）
const designJobFor = (projectId: number, jobId: number, status: "waiting" | "stopped") =>
  db().prepare("SELECT * FROM design_jobs WHERE id = ? AND project_id = ? AND kind = 'design' AND status = ?").get(jobId, projectId, status) as DesignJob | undefined;
export function stopDesignJob(projectId: number, jobId: number): void {
  const j = designJobFor(projectId, jobId, "waiting");
  if (!j) throw new Error("この設計書の依頼は、もう中断できません（置き換わった・書き終わった・API の AI が書いている途中）。画面を読み直してください");
  if (!db().prepare("UPDATE design_jobs SET status = 'stopped' WHERE id = ? AND status = 'waiting'").run(j.id).changes) throw new Error("この依頼は、もう処理されています");
  logEvent(projectId, "human", "routine-stop", `設計書を書くルーティンの作業を中断しました（設計書の依頼 #${j.id}）。ルーティンは作業の区切りで止まり、結果は入れられません。案件の画面で、そのまま再開するか、指示を足して再開できます`);
}
// 中断した依頼を、同じ内容で頼み直す（note: 足す指示。あれば、前の指示のあとに足す）。新しい依頼の番号を返す
export function resumeDesignJob(projectId: number, jobId: number, note?: unknown): number {
  const j = designJobFor(projectId, jobId, "stopped");
  if (!j) throw new Error("この中断した設計書の依頼は、もうありません（置き換わった・頼み直した）。画面を読み直してください");
  const extra = typeof note === "string" ? note.trim() : "";
  if (extra.length > STOP_NOTE_MAX) throw new Error(`足す指示は${STOP_NOTE_MAX.toLocaleString("en-US")}文字までです`);
  const comment = extra ? (j.comment ? `${j.comment}\n運営者が中断のあとに足した指示: ${extra}` : extra) : j.comment;
  const id = queueDesignJob(projectId, { instruction: j.instruction ?? undefined, comment: comment ?? undefined, prev: j.prev, mock: !!j.mock });
  logEvent(projectId, "human", "routine-resume", `中断した設計書の依頼を${extra ? `、指示を足して（${extra.slice(0, 200)}）` : "、そのまま"}頼み直しました（新しい依頼 #${id}）`);
  return id;
}

// 設計書を書く依頼を残す（requestDev から）。同じ案件の前の依頼は、新しい指示で置き換える
// mock: 作り込む前のモックの対象か（頼む前に決めて残す。受け取るときも、この判定を使う。mockStage.ts）
export function queueDesignJob(projectId: number, o: { instruction?: string; comment?: string; prev?: string | null; mock?: boolean }): number {
  const id = db().transaction(() => {
    dropDesignJobs(projectId);
    return Number(db().prepare("INSERT INTO design_jobs (project_id, instruction, comment, prev, mock) VALUES (?, ?, ?, ?, ?)").run(projectId, o.instruction ?? null, o.comment ?? null, o.prev ?? null, o.mock ? 1 : 0).lastInsertRowid);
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
// mock: 作り込む前のモックの対象の依頼（モック・似たゲームの調べ・確かめてほしいことを求める。docs/design-mock-stage.md）
export const designRoutineExtra = (fix = false, canStop = false, mock = false) => `- 作業の区切り（調べ終えたとき・試作のあと・入れる前）ごとに、最初に読んだこの依頼の URL（GET）をもう一度読む。404 なら、運営者が中断したか新しい依頼に置き換えたので、入れずにそこで作業を終える（報告に、どこまでやったかを書く。12/30 に運営者が決めた）
- 書く前に、時間をかけて確かめてよい（それが、クラウドに頼む理由）
  1. 本物の数字・データ・確率を使う作品は、公開の情報で調べ、コードで計算して、結果の出方（人ごとにどれくらい違うか・珍しい結果がどのくらい出るか）を確かめる。だれがやってもほぼ同じ結果になるなら、差がつく所に面白さを移す
  2. 売りの瞬間が見た目・動き・手ざわりなら、小さな HTML かコードで試作して、使えるライブラリで出せるかを確かめる（分かったことを設計書に書く。試作の HTML は、下のとおり prototype に添えてよい）
  3. 遊ぶ人として3回遊んだつもりで、選ぶ・迷う所があるか、全部押せば済む・ボタンを押すと結果が出るだけになっていないか、名乗る遊びの形の気持ちよさがあるかを確かめる。足りなければ、設計書の中で直す
- 確かめたことは、設計書（design）の最後に「## 書く前に確かめたこと」として短く書く（調べた出典・計算の結果・試作で分かったこと）。設計書は全体で${DEV_DESIGN_MAX.toLocaleString("en-US")}文字以内
- 売りの瞬間を確かめた試作の HTML があれば、1つだけ JSON の prototype に文字で入れてよい（${PROTOTYPE_MAX.toLocaleString("en-US")}文字まで。ツールを作るルーティンが、確かめ済みの部品（計算の式・描き方・物理の決め方など）として読む。公開はしない）${fix ? `
- 下調べで、アイデアの芯（名前・困りごと・何ができるか・作り込む所・仮説）が弱い・ずれていると分かり、直せば面白くなるなら、直してから設計書を書き、JSON に "idea": {"title":"","problem":"","solution":"","deep_plan":"","hypothesis":""}（変える項目だけ）を足す。誰向けとねらいは変えない。直した値は、元の文の書き方（長さ・無料・登録なしなどの決まり）に合わせる。直したことと理由は「## 書く前に確かめたこと」に書く。直さないときは idea を書かない` : ""}${canStop ? `
- 直しても面白くならないと分かったとき（だれがやっても結果がほぼ同じで差を付ける所がない・名乗る遊びの形が出せない・要る本物のデータが手に入らない など）は、設計書を書かずに {"stop":"作らない方がよい理由"} だけを POST する（${PRECHECK_STOP_MAX.toLocaleString("en-US")}文字以内。確かめたこと・数字・出典を入れる）。運営者が、このまま作る・直して作る・見送るを決める。直せば良くなる見込みがあるなら、止めずに直して書く` : ""}
${mock ? mockExtraText(canStop) : ""}
- 答えは、上の「出力はJSONのみ」の形の JSON を、本文として POST する${fix || canStop || mock ? `（${[fix ? "idea を足す" : "", mock ? "prototype にモックを入れ、mock を足す" : "", canStop ? "止めるときは stop だけを送る" : ""].filter(Boolean).join("・")}のは、この節に書いた例外）` : ""}`;

// 作り込む前のモックの対象の依頼に足すこと（12/28 に運営者が決めた。docs/design-mock-stage.md）
const mockExtraText = (canStop: boolean) => `- この案件は「作り込む前のモック」の対象です。設計書と一緒に、遊びの芯だけを動かすモックを必ず書く。運営者がスマホで少し遊んで、作り込む・直してもう一度・見送りを決める。決めるまで、ツールを作るルーティンは作らない
  - モックの HTML は prototype に入れる（この依頼では必須。${PROTOTYPE_MAX.toLocaleString("en-US")}文字まで）。始めてから結果が出るまでの1回が、最後まで遊べること。本番と同じ操作（タップ・長押し・なぞる など）、欲張ったときの迷いと失敗のしかた（破れる・こぼれる・崩れる など）、結果（点・値段・実寸の数字）を入れる
  - 見た目は、四角や丸、単色の形で済ませてよい。物理や動きの手ざわりが売りなら、そこだけは本番に近い動きにする。3D の素材・作り込んだ絵・音・紹介ページ・遊び方の長い説明は作らない
  - スマホの幅（360px）で、指で遊べること。外のファイルは読まない（1つの HTML で動く）
  - JSON に "mock": {"checks": ["このモックで確かめてほしいこと"], "similar": "似たゲームを調べた結果", "look_driven": "見た目で当たる型ならその理由。違えば null"} を足す
    - checks: 運営者に遊んで確かめてほしいことを1〜${MOCK_CHECKS_MAX}個（例: 操作が単調でないか・卵を足すかで迷うか・こぼれ方が気持ちよいか）
    - similar: 同じ題材・同じ遊び方のゲームがないかを、日本語と英語で調べる。見つかったら、名前・URL・どこが同じでどこが違うか。見つからなかったときも、調べた言葉を添えて「見つからなかった」と書く（空にしない。${MOCK_SIMILAR_MAX.toLocaleString("en-US")}文字まで）。題材だけで先に出ていることがある（だし巻き卵・大根の桂剥きは、同じ題材のゲームが先にあった）
    - look_driven: 面白さが見た目（本物らしさ・壊れ方の絵・質感）に大きく頼る作品なら、その理由を書く。モックでは面白さが分かりにくいので、運営者に注意書きとして出す${canStop ? `
  - 題材だけでなく遊び方（操作・ルール・結果の形）まで同じゲームが見つかったら、設計書もモックも書かずに {"stop": …} だけを送る（理由に、そのゲームの名前・URL・同じ所を書く）。題材が同じだけなら、違いを similar に書いて続ける` : ""}`;

// ルーティンが読む依頼文
export function designRequestText(j: DesignJob): string {
  if (j.kind === "review") return reviewRequestText(j);
  const p = getProject(j.project_id)!;
  const { system, user } = devDesignPrompt(p, j.comment ?? undefined, j.prev);
  return `案件 #${p.id}「${p.title}」のツールの設計書を書いてください。

## 書き方（API の設計担当に渡しているものと同じ指示）
${system}

## 材料
${user}

## クラウドで書くときに足すこと
${designRoutineExtra(!j.comment, canStopDesign(j), !!j.mock)}${ownAssetsText(j)}${partsText(j)}`;
}

// 部品集（見た目の練習で、運営者が合格にした作り方。parts.ts）。how で使う部品を選ぶとき、中身を読んで確かめられるようにする
function partsText(j: DesignJob): string {
  const t = partsIndexText(`\`GET $LAB_DASHBOARD_URL/api/design-jobs/${j.id}?file=part&name=名前\` で取れます`);
  return t ? `

## 部品集（見た目の練習で、写真の見本に届いた作り方）
${t}
- 設計書の「作り方（how）」で使う部品を選んだら、名前を書きます（作る側が中身を読んで、作品の作りに合わせて組み込みます）` : "";
}

// 運営者がこの案件に入れた画像（素材と見本）。名前と使い道だけで書かず、取って目で見てから書く（12/24。docs/design-tool-assets-2.md）
function ownAssetsText(j: DesignJob): string {
  const a = toolAssets(j.project_id);
  if (!a.length) return "";
  return `

## 運営者が入れた画像（書く前に、全部を取って目で見る）
${a.map((x) => `- ${x.name}（${TOOL_ASSET_KIND_LABEL[x.kind]}${x.note ? `・使い道: ${x.note}` : ""}）`).join("\n")}
- 一覧は \`GET $LAB_DASHBOARD_URL/api/design-jobs/${j.id}?file=assets\`、画像そのものは \`?file=asset&name=名前&id=一覧のid\` で取れます（取る間に差し替わっていたら 409 になるので、一覧を取り直す）（ほかの呼び出しと同じく、合言葉と合い札を付ける）
- 素材は、ツールの中で window.labAssets.images.名前 で使う画像です。見本は見た目の目標で、公開しない・画面に貼らない画像です
- 設計書の「演出・手ざわり」に、見本と比べた見た目の目標（光・影・素材感・形をどこまで寄せるか）と、素材の使い方を書きます`;
}

// ルーティンが書いた設計書を入れ、開発待ちにする。形が合わなければ理由を投げる（直して入れ直せる）
// 緊急停止の間は、依頼も合い札も変えずに断る（止めたのを解いたら、入れ直せる）
export class DesignPaused extends Error { constructor() { super("緊急停止中です。依頼は消えていません。しばらくしてから入れ直してください"); } }

// 設計書と一緒に入れる試作（売りの瞬間を確かめた小さな HTML。ツールを作るルーティンが ?file=prototype で読む）。なければ null。長すぎ・文字でなければ断る
export const PROTOTYPE_MAX = 60_000;
function prototypeOf(body: unknown): string | null {
  const v = typeof body === "object" && body !== null ? (body as { prototype?: unknown }).prototype : undefined;
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Error("prototype は文字（HTML）で書いてください");
  if (v.length > PROTOTYPE_MAX) throw new Error(`prototype は${PROTOTYPE_MAX.toLocaleString("en-US")}文字以内にしてください（今は${v.length.toLocaleString("en-US")}文字）。売りの瞬間を確かめた部分だけにする`);
  return v.trim() || null;
}

export function submitRoutineDesign(j: DesignJob, body: unknown): { chars: number; stopped?: true; review?: "pass" | "fix" } {
  const p = getProject(j.project_id);
  if (!p) throw new DesignJobGone();
  if (getSettings().killSwitch) throw new DesignPaused();
  if (j.kind === "review") return submitRoutineReview(j, body);
  if (typeof body === "object" && body !== null && !Array.isArray(body) && Object.hasOwn(body, "stop")) return stopRoutineDesign(j, body as { stop: unknown; design?: unknown });
  const comment = j.comment ?? undefined;
  const spread = p.aim === "spread" && p.kind === "tool";
  // 運営者の指示がない依頼では、下調べに合わせてアイデアを直してよい（書いたなら形を確かめる）
  const mayIdea = !comment;
  if (!devDesignOutOk(body, spread, comment, mayIdea)) {
    throw new Error(`JSON の形が違います。design（設計書の文字・空でない）${spread ? "・moment（what・real・how・checks がちょうど3つ・missing）" : ""}${comment ? "・idea（直す項目だけの {} か null）" : "（idea を書くなら、決めた項目名の文字だけ）"}を書いてください`);
  }
  const out = devDesignResult(body, spread, comment, mayIdea);
  const prototype = prototypeOf(body);
  // 作り込む前のモックの対象なら、モックと添えるもの（確かめてほしいこと・似たゲーム）がそろっていないと受け取らない（付け忘れたまま作り込みに進まないように）
  if (j.mock && !prototype) throw new Error(`この案件は作り込む前のモックの対象です。prototype に、遊びの芯だけを動かすモックの HTML を入れてください（${PROTOTYPE_MAX.toLocaleString("en-US")}文字まで）`);
  const extra = j.mock ? mockExtraOf(body) : null;
  db().transaction(() => {
    // クラウドの作業はこれで終わったので、作業中の枠（routine_at）も空ける
    if (!db().prepare("UPDATE design_jobs SET status = 'done', job_key = NULL, routine_at = NULL WHERE id = ? AND status = 'waiting' AND job_key = ?").run(j.id, j.job_key).changes) throw new DesignJobGone();
    if (extra) saveMockRequest(j.project_id, { design: out.design, idea: out.idea, comment, moment: out.moment, prototype, images: out.images, instruction: j.instruction, extra });
    else saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, comment, out.moment, prototype, out.images);
    logEvent(j.project_id, "ai", "design-routine-done", `クラウドの Claude Code（ルーティン）が、設計書を書きました（${out.design.length.toLocaleString("en-US")}文字${prototype ? `・試作 ${prototype.length.toLocaleString("en-US")}文字` : ""}）`);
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
// 見直しの依頼は API で書かず、見直さずに公開の判断に進む（skip。finishReviews が進める）
function toApi(j: DesignJob, why: string): void {
  if (j.kind === "review") {
    if (db().prepare("UPDATE design_jobs SET status = 'skip', job_key = NULL, error = ? WHERE id = ? AND status = 'waiting'").run(why, j.id).changes) {
      logEvent(j.project_id, "system", "design-review-skip", `${why}。作ったツールの見直しはせずに、公開の判断に進みます`);
    }
    return;
  }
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
    // モックの対象なら、API の AI はモックを書けないので、設計書だけでモックの判断待ちにする（運営者が決めるまで作り込まない）
    if (j.mock) saveMockRequest(j.project_id, { design: out.design, idea: out.idea, comment: j.comment ?? undefined, moment: out.moment, prototype: null, images: out.images, instruction: j.instruction, extra: null });
    else saveDevRequest(j.project_id, out.design, out.idea, j.instruction ?? undefined, j.comment ?? undefined, out.moment, undefined, out.images);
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
export async function writeDesignNow(projectId: number, o: { instruction?: string; comment?: string; prev?: string | null; mock?: boolean }, write: () => Promise<DesignOut>, now = Date.now()): Promise<void> {
  const id = db().transaction(() => {
    dropDesignJobs(projectId);
    return Number(db().prepare("INSERT INTO design_jobs (project_id, status, instruction, comment, prev, api_at, mock) VALUES (?, 'api', ?, ?, ?, ?, ?)").run(projectId, o.instruction ?? null, o.comment ?? null, o.prev ?? null, now, o.mock ? 1 : 0).lastInsertRowid);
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
    url = await fireRoutine(URL_VAR, TOKEN_VAR, `案件 #${j.project_id}「${getProject(j.project_id)?.title ?? ""}」の${j.kind === "review" ? "作ったツールを見直す" : "設計書を書く"}\n設計書の番号: ${j.id}\n合い札: ${key}`, fetchImpl);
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
  // 見直している間に新しい版ができた依頼は、頼まずに終える
  for (const j of jobsIn("waiting").filter(reviewStale)) db().prepare("UPDATE design_jobs SET status = 'gone', job_key = NULL WHERE id = ? AND status = 'waiting'").run(j.id);
  await finishReviews();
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
    if (next.kind === "review") { await finishReviews(); return 0; }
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
export function designsWorking(now = Date.now()): { id: number; since: number; by: "routine" | "api"; kind: DesignJob["kind"] }[] {
  return [
    ...jobsIn("waiting").filter((j) => designWorking(j, now)).map((j) => ({ id: j.project_id, since: atMs(j.routine_at!), by: "routine" as const, kind: j.kind })),
    ...jobsIn("api").filter((j) => j.api_at && now - j.api_at < API_LEASE_MS).map((j) => ({ id: j.project_id, since: j.api_at, by: "api" as const, kind: j.kind })),
  ];
}

// ---- 作ったツールの見直し（12/13 に運営者が決めた）----
// ツールを作るルーティンが作り、ダッシュボードのチェックを通ったツールを、公開の判断の前に、設計書を書いた側（このルーティン）が遊んで見直す
// 作った本人だけが確かめると、設計書の売りの瞬間が画面に出ていない（#98 は録画の確かめで3項目とも「分からない」だった）・遊びの芯が抜けている、に気づきにくいため
// 直してほしい所があれば、ツールを作るルーティンに1回だけ直しを頼む（直したら、もう見直さずに公開の判断に進む）。頼めない・答えが来ないときは、見直さずに進む

const REVIEW_FIXES_MAX = 8;

// 公開の判断の前に、見直しを頼む（prepareLp から）。頼んだら true（呼んだ側は、公開の判断に進まずに待つ）
// 1つの案件で1回だけ。設計書のないツール・ルーティンにつながっていないときは、頼まない
export function reviewToDesignRoutine(projectId: number, version: number, auto: boolean, instruction: string | null, look: string[] = []): boolean {
  const p = getProject(projectId);
  if (!p || p.kind !== "tool" || !designRoutineOn() || !lastDevDesign(projectId)) return false;
  if (db().prepare("SELECT 1 FROM design_jobs WHERE project_id = ? AND kind = 'review'").get(projectId)) return false;
  const snapshot = JSON.stringify({ design: lastDevDesign(projectId), moment: p.moment });
  db().prepare("INSERT INTO design_jobs (project_id, kind, version, auto, instruction, look, snapshot) VALUES (?, 'review', ?, ?, ?, ?, ?)").run(projectId, version, auto ? 1 : 0, instruction, look.length ? JSON.stringify(look) : null, snapshot);
  logEvent(projectId, "system", "design-review-queued", `作ったツール（第${version}版）を、公開の判断の前に、設計書を書いた側（クラウドの Claude Code）に遊んで見直してもらいます`);
  return true;
}

// 見直す版のツール（見直しの依頼だけ。設計書を書く依頼の合い札では読めない）。公開と同じデータ・画像・フォントも返す。なければ null
export type ReviewTool = { html: string; data?: unknown[]; fonts?: boolean; images?: Record<string, string>; files?: Record<string, string>; illustration?: string };
export function reviewTool(j: DesignJob): ReviewTool | null {
  if (j.kind !== "review" || j.version === null) return null;
  const row = db().prepare("SELECT lp FROM lp_versions WHERE project_id = ? AND version = ?").get(j.project_id, j.version) as { lp: string } | undefined;
  if (!row) return null;
  const lp = JSON.parse(row.lp) as { tool?: { html?: string; data?: unknown[]; fonts?: boolean; images?: Record<string, string>; files?: Record<string, string> }; design?: { illustration?: { url?: string } } };
  return lp.tool?.html ? { html: lp.tool.html, data: lp.tool.data, fonts: lp.tool.fonts, images: lp.tool.images, files: lp.tool.files, illustration: lp.design?.illustration?.url } : null;
}
// 見直している間に新しい版ができた依頼は、もう要らない（古い版の答えで、新しい版に直しを頼まないように）
const reviewStale = (j: DesignJob) => j.kind === "review" && getProject(j.project_id)?.lp_version !== j.version;

// 見直しの依頼文
function reviewRequestText(j: DesignJob): string {
  const p = getProject(j.project_id)!;
  // 作った版の設計書と売りの瞬間で照らす（見直す間に設計書が書き直されても、変わらないように）
  const snap = (j.snapshot ? JSON.parse(j.snapshot) : {}) as { design?: string | null; moment?: string | null };
  const design = snap.design ?? "（設計書がありません）";
  return `案件 #${p.id}「${p.title}」の、作ったツール（第${j.version}版）を見直してください。
ツールを作るルーティンが、設計書をもとに作りました。ダッシュボードのツールのチェック（作るときの決まり・ブラウザでの動作の自動テスト・見た目）は通っています（紹介ページの文の指摘が残っていることがありますが、それは別に直すので、ここでは見なくてよい）。あなたは設計書を書いた側として、設計書のとおりに、遊んで面白く作れているかを、遊ぶ人として確かめます。

## ツールの取り方と遊び方
- \`GET $LAB_DASHBOARD_URL/api/design-jobs/${j.id}?file=page\`: 公開と同じ枠に入れたページ（1つの HTML。ライブラリ・データ・画像の場所も入っている）。文字として返るので、\`review.html\` などのファイルに保存して、ブラウザ（Playwright の Chromium。なければ \`npx playwright install chromium\` で入れる）で、スマホ幅（360px）で開いて遊ぶ
- \`GET $LAB_DASHBOARD_URL/api/design-jobs/${j.id}?file=tool\`: ツールの HTML だけ（コードを読むとき）
- ブラウザが使えないときは、コードを読んで確かめ、summary にそう書く

## 確かめること
1. 設計書の「売りの瞬間」（あれば下の売りの瞬間の checks）が、スマホ幅の画面で、目に見える大きさと長さで出るか
2. 設計書の「できたかの確かめ」の項目
3. 遊ぶ人として、選び方を変えて3回以上、最後の結果まで遊ぶ: 迷う所があるか・全部押す/何もしない/同じものばかり選ぶ で済まないか・結果が人ごとに違うか（結果の種類がある遊びは、でたらめに選ばせて数える）・続けて遊んで、回ごとに変わるもの（条件・お題・注文・出てくる物）があるか（2回目からも同じ手順・同じ見た目の繰り返しでないか。診断・当てるは除く）
4. 反射・タイミング・ねらって止めるなど、速さや正確さで遊ぶツールは、人の速さで遊ぶ（Playwright で。突然出る合図に応じて押すときは、合図が画面に出てから0.25〜0.4秒待ってばらつかせる。動いて見えるものをねらって止めるときは、画面に見えている動きだけから押す時刻を決め、数十ミリ秒ずらす。押す位置も少しずらす。合図が出た時刻・決めた時刻と、実際に押された時刻の差をページの中で記録し、範囲から外れた回は判定に使わずにやり直す）: 序盤は設計書の難しさの目安どおりに取れるか（目安がなければ、ふつうの人が最初の数回は取れるか）・ねらわずに押す（すぐ押す・連打・決まった時刻）だけで済まないか・場面（打球や相手の型など）ごとに手が出ない場面がないか（読みを外して手が出ない場面は、立て直せる道があるか、設計書の意図どおりかを見る）・救済や判定の幅が人の速さで間に合い、甘すぎないか・画面で起きたことと判定が合っているか（機械は一瞬で正確に押すので、そのままでは人に合った難しさか分からない。#101 は公開したあとに運営者が遊んで、送球がタップだけで通りそう・前に出たあと手が出ない、と気づいた）
5. 設計書に書いた遊びの芯が、抜けたり、別のものになったりしていないか
- 好みの違いや、設計書にない飾りの要望は書かない。遊びの芯を壊す所・設計書と違う所を優先する

## 出力
- 公開してよいなら: {"ok": true, "summary": "確かめたこと（遊んだ回数・見えたもの）"}
- 直してほしいなら: {"ok": false, "summary": "確かめたこと", "fixes": ["直してほしいこと（何が・どう足りないか・どうなればよいか）", …]}（${REVIEW_FIXES_MAX}件まで）
- 直しは、ツールを作るルーティンに1回だけ頼みます。直したら、もう見直さずに公開の判断に進みます

## 設計書
${design}
${snap.moment ? `\n## 売りの瞬間（設計書で決めたもの。JSON）\n${snap.moment}` : ""}`;
}

// 見直しの答えを受け取る。直す所がなければ公開の判断へ（pass）、あればツールを作るルーティンに直しを頼む。頼めなければ、指摘を経過に残して公開の判断へ
function submitRoutineReview(j: DesignJob, body: unknown): { chars: number; review: "pass" | "fix" } {
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? body as { ok?: unknown; summary?: unknown; fixes?: unknown } : null;
  if (!b || typeof b.ok !== "boolean") throw new Error("JSON の形が違います。ok（true か false）と summary（確かめたこと）を書き、直してほしいときは fixes（文字の配列）も書いてください");
  const summary = typeof b.summary === "string" ? b.summary.trim().slice(0, 1500) : "";
  if (!summary) throw new Error("summary に、確かめたこと（遊んだ回数・見えたもの）を書いてください");
  let fixes: string[] = [];
  if (!b.ok) {
    if (!Array.isArray(b.fixes) || !b.fixes.length || b.fixes.length > REVIEW_FIXES_MAX || !b.fixes.every((x) => typeof x === "string" && x.trim())) throw new Error(`直してほしいときは、fixes に直してほしいことを文字で1〜${REVIEW_FIXES_MAX}件書いてください`);
    fixes = b.fixes.map((x) => (x as string).trim().slice(0, 600));
  }
  if (reviewStale(j)) {
    db().prepare("UPDATE design_jobs SET status = 'gone', job_key = NULL, routine_at = NULL WHERE id = ? AND status = 'waiting'").run(j.id);
    throw new DesignJobGone();
  }
  const claim = (status: "pass" | "done") => { if (!db().prepare("UPDATE design_jobs SET status = ?, job_key = NULL, routine_at = NULL WHERE id = ? AND status = 'waiting' AND job_key = ?").run(status, j.id, j.job_key).changes) throw new DesignJobGone(); };
  if (b.ok) {
    claim("pass");
    logEvent(j.project_id, "ai", "design-review-pass", `作ったツール（第${j.version}版）を、設計書を書いた側が見直しました。直す所はありませんでした: ${summary.slice(0, 300)}`);
    void finishReviews().catch(() => {});
    return { chars: 0, review: "pass" };
  }
  // 答えを受け取るのと、直しを頼む（頼めなければ、指摘を残して公開の判断に回す）のを、1つの書き込みにする（間で止まって、どちらも残らないように）
  const sent = db().transaction(() => {
    if (reviewFixToRoutine(j.project_id, summary, fixes)) {
      claim("done");
      logEvent(j.project_id, "ai", "design-review-fix", `作ったツール（第${j.version}版）を、設計書を書いた側が見直し、${fixes.length}件の直しを、ツールを作るルーティンに頼みました: ${fixes.join(" / ").slice(0, 400)}`);
      return true;
    }
    // 頼めない（ツールを作るルーティンにつながっていない・ほかの開発待ちがある など）ときは、指摘を経過に残して公開の判断に進む
    claim("pass");
    logEvent(j.project_id, "ai", "design-review-unsent", `作ったツール（第${j.version}版）の見直しで直してほしい所が出ましたが、ツールを作るルーティンに頼めないので、公開の判断に進みます（指摘: ${fixes.join(" / ").slice(0, 400)}）`);
    return false;
  })();
  if (sent) return { chars: 0, review: "fix" };
  void finishReviews().catch(() => {});
  return { chars: 0, review: "pass" };
}

// 見直しが済んだ（pass）・頼めなかった（skip）ものを、公開の判断に進める。入口と見回りの両方から呼ぶので、1本ずつ順に進める
let reviewChain: Promise<unknown> = Promise.resolve();
export function finishReviews(): Promise<void> {
  const p = reviewChain.then(finishReviewsNow, finishReviewsNow);
  reviewChain = p.catch(() => {});
  return p;
}
// 公開の判断に進めている途中で止まった（再起動など）ものは、時間がたてば拾い直す（continueAfterReview は、もう判断待ち・予約があれば重ねて作らない）
async function finishReviewsNow(): Promise<void> {
  const now = Date.now();
  db().prepare("UPDATE design_jobs SET status = 'pass' WHERE kind = 'review' AND status = 'publishing' AND api_at < ?").run(now - API_LEASE_MS);
  for (const j of db().prepare("SELECT * FROM design_jobs WHERE kind = 'review' AND status IN ('pass', 'skip') ORDER BY id").all() as DesignJob[]) {
    if (getSettings().killSwitch) return;
    if (!db().prepare("UPDATE design_jobs SET status = 'publishing', api_at = ? WHERE id = ? AND status = ?").run(Date.now(), j.id, j.status).changes) continue;
    try {
      await continueAfterReview(j.project_id, j.version ?? 0, !!j.auto, j.instruction, j.look ? JSON.parse(j.look) as string[] : []);
      db().prepare("UPDATE design_jobs SET status = 'done' WHERE id = ?").run(j.id);
    } catch (e) {
      // 進められなかったら、元に戻して次の見回りでやり直す
      db().prepare("UPDATE design_jobs SET status = ?, api_at = 0 WHERE id = ?").run(j.status, j.id);
      logEvent(j.project_id, "system", "design-review-error", `見直しのあと、公開の判断に進めませんでした（次の見回りでやり直します）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  }
}
