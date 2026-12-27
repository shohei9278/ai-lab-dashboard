import crypto from "node:crypto";
import { isObj } from "./ai";
import { db, getSettings, type ApprovalRow } from "./db";
import { checkText, judgeData } from "./dataCheck";
import { capRows, cleanRows, cleanSources, type DeepRow, type DeepSource, type DeepSpec } from "./deep";
import { notifyHuman } from "./liveNotify";
import { decide, getProject, logEvent, projectTitle } from "./loop";
import { RoutineFireError, atMs, fireRoutine, routineConfigured, type Fetch } from "./routine";
import { TOOL_DATA_MAX, TOOL_DATA_ROWS_MAX } from "../../lp-site/src/lp/content";

// じっくり案件のデータを、クラウドの Claude Code（ルーティン「案件のデータを作る」）に作ってもらう（12/9 に運営者が決めた）
// 前は、API の AI（Opus）に1件ずつ書かせていた。書く量が多くて高く（1回 約270〜1,700円）、記憶で書くので数字の誤りや抜けが出た
// （#93 の星の一覧は784円かけて、合う星のない生まれ年が12あった）。ルーティンは、公開の表を取ってきて、コードで計算し、抜けを数えられる
// 作ったデータは、これまでと同じく人が確かめて承認する。承認するまでツールには渡らない
// - 起動の URL とトークン: CLAUDE_DATA_ROUTINE_FIRE_URL・CLAUDE_DATA_ROUTINE_TOKEN（Railway の変数）
// - ルーティンがダッシュボードに入る合言葉: LAB_DATA_TOKEN（Railway と、ルーティンの環境の変数）
// ルーティンは外のサイトを読むので、だます文に引っかかることがありうる。ツール用の合言葉（LAB_TOOL_TOKEN）と分け、できるのは、頼んだデータの下書きを入れることだけにする

const URL_VAR = "CLAUDE_DATA_ROUTINE_FIRE_URL";
const TOKEN_VAR = "CLAUDE_DATA_ROUTINE_TOKEN";
const WORK_MS = 2 * 60 * 60 * 1000; // 頼んでから入れるまでの、作業中とみなす時間
const AUTO_TRIES = 2; // 最初の1回と、入らなかったときの頼み直し1回
export const DATA_ROUTINE_PER_DAY = 4; // 24時間に頼む数（頼み直しも数える）

const FIRE_TRIES = 3; // 起動できなかったときに、続けて試す回数（使い切ったら人に回す）
const FIRE_WAIT_MS = 30 * 60 * 1000; // 起動できなかった依頼を、次に試すまでの時間（その間は、後ろの依頼を先に頼む）

// ツール用と同じ合言葉は使わせない（分けた意味がなくなるため）
export const dataTokenSet = () => tokenSet();
const tokenSet = () => { const t = process.env.LAB_DATA_TOKEN ?? ""; return t.length >= 32 && t !== process.env.LAB_TOOL_TOKEN; };
export const dataRoutineConfigured = () => routineConfigured(URL_VAR, TOKEN_VAR) && tokenSet();
export const dataRoutineOn = () => { const s = getSettings(); return dataRoutineConfigured() && s.toolRoutineAuto && !s.killSwitch; };

export function dataTokenOk(header: string | null): boolean {
  if (!tokenSet() || !header?.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice(7)), want = Buffer.from(process.env.LAB_DATA_TOKEN!);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// データの確認待ちの中身。specId: 決めた項目（データはまだない）。waiting: routine = クラウドが作る / human = 人が表から入れる。dataId: 確かめるデータ
// jobKey: 頼むたびに作る合い札（のハッシュ）。fireErrors・fireRetryAt: 続けて起動できなかった回数と、次に試す時刻
// prevDataId: 修正を指示された前の版のデータ（作り直すときに、前の版を元にして、指示された所だけ直してもらう）
export type DataWait = { specId?: number; waiting?: "routine" | "human"; failed?: string; comment?: string; dataId?: number; prevDataId?: number; error?: string; jobKey?: string; fireErrors?: number; fireRetryAt?: number };
export const dataWait = (payload: string | null | undefined): DataWait => { try { const v = JSON.parse(payload ?? "{}") as unknown; return isObj(v) ? (v as DataWait) : {}; } catch { return {}; } };
// 合い札と起動の記録を除いた中身（undefined にした項目は、JSON にすると消える）
const plainWait = (w: DataWait): DataWait => ({ ...w, jobKey: undefined, fireErrors: undefined, fireRetryAt: undefined });
type Row = Pick<ApprovalRow, "kind" | "status" | "routine_at" | "routine_tries"> & { payload?: string | null };
const forRoutine = (a: Row) => a.kind === "data" && a.status === "pending" && dataWait(a.payload).waiting === "routine";
export const dataWorking = (a: Row, now = Date.now()) => forRoutine(a) && !!a.routine_at && now - atMs(a.routine_at) < WORK_MS;
// AI が自動で進めている作業か（人の判断待ちに出さないもの）
export const dataAutoWork = (a: Row, now = Date.now()) => forRoutine(a) && dataRoutineOn() && (dataWorking(a, now) || a.routine_tries < AUTO_TRIES);

// 合い札: 合言葉だけでは、まだ頼んでいない依頼や、別の依頼にも届いてしまう。頼むときに渡した合い札を持つ作業だけが、その依頼を読み書きできる
// 頼み直すと新しい合い札になり、前の作業の合い札は使えなくなる。人に回した・入れ終わったときも使えなくなる
const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export function dataJobOk(a: Row, key: string | null): boolean {
  const want = dataWait(a.payload).jobKey;
  return forRoutine(a) && !!key && !!want && crypto.timingSafeEqual(Buffer.from(hash(key)), Buffer.from(want));
}
// 中身の確かめに通らなかった（problems: 問題の名前の全部。入口が 400 と一緒に返す）
export class DataCheckError extends Error { constructor(message: string, readonly problems: string[]) { super(message); } }
// 依頼が、もう処理されている（人が先に入れた・人に回した など）
export class DataJobGone extends Error { constructor() { super("この依頼は、もう処理されています"); } }

export function specOf(id: number | undefined): DeepSpec | null {
  const r = id ? (db().prepare("SELECT spec FROM deep_data WHERE id = ?").get(id) as { spec: string } | undefined) : undefined;
  return r ? (JSON.parse(r.spec) as DeepSpec) : null;
}

// 修正を指示された前の版の行と、その版で同じものを表した key（同じ案件のものだけ）
export function prevDataOf(a: Pick<ApprovalRow, "project_id" | "payload">): { rows: DeepRow[]; id?: string } | null {
  const id = dataWait(a.payload).prevDataId;
  const r = id ? (db().prepare("SELECT spec, rows FROM deep_data WHERE id = ? AND project_id = ?").get(id, a.project_id) as { spec: string; rows: string } | undefined) : undefined;
  if (!r) return null;
  const rows = JSON.parse(r.rows) as DeepRow[];
  return rows.length ? { rows, id: (JSON.parse(r.spec) as DeepSpec).check?.id } : null;
}
export const prevRowsOf = (a: Pick<ApprovalRow, "project_id" | "payload">) => prevDataOf(a)?.rows ?? null;

const sourceLines = (xs: DeepSource[] | undefined) => (xs ?? []).map((s) => `- ${s.name}${s.url ? ` ${s.url}` : ""}${s.use ? `（${s.use}）` : ""}`).join("\n");

// ルーティンが読む依頼文
export function dataRequestText(a: ApprovalRow): string {
  const p = getProject(a.project_id)!;
  const w = dataWait(a.payload);
  const spec = specOf(w.specId)!;
  const prevData = prevDataOf(a);
  const prev = prevData?.rows ?? null;
  return `案件 #${p.id}「${p.title}」のツールで使うデータを作ってください。

## ツール
対象: ${p.target}
何ができるか: ${p.solution}
要るデータ（アイデアに書かれたもの）: ${p.deep_need ?? "（書かれていない）"}

## 1件ごとの項目（この key だけ。すべての行に全部の key を書き、該当なしは "" にする。数は数のまま）
${spec.fields.map((f) => `- ${f.key}: ${f.label}（${f.kind === "fact" ? "事実" : "見立て"}）`).join("\n")}

## 要る件数と、抜けてはいけないもの
${spec.goal || "（決めていない。ツールの機能から考える）"}
全体で${TOOL_DATA_ROWS_MAX.toLocaleString("en-US")}件・JSON で${TOOL_DATA_MAX.toLocaleString("en-US")}文字まで。文字の値は200文字まで

## 使えそうな公開の表（AI が挙げた候補。実在するか・今も取れるかを確かめて使う）
${sourceLines(spec.sources) || "（挙がっていない。公開の表がないか探し、なければ見立てとして作る）"}

## データの説明（設計した AI の言葉）
${spec.note}${w.comment ? `\n\n## 運営者の修正の指示\n${w.comment}` : ""}${prev ? `\n\n## 前の版のデータ（${prev.length.toLocaleString("en-US")}件）
運営者が修正を指示した前の版です。この依頼文と同じ呼び出しに \`?prev=1\` を付けると（\`GET $LAB_DASHBOARD_URL/api/data-jobs/${a.id}?prev=1\`。合言葉と合い札も同じに付ける）、\`{"rows": [...]}\` で読めます。大きいので、画面に出さずにファイルに保存し、コードで読んでください。
前の版を元にして、修正の指示と、下の項目の変更に要る所だけを直します。指示にないもの（品物・行・値）は、前の版から消したり変えたりしません。` : ""}${checkText(spec.check, !!prev, prevData?.id)}

## 残った抜け（gaps）
入れる本文に \`"gaps": [...]\` を必ず書いてください。埋められなかった抜け・確かめられなかったこと（「抜けてはいけないもの」のうち見つからなかったもの、別の出どころと見比べられなかった値など）を、1件100文字まで・20件までで1件ずつ書きます（似たものはまとめる。空の項目は書かない）。何も残っていなければ \`"gaps": []\` にします。
${prev || w.comment ? "この依頼は運営者の修正の指示による作り直しなので、入れたデータは運営者が確かめます。" : "gaps が空で、上の確かめに例外の理由（explained）もなければ、運営者の確認を待たずに、このデータでツールを作り始めます。"}分からないことを空にしないでください。`;
}

// 確認待ちを1件、ルーティンに頼む
async function startDataRoutine(a: ApprovalRow, now: number, fetchImpl?: Fetch): Promise<void> {
  const stamp = Math.floor(now / 1000);
  const key = crypto.randomBytes(24).toString("hex");
  const before = dataWait(a.payload);
  const w = plainWait(before);
  const payload = JSON.stringify({ ...w, jobKey: hash(key) });
  // 先に「頼んだ」を記録し、記録できた呼び出しだけが起動する（2回起動しないように）
  if (!db().prepare("UPDATE approvals SET payload = ?, routine_at = datetime(?, 'unixepoch'), routine_url = NULL, routine_tries = routine_tries + 1 WHERE id = ? AND status = 'pending' AND routine_tries = ? AND payload IS ?").run(payload, stamp, a.id, a.routine_tries, a.payload).changes) return;
  let url: string | null;
  try {
    url = await fireRoutine(URL_VAR, TOKEN_VAR, `案件 #${a.project_id}「${getProject(a.project_id)?.title ?? ""}」のデータを作る\nデータの番号: ${a.id}\n合い札: ${key}`, fetchImpl);
  } catch (e) {
    // 頼んだ数には数えない。続けて起動できない・設定の間違いのときは、人に回す（先頭で止まり続けて、後ろの依頼まで止めないように）
    const errors = (before.fireErrors ?? 0) + 1;
    const back = JSON.stringify({ ...w, fireErrors: errors, fireRetryAt: now + FIRE_WAIT_MS });
    if (db().prepare("UPDATE approvals SET payload = ?, routine_at = ?, routine_url = ?, routine_tries = ? WHERE id = ? AND status = 'pending' AND payload IS ?").run(back, a.routine_at, a.routine_url, a.routine_tries, a.id, payload).changes
      && (errors >= FIRE_TRIES || (e instanceof RoutineFireError && e.permanent))) giveToHuman({ ...a, payload: back }, `クラウドの Claude Code を起動できませんでした（${e instanceof RoutineFireError ? `応答 ${e.status}` : "つながらない"}・${errors}回）`);
    throw e;
  }
  db().prepare("UPDATE approvals SET routine_url = ? WHERE id = ?").run(url, a.id);
  logEvent(a.project_id, "system", "data-routine", "データを作るのを、クラウドの Claude Code（ルーティン）に頼みました");
}

const pendingRows = () => (db().prepare("SELECT a.* FROM approvals a JOIN projects p ON p.id = a.project_id WHERE a.kind = 'data' AND a.status = 'pending' AND p.demo = 0 ORDER BY a.id").all() as ApprovalRow[]).filter(forRoutine);

// 見回りから呼ぶ: 同時に1件・1日 DATA_ROUTINE_PER_DAY 件まで頼む。頼み直しても入らなかったものは、人に回す
export async function autoDataRoutine(opts: { fetchImpl?: Fetch; now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  if (!dataRoutineOn()) return 0;
  const rows = pendingRows();
  for (const a of rows.filter((x) => x.routine_tries >= AUTO_TRIES && !dataWorking(x, now))) giveToHuman(a, `クラウドの Claude Code に${a.routine_tries}回頼みましたが、データが入りませんでした`);
  if (rows.some((a) => dataWorking(a, now))) return 0;
  const today = (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'data-routine' AND at > datetime(?, 'unixepoch', '-1 day')").get(Math.floor(now / 1000)) as { n: number }).n;
  const next = rows.find((a) => a.routine_tries < AUTO_TRIES && (dataWait(a.payload).fireRetryAt ?? 0) <= now);
  if (!next || today >= DATA_ROUTINE_PER_DAY) return 0;
  try {
    await startDataRoutine(next, now, opts.fetchImpl);
    return 1;
  } catch (e) {
    logEvent(next.project_id, "system", "data-routine-error", `データを作るルーティンに頼めませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return 0;
  }
}

export const HUMAN_DATA_REASON = "公開の表から作れるデータなので、AI には書かせていません。下の表を取ってきて、ファイルのまま入れてください（項目の名前が違うときは、Claude Code に渡すと形を直せます）。修正を指示すると、項目を決め直します。見送るなら却下してください。";
// 人に、表からデータを入れてもらう（ルーティンが作れなかったとき）。why: 理由。found: ルーティンが見つけた表（あれば、候補と入れ替える）
// 依頼がもう処理されていたら、何も変えずに false を返す
function giveToHuman(a: ApprovalRow, why: string, found: DeepSource[] = []): boolean {
  const w = plainWait(dataWait(a.payload));
  const spec = specOf(w.specId);
  const reason = `${why}。${found.length || spec?.sources?.length ? "下の表から、データを自分で入れてください。" : "データを自分で入れてください。"}修正を指示すると、もう一度クラウドに頼みます。見送るなら却下してください。`;
  const done = db().transaction(() => {
    const n = db().prepare("UPDATE approvals SET payload = ?, proposal = ?, reason = ? WHERE id = ? AND status = 'pending' AND payload IS ?")
      .run(JSON.stringify({ ...w, waiting: "human", failed: why }), `「${getProject(a.project_id)?.title ?? ""}」のデータを入れてください`, reason, a.id, a.payload).changes;
    if (n && found.length && spec) db().prepare("UPDATE deep_data SET spec = ? WHERE id = ?").run(JSON.stringify({ ...spec, sources: found }), w.specId);
    return n > 0;
  })();
  if (!done) return false;
  logEvent(a.project_id, "system", "data-routine-gave-up", `${why}。人の判断待ちに出しました`);
  notifyHuman(`${projectTitle(a.project_id)}あなたの判断待ち: データを入れてください（${why}）`);
  return true;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

// ルーティンが作ったデータを入れる。形が合わなければ理由を投げる（直して入れ直せる）。入れたら、人の確認に出す
// 受け取るのは、頼んだ確認待ちの、決めた項目の行と、出どころ・確かめたこと・画面に出す出典の文だけ
// approve: 自動で承認するときに呼ぶもの（試しで差し替える。ふだんは人が承認したときと同じ decide）
// 返す autoStarted: 自動の承認を始めたか（承認し終えたかではない。終わりは記録と判断待ちで分かる）
export function submitRoutineData(a: ApprovalRow, body: unknown, opts: { approve?: (approvalId: number, comment: string) => Promise<unknown> } = {}): { rows: number; autoStarted: boolean } {
  const w = dataWait(a.payload);
  const spec = specOf(w.specId);
  if (!forRoutine(a) || !spec) throw new Error("データを入れられる確認待ちではありません");
  if (!isObj(body)) throw new Error("JSON の形が違います");
  if (body.sources !== undefined && !Array.isArray(body.sources)) throw new Error("sources は、配列で書いてください（出どころがなければ []）");
  const failed = str(body.failed, 300);
  if (failed) {
    if (!giveToHuman(a, `クラウドの Claude Code がデータを作れませんでした（${failed}）`, cleanSources(body.sources))) throw new DataJobGone();
    return { rows: 0, autoStarted: false };
  }
  if (!Array.isArray(body.rows) || !body.rows.length) throw new Error("rows に、1件ずつの配列を書いてください");
  const clean = cleanRows(body.rows, spec.fields, Number.MAX_SAFE_INTEGER);
  if (clean.length !== body.rows.length) throw new Error(`形に合わない行が${body.rows.length - clean.length}件あります（全部の key があるか・最初の項目 ${spec.fields[0].key} が空でないか・値が文字か数か真偽か）`);
  const rows: DeepRow[] = capRows(clean);
  if (rows.length !== clean.length) throw new Error(`${clean.length}件のうち${clean.length - rows.length}件が、同じ行の重なりか、上限（${TOOL_DATA_ROWS_MAX}件・${TOOL_DATA_MAX}文字）を超えています`);
  // 中身の確かめ（単位がそろっているか・値の跳ね・件数の少なさ・抜け・前の版から消えたもの。dataCheck.ts）
  const judged = judgeData(rows, spec.check, prevDataOf(a), body.explained);
  if ("error" in judged) throw new DataCheckError(judged.error, judged.problems);
  const sources = cleanSources(body.sources);
  if (Array.isArray(body.sources) && sources.length !== body.sources.length) throw new Error("sources は、name・url（https）・license・use を書いたものを5つまでにしてください");
  if (spec.sources?.length && !sources.length) throw new Error("公開の表から作るデータなので、sources に出どころを書いてください");
  if (sources.some((s) => !s.url || !s.license)) throw new Error("sources の url（https）と license（使ってよい条件）は、どれにも書いてください");
  const checks = str(body.checks, 800);
  if (!checks) throw new Error("checks に、件数・抜け・値の確かめ方と、確かめられなかったことを書いてください");
  // 残った抜けは、切ったり消したりせずにそのまま人に見せるので、上限を超える・空の項目は、理由を返して直してもらう
  if (body.gaps !== undefined && (!Array.isArray(body.gaps) || body.gaps.some((g) => typeof g !== "string"))) throw new Error("gaps は、残った抜けを文字で1件ずつ書いた配列にしてください（なければ []）");
  const gaps = Array.isArray(body.gaps) ? (body.gaps as string[]).map((g) => g.replace(/\s+/g, " ").trim()) : undefined;
  if (gaps && gaps.length > GAPS_MAX) throw new Error(`gaps は${GAPS_MAX}件までにしてください（似たものはまとめる）`);
  if (gaps?.some((g) => !g)) throw new Error("gaps に空の項目があります。残った抜けがなければ [] にしてください");
  if (gaps?.some((g) => g.length > GAP_MAX)) throw new Error(`gaps の1件は${GAP_MAX}文字までにしてください`);
  const explained = Object.keys(judged.explained).length ? { explained: judged.explained } : {};
  const full: DeepSpec = { ...spec, sources: spec.sources, from: { sources, checks, credit: str(body.credit, 200), ...explained, ...(gaps ? { gaps } : {}) } };
  const auto = dataAutoOk({ explained: judged.explained, gaps, revising: !!(w.prevDataId || w.comment) });
  db().transaction(() => {
    const dataId = Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows) VALUES (?, ?, ?)").run(a.project_id, JSON.stringify(full), JSON.stringify(rows)).lastInsertRowid);
    const n = db().prepare("UPDATE approvals SET payload = ?, proposal = ?, reason = ? WHERE id = ? AND status = 'pending' AND payload IS ?").run(
      JSON.stringify({ dataId }), `「${getProject(a.project_id)?.title ?? ""}」のデータ（${rows.length}件）を確かめる`,
      "クラウドの Claude Code が作ったデータです。出どころ・使ってよい条件・確かめたことと、下の例を見て、問題がなければ承認してください。承認すると、このデータでツールを作ります。修正を指示すると作り直します。自分で入れ替えることもできます。", a.id, a.payload).changes;
    if (!n) throw new DataJobGone();
    logEvent(a.project_id, "ai", "deep-data", `クラウドの Claude Code（ルーティン）が、データを作って入れました（${rows.length}件・項目${spec.fields.length}個・出どころ${sources.length}件）`);
  })();
  if (!auto) {
    notifyHuman(`${projectTitle(a.project_id)}あなたの判断待ち: クラウドの Claude Code が作ったデータ（${rows.length}件）を確かめてください`);
    return { rows: rows.length, autoStarted: false };
  }
  // 自動の承認（人が承認したときと同じ decide を通す。ツール作りに進む）。承認はツール作り（AI を何回も呼ぶ）まで続くので、終わりを待たずに
  // 「自動の承認を始めた」（autoStarted）と返す。うまくいかなければ、人の確認に残して知らせる
  // 記録と知らせは、それぞれ失敗しても、もう片方は試す（記録の書き込みに失敗して、人に知らせ損ねないように）
  const tryDo = (f: () => void) => { try { f(); } catch (e) { console.error(e); } };
  void (opts.approve ?? ((id, comment) => decide(id, "approve", comment)))(a.id, DATA_AUTO_COMMENT).then(
    () => tryDo(() => logEvent(a.project_id, "system", "deep-data-auto", `データ（${rows.length}件）を自動で承認しました（${DATA_AUTO_COMMENT}）`)),
    (e: unknown) => {
      tryDo(() => logEvent(a.project_id, "system", "deep-data-auto", `データを自動で承認できませんでした（${e instanceof Error ? e.message : String(e)}）。人の確認に残します`));
      tryDo(() => notifyHuman(`${projectTitle(a.project_id)}あなたの判断待ち: クラウドの Claude Code が作ったデータ（${rows.length}件）を確かめてください（自動の承認に失敗）`));
    },
  ).catch((e: unknown) => console.error(e));
  return { rows: rows.length, autoStarted: true };
}

// データを人の確認なしで承認してよいか（12/27 に運営者が決めた。運営者が見ても分からない所が多く、確認の手間が重かった）
// コードの確かめ（件数・単位・跳ね・抜け・消えた品物）と、出どころ・使ってよい条件・確かめたことの必須は、ここまでで済んでいる。そのうえで:
// - 例外の理由（explained）を書いて通した問題がない（理由が本当かは人が見る）
// - ルーティンが「残った抜け」を空と書いた（gaps: []。書いていない・何か残っているなら人が見る）
// - 運営者の修正の指示による作り直しではない（指示どおり直ったかは、指示した人が見る）
// データの誤りは、このあとのツールのチェックと、運営者の最初の公開の承認でも気づける
export const GAPS_MAX = 20; // 残った抜けの件数の上限
export const GAP_MAX = 100; // 残った抜けの1件の文字数の上限
export const DATA_AUTO_COMMENT = "自動で承認: コードの確かめに例外なし・残った抜けなし・作り直しではない";
export function dataAutoOk(o: { explained: Record<string, string>; gaps: string[] | undefined; revising: boolean }): boolean {
  return !Object.keys(o.explained).length && !!o.gaps && o.gaps.length === 0 && !o.revising;
}
