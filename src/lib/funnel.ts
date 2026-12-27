import { db, type ProjectRow } from "./db";
import { logEvent, projectTotals } from "./loop";
import { notifyHuman } from "./liveNotify";
import { CHANNEL_LABEL, channelSteps, maskChannels, topKinds, isUaKind, type ChannelKey, type ChannelRow } from "./channels";
import { jstDay } from "./sns";
import { PLAY_TIME_MARKS, RESULT_MARKS, depthValueOk } from "../../lp-site/src/lp/playDepth";
import { parseToolError } from "../../lp-site/src/lp/toolErrors";

// 案件ごとの「ページの中での動き」。訪問した人が、どこまで進んだか（今の版）
// 人数は訪問者ごと・1日1回で数える（同じ人が別の日に来ると2人と数える。訪問数と同じ数え方）

export type FunnelStep = { key: string; label: string; visitors: number; ofVisits: number | null };
export type Funnel = {
  version: number;
  visits: number;
  steps: FunnelStep[]; // 訪問 → … → 成果
  depth: { percent: number; visitors: number }[]; // どこまで読んだか
  fullScreen: boolean; // この版が、画面いっぱいに出す遊びのツール（短いページ）か。ページが動かないので、読んだ深さは測っていない（提案箱 #266）
  sections: { section: string; visitors: number }[]; // 部品のLPで、各部分が半分見えた人
  errors: number; // 登録に失敗した人
  hasEvents: boolean; // ページの中の動きの記録が届いているか（表を作る前・訪問0のときは false）
  play: PlayDepth | null; // 遊びの深さ（動くツールだけ）
  toolErrors: ToolError[]; // 来た人の画面で、ツールの中で起きたエラー（動くツールだけ。人の多い順）
};

// 本番で来た人の画面で、ツールの中で起きたエラー（種類と行の番号。人数は訪問者ごと・1日1回）
export type ToolError = { name: string; line: number | null; visitors: number };
export function toolErrors(rows: { name: string; detail: string; visitors: number }[]): ToolError[] {
  const by = new Map<string, ToolError>();
  for (const r of rows) {
    if (r.name !== "tool_error") continue;
    const e = parseToolError(r.detail);
    if (!e) continue;
    const k = `${e.name}|${e.line}`;
    const x = by.get(k) ?? { ...e, visitors: 0 };
    x.visitors += r.visitors;
    by.set(k, x);
  }
  return [...by.values()].sort((a, b) => b.visitors - a.visitors || (a.line ?? 0) - (b.line ?? 0));
}
export const toolErrorLabel = (e: ToolError) => `${e.name}${e.line ? `（${e.line}行目）` : ""}`;

// 取り込みのたびに呼ぶ。公開中の版で、エラーが起きた人が前に知らせたときより増えていたら、経過に残して知らせる（-error の通知。同じ種類は1時間に1回まで）
export function checkToolErrors(p: ProjectRow): void {
  if (p.kind !== "tool") return;
  const v = p.public_version ?? p.lp_version;
  const errs = toolErrors(db().prepare("SELECT name, detail, visitors FROM lp_funnel WHERE project_id = ? AND version = ? AND name = 'tool_error'").all(p.id, v) as { name: string; detail: string; visitors: number }[]);
  const n = errs.reduce((a, e) => a + e.visitors, 0);
  let seen = { v: 0, n: 0 };
  try { if (p.tool_errors_seen) seen = JSON.parse(p.tool_errors_seen) as { v: number; n: number }; } catch {}
  if (n <= (seen.v === v ? seen.n : 0)) return;
  db().prepare("UPDATE projects SET tool_errors_seen = ? WHERE id = ?").run(JSON.stringify({ v, n }), p.id);
  logEvent(p.id, "system", "tool-runtime-error", `公開中の第${v}版のツールで、来た人の画面でエラーが起きました（のべ${n}人: ${errs.slice(0, 3).map((e) => `${toolErrorLabel(e)} ${e.visitors}人`).join("・")}）`);
}

// 遊びの深さの記録が届いていないツール（提案箱 #265。公開サイトの表の決まりが遊びの深さを断っていて、どの作品も「遊び始めた 0人」だった）
// 公開中の版で「ツールを操作した」が PLAY_DEPTH_MIN_USERS 人以上なのに、遊んだ時間（play_time）の記録が1件もないもの
export const PLAY_DEPTH_MIN_USERS = 20;
export function playDepthMissing(): { id: number; title: string; users: number }[] {
  return db().prepare(
    `SELECT p.id, p.title, (SELECT MAX(f.visitors) FROM lp_funnel f WHERE f.project_id = p.id AND f.version = COALESCE(p.public_version, p.lp_version) AND f.name = 'tool_use') AS users
     FROM projects p WHERE p.kind = 'tool' AND p.demo = 0 AND p.public_slug IS NOT NULL
       AND (p.stage NOT IN ('killed', 'rejected') OR (p.stage = 'killed' AND p.public_kept = 1))
       AND NOT EXISTS (SELECT 1 FROM lp_funnel f WHERE f.project_id = p.id AND f.version = COALESCE(p.public_version, p.lp_version) AND f.name = 'play_time')`,
  ).all().filter((r) => ((r as { users: number | null }).users ?? 0) >= PLAY_DEPTH_MIN_USERS) as { id: number; title: string; users: number }[];
}
// 取り込みのあとに呼ぶ。届いていないツールがあれば、1日に1回だけ経過に残して運営者に知らせる（AI は呼ばない）
export function notifyPlayDepthMissing(today = jstDay()): boolean {
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'play-depth-missing' AND date(at, '+9 hours') = ?").get(today)) return false;
  const missing = playDepthMissing();
  if (!missing.length) return false;
  const text = `遊びの深さの記録が届いていません: ${missing.slice(0, 5).map((m) => `#${m.id}「${m.title}」（操作 ${m.users}人・遊び始めた 0人）`).join("、")}${missing.length > 5 ? ` ほか${missing.length - 5}件` : ""}。公開サイトの Supabase の lp_events の表の決まり（supabase/schema.sql の「追加（遊びの深さ・ツールのエラー）」）を確かめてください`;
  logEvent(null, "system", "play-depth-missing", text.slice(0, 500));
  notifyHuman(text);
  return true;
}

// 遊びの深さ: 来た人1人あたり、どれだけ遊んだか（来た人数に左右されない、面白さの目安）
// AIの判断の材料には、案件のねらいに合わせた見方と一緒に渡す（playText。11/26 に運営者が決めた）。当たりの判定（hits.ts）には、まだ使わない
// 公開サイトが、遊んだ時間・結果を出した回数・結果の種類が決まった区切りを超えたときに記録する（lp-site/src/lp/playDepth.ts）
// 人数は、ほかの段と同じく訪問者ごと・1日1回で数える
export type PlayDepth = {
  users: number; // 遊び始めた人（枠の中で初めて触った・押した・振った人。割合の分母）
  time: { mark: number; visitors: number }[]; // その秒数以上遊んだ人
  halfTime: number | null; // 遊び始めた人の半分以上が遊んだ秒数（区切りの中でいちばん長いもの。15秒に届かなければ null）
  results: { mark: number; visitors: number }[]; // 結果をその回数以上出した人（1回は、1回を数える版の画面の記録があるときだけ。割合は resultBase に対して）
  resultBase: number; // 1回を数える版の画面で、遊び始めたか結果を出した人（結果まで行った割合の分母。0なら、結果まで行った割合は未計測）
  kinds: { mark: number; visitors: number }[]; // 結果をその種類以上出した人（結果の種類が決まっているツールだけ）
  revisit: number; // この版に、別の日にまた来た人
  hasData: boolean; // 遊びの深さの記録が届いているか
};
// 遊び始めた人は、遊んだ時間の 0秒 として記録する（lp-site/src/lp/playDepth.ts）
const PLAY_START = "0";



// 画面いっぱいに出す遊びのツール（短い形の印 short の版）は、ツールの枠を画面に固定し、ページが動かない。読んだ深さはページのスクロールでしか送らないので、
// いつも0人になる。AIが計測の故障と読まないよう、読んだ深さの代わりにこの説明を出す（提案箱 #266）
export const FULL_SCREEN_DEPTH_NOTE = "全画面の遊びなので読んだ深さは測っていない。『ツールを操作した』は画面に1回触れたら数えるので、ほぼ訪問と同じになる。遊んだかは遊びの深さで見る";
// 版ごとに、その版の中身（lp_versions の lp）の短い形の印（short）で決める。案件のいまのねらいでは決めない
// （ねらいを変えた案件の、スクロールできた過去版の実測値を隠さないため。PR #502 のレビューの指摘）
// 中身の記録がない版（版の記録がない古い版）は、全画面かどうか分からないので、読んだ深さを隠さない
export function isFullScreenVersion(p: Pick<ProjectRow, "id" | "kind">, version: number): boolean {
  if (p.kind !== "tool") return false;
  const raw = db().prepare("SELECT lp FROM lp_versions WHERE project_id = ? AND version = ? ORDER BY id DESC LIMIT 1").pluck().get(p.id, version) as string | undefined;
  if (!raw) return false;
  try {
    const lp = JSON.parse(raw) as { short?: unknown; tool?: unknown };
    return lp.short === true && !!lp.tool;
  } catch {
    return false;
  }
}

const SECTION_LABEL: Record<string, string> = { pains: "困りごと", features: "できること", faq: "よくある質問", signup: "登録フォーム" };

// 作った版と、記録がある版のすべて（新しい順）
export function funnelVersions(p: ProjectRow): number[] {
  const rows = db().prepare("SELECT version AS v FROM lp_versions WHERE project_id = ? UNION SELECT lp_version AS v FROM metrics WHERE project_id = ? AND lp_version IS NOT NULL UNION SELECT version AS v FROM lp_funnel WHERE project_id = ?").all(p.id, p.id, p.id) as { v: number }[];
  return [...new Set([...rows.map((r) => r.v), p.public_version ?? p.lp_version])].sort((a, b) => b - a);
}

// version を省くと、いま公開中の版
export function funnel(p: ProjectRow, versionArg?: number): Funnel {
  const version = versionArg ?? p.public_version ?? p.lp_version;
  const t = projectTotals(p.id, version);
  const shares = t.rows.reduce((n, r) => n + (r.shares ?? 0), 0);
  const rows = db().prepare("SELECT name, detail, visitors FROM lp_funnel WHERE project_id = ? AND version = ?").all(p.id, version) as { name: string; detail: string; visitors: number }[];
  const count = (name: string, detail = "") => rows.filter((r) => r.name === name && r.detail === detail).reduce((n, r) => n + r.visitors, 0);
  const depth = [50, 75, 100].map((percent) => ({ percent, visitors: count("scroll_depth", String(percent)) }));
  const of = (n: number) => (t.visits ? n / t.visits : null);
  const half = depth[0].visitors;
  const steps: FunnelStep[] = p.kind === "tool"
    ? [
        // ツールはページの上の方にあるので、読んだ深さは段に入れず、下に別に出す
        { key: "visit", label: "訪問した", visitors: t.visits, ofVisits: of(t.visits) },
        { key: "tool_view", label: "ツールが画面に入った", visitors: count("section_view", "tool"), ofVisits: of(count("section_view", "tool")) },
        { key: "use", label: "ツールを操作した", visitors: t.signups, ofVisits: of(t.signups) },
        { key: "share", label: "シェアした", visitors: shares, ofVisits: of(shares) },
      ]
    : [
        { key: "visit", label: "訪問した", visitors: t.visits, ofVisits: of(t.visits) },
        { key: "half", label: "ページの半分まで読んだ", visitors: half, ofVisits: of(half) },
        { key: "cta", label: "登録ボタンを押した", visitors: count("cta_click"), ofVisits: of(count("cta_click")) },
        { key: "form", label: "メール欄に入力を始めた", visitors: count("form_start"), ofVisits: of(count("form_start")) },
        { key: "signup", label: "事前登録した", visitors: t.signups, ofVisits: of(t.signups) },
      ];
  const sections = Object.keys(SECTION_LABEL).map((k) => ({ section: SECTION_LABEL[k], visitors: count("section_view", k) })).filter((x) => x.visitors > 0);
  return { version, visits: t.visits, steps, depth, fullScreen: isFullScreenVersion(p, version), sections, errors: count("sign_up_error"), hasEvents: rows.some((r) => r.name !== "revisit"), play: p.kind === "tool" ? playDepth(rows) : null, toolErrors: p.kind === "tool" ? toolErrors(rows) : [] };
}

export function playDepth(all: { name: string; detail: string; visitors: number }[]): PlayDepth {
  const rows = all.filter((r) => depthValueOk(r.name, r.detail)); // ありえない値は外す（前に送り込まれた記録にも耐える）
  const count = (name: string, detail: string) => rows.filter((r) => r.name === name && r.detail === detail).reduce((n, r) => n + r.visitors, 0);
  const users = count("play_time", PLAY_START);
  const resultBase = count("results", "0");
  const time = PLAY_TIME_MARKS.map((mark) => ({ mark, visitors: count("play_time", String(mark)) }));
  const kindMarks = [...new Set(rows.filter((r) => r.name === "result_kinds").map((r) => Number(r.detail)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  const reached = time.filter((x) => users > 0 && x.visitors * 2 >= users);
  return {
    users,
    time,
    halfTime: reached.length ? reached[reached.length - 1].mark : null,
    // 1回（結果まで行った）は提案箱 #127 から数え始めた。数える前の画面の人が混じった版でも、分母を「1回を数える版の画面の人」（結果の 0回）に
    // そろえて割合を出す。その記録がない版では、未計測として出さない（人数の大小で決めると、混じった版で少なく出る。PR #260 のレビューの指摘）
    results: RESULT_MARKS.filter((mark) => mark !== 1 || resultBase > 0).map((mark) => ({ mark, visitors: count("results", String(mark)) })),
    resultBase,
    kinds: kindMarks.map((mark) => ({ mark, visitors: count("result_kinds", String(mark)) })),
    revisit: count("revisit", ""),
    hasData: rows.some((r) => r.name === "play_time" || r.name === "results" || r.name === "result_kinds"),
  };
}

// 遊び始めた人がこれより少ないうちは、割合の差を信じすぎないよう書き添える
export const PLAY_FEW_USERS = 20;

// ねらいごとの、遊びの深さの見方（一律に「長く遊ばせる」方向へ直させない。役に立つツールは、すぐ用が済むのも良い結果）
export function playLens(aim: string | null): string {
  if (aim === "spread") return "ねらいは「広がる」: 触ったあとも遊び続けたか（60秒以上）と、結果を何回も出したか（2回以上）を良い結果として見る。シェアの数も合わせて見る";
  if (aim === "return") return "ねらいは「また来てもらう」: 別の日にまた来た人をいちばん重く見る。1回の遊んだ時間は参考にとどめる";
  if (aim === "useful") return "ねらいは「役に立つ」: 目的の操作まで行けたか（ツールを操作した人）を見る。短い時間で終わるのは、すぐ用が済んだということで悪くない。遊んだ時間や結果を出した回数を増やすための変更はしない";
  return "ねらいが決まっていない案件: 遊んだ時間の長さだけで良し悪しを決めない";
}

// AIの判断に渡す、遊びの深さ（動くツールで、記録が届いているときだけ）。人数と、遊び始めた人に対する割合を並べる（再訪は人数だけ）
// 見方で使う区切りは、0人でも出す（0人だったのか、測っていないのかを区別できるように。PR #207 の ai-review の指摘）
const KEY_TIME_MARKS: number[] = [15, 60];
const KEY_RESULT_MARKS: number[] = [2];
export function playText(p: Pick<ProjectRow, "kind" | "aim">, d: PlayDepth | null): string {
  if (p.kind !== "tool" || !d || (!d.hasData && !d.revisit)) return "";
  // 遊びの記録がまだ届いていないときは、「遊び始めた 0人」と書かない（誰も遊ばなかったと読めるため）。再訪の人数だけ渡す（PR #207 の ai-review の指摘）
  if (!d.hasData) return `\n遊びの深さ: 遊びの記録はまだ届いていない（別の日にまた来た ${d.revisit}人。遊ばずにページだけ見た人も入る）\n見方: ${playLens(p.aim)}`;
  const pc = (n: number, base = d.users) => (base ? `${Math.round((n / base) * 100)}%` : "—");
  const time = d.time.filter((x) => x.visitors > 0 || KEY_TIME_MARKS.includes(x.mark)).map((x) => `${x.mark < 60 ? `${x.mark}秒` : `${x.mark / 60}分`}以上 ${x.visitors}人（${pc(x.visitors)}）`).join("・");
  // 1回以上は、数えている版（d.results に入っている）なら0人でも出す（0%と未計測を区別できるように。PR #260 のレビューの指摘）
  const results = d.results.filter((x) => x.visitors > 0 || x.mark === 1 || KEY_RESULT_MARKS.includes(x.mark)).map((x) => (x.mark === 1 ? `1回以上 ${x.visitors}人（${pc(x.visitors, d.resultBase)}。1回を数え始めたあとの${d.resultBase}人に対して）` : `${x.mark}回以上 ${x.visitors}人（${pc(x.visitors)}）`)).join("・");
  const kinds = d.kinds.filter((x) => x.visitors > 0).map((x) => `${x.mark}種類以上 ${x.visitors}人（${pc(x.visitors)}）`).join("・");
  const parts = [
    `遊び始めた ${d.users}人`,
    time ? `遊んだ時間: ${time}` : "",
    results ? `結果を出した回数: ${results}` : "",
    kinds ? `出した結果の種類: ${kinds}` : "",
    // 再訪は人数だけ。遊ばずにページだけ見た人も入るので、遊び始めた人で割ると意味がずれる（PR #207 の ai-review の指摘に、運営者が決めた）
    `別の日にまた来た ${d.revisit}人`,
  ].filter(Boolean);
  const few = d.users < PLAY_FEW_USERS ? `（遊び始めた人が${PLAY_FEW_USERS}人未満のうちは、割合の差は偶然の可能性が高い）` : "";
  return `\n遊びの深さ（今の版。割合は遊び始めた人に対して）: ${parts.join(" / ")}${few}\n見方: ${playLens(p.aim)}`;
}

// 「広がる」の判定の記録に並べる、今の版の遊びの深さ（結果まで行った人・2回以上結果を出した人）。
// 外れたときに、結果まで行かないのか、行っても繰り返さない・シェアしないのかを見分けるため（提案箱 #127）。記録がなければ空
export function spreadPlayNote(p: ProjectRow): string {
  const d = p.kind === "tool" ? funnel(p).play : null;
  // 操作より先に結果が届いた人は、遊び始めた人（play_time の 0秒）に入らないので、遊び始めた人が0人でも結果の記録があれば書く（PR #260 のレビューの指摘）
  if (!d || (!d.users && !d.resultBase)) return "";
  const pc = (n: number, base: number) => `${Math.round((n / base) * 100)}%`;
  const one = d.results.find((x) => x.mark === 1);
  const two = d.results.find((x) => x.mark === 2)?.visitors ?? 0;
  // 結果まで行った割合は、1回を数え始めたあとの人（resultBase）に対して。その記録がない版では未計測と書く（PR #260 のレビューの指摘）
  const reached = one ? `結果まで行った${one.visitors}人（1回を数え始めたあとの${d.resultBase}人の${pc(one.visitors, d.resultBase)}）` : "結果まで行った人は未計測（1回を数え始める前の版）";
  // 2回以上は人数だけ書く。結果は操作しなくても数えるので、2回以上の人は遊び始めた人（操作した人）の一部とは限らず、
  // 集計（区切りごとの人数）からは両方を記録した人の重なりを取れない。割合にすると100%を超えることがある（PR #260 のレビューの指摘）
  const repeat = `2回以上結果を出した${two}人（遊び始めた${d.users}人とは別に数えるので、割合は出さない）`;
  return `（今の版の遊びの深さ: ${reached}・${repeat}）`;
}

// AIの判断に渡す文
export function funnelText(p: ProjectRow): string {
  const f = funnel(p);
  // 直したばかりで今の版に訪問がないときも、前の版の数字は渡す（直す前がどうだったかを見失わないように）
  if (!f.visits) { const prev = previousText(p, f.version); return prev ? `今の版（第${f.version}版）はまだ訪問なし${prev}` : ""; }
  const pc = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
  // 流入元は訪問の記録から数えるので、ページの中での動きの記録がない版でも渡す
  const channels = channelText(p, f.version).trim();
  // 来た人の画面で起きたツールのエラーは、AIの判断にも渡す（遊べていないかもしれないため）
  const errs = f.toolErrors.length ? `\n来た人の画面で起きたツールのエラー: ${f.toolErrors.slice(0, 5).map((e) => `${toolErrorLabel(e)} ${e.visitors}人`).join(" / ")}` : "";
  const prev = previousText(p, f.version);
  // 遊びの深さ（遊んだ時間・結果を出した回数・再訪）は、ねらいに合わせた見方と一緒に渡す
  const play = playText(p, f.play);
  if (!f.hasEvents) return `${channels}${play}${errs}${prev}`.trim();
  return `ページの中での動き（第${f.version}版・訪問者に対する割合）: ${f.steps.map((s) => `${s.label} ${s.visitors}人（${pc(s.ofVisits)}）`).join(" → ")}
${f.fullScreen ? FULL_SCREEN_DEPTH_NOTE : `読んだ深さ: ${f.depth.map((d) => `${d.percent}%まで ${d.visitors}人`).join(" / ")}`}${f.errors ? ` / 登録の失敗 ${f.errors}人` : ""}${channels ? `\n${channels}` : ""}${play}${errs}${prev}`;
}

// 前の版との比べ: ページを直して新しい版になると、新しい版の少ない数字しか見えず、直しが効いたかを比べられなかった（運営者が、毎日の直しが過去に基づいているかを尋ね、足すと決めた）
// 今の版より前で、訪問のあるいちばん新しい版の動きと、今の版で変えたこと（版のメモ）を並べる
export function previousText(p: ProjectRow, version: number): string {
  const pc = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
  const prev = funnelVersions(p).filter((v) => v < version).map((v) => funnel(p, v)).find((f) => f.visits > 0);
  if (!prev) return "";
  const note = (db().prepare("SELECT note FROM lp_versions WHERE project_id = ? AND version = ?").get(p.id, version) as { note: string | null } | undefined)?.note;
  const steps = prev.hasEvents ? `: ${prev.steps.map((s) => `${s.label} ${s.visitors}人（${pc(s.ofVisits)}）`).join(" → ")}` : "";
  return `\n前の版（第${prev.version}版・訪問${prev.visits}人）${steps}${note ? `\n第${version}版で変えたこと: ${note.replace(/\s+/g, " ").slice(0, 120)}` : ""}\n（版ごとの人数が少ないうちは、差は偶然の可能性が高い）`;
}

// 流入元ごとに、どこまで進んだか（件数が少ないうちは偶然の差が大きい）
function channelText(p: ProjectRow, version: number): string {
  const rows = channelRows(p.id, version, false);
  if (!rows.length) return "";
  const steps = channelSteps(p.kind === "tool");
  return `\n流入元ごと（件数が少ないうちは偶然の差が大きい）: ${rows.map((r) => `${r.label} ${r.visitors}人（${steps.map((s) => `${s.label} ${r.steps[s.key] ?? 0}人`).join("・")}）`).join(" / ")}`;
}

// 流入元ごとの人数（来訪者には、ほかのサイトの名前をまとめて出す）
export function channelRows(projectId: number, version: number, owner: boolean): ChannelRow[] {
  const row = db().prepare("SELECT data FROM lp_channels WHERE project_id = ? AND version = ?").get(projectId, version) as { data: string } | undefined;
  const rows = row ? (JSON.parse(row.data) as ChannelRow[]) : [];
  return owner ? rows : maskChannels(rows);
}

// 昨日と一昨日の流入元（全案件の合計。提案箱 #155）。毎日の計画の材料
// 跳ねた日に、どの流入元（検索・一覧・外のサイトなど）で増えたかを、AIが見分けられるようにする。ほかのサイトは、訪問者の多い上位3件までサイト名を出す
export const SPIKE_RATIO = 1.5;
const CHANNEL_ORDER: ChannelKey[] = ["x", "threads", "bluesky", "index", "home", "search", "meta", "site", "direct"];
const OTHER_HOSTS = 3;

// その日の流入元ごとの訪問者・利用（全案件の合計）。並びは決まった順で、ほかのサイトは訪問者の多い上位3件までサイト名を出し、残りは1行にまとめる
// missing: 訪問のあった案件のうち、流入元の記録がない案件の数（ホームの「今日どこから来たか」と、毎日の計画の材料の channelDayLine で使う）
export function channelDayRows(day: string): { rows: { label: string; visitors: number; conv: number }[]; missing: number } {
  const rows = db().prepare(
    "SELECT d.channel, d.host, SUM(d.visitors) AS v, SUM(d.conv) AS c FROM lp_channel_days d JOIN projects p ON p.id = d.project_id WHERE p.demo = 0 AND d.day = ? GROUP BY d.channel, d.host",
  ).all(day) as { channel: ChannelKey; host: string; v: number; c: number }[];
  const out = CHANNEL_ORDER.flatMap((k) => rows.filter((r) => r.channel === k).map((r) => ({ label: CHANNEL_LABEL[k], visitors: r.v, conv: r.c })));
  const others = rows.filter((r) => r.channel === "other").sort((a, b) => b.v - a.v || a.host.localeCompare(b.host));
  for (const r of others.slice(0, OTHER_HOSTS)) out.push({ label: `ほかのサイト（${r.host}）`, visitors: r.v, conv: r.c });
  const rest = others.slice(OTHER_HOSTS);
  if (rest.length) out.push({ label: `ほかのサイト（そのほか${rest.length}件）`, visitors: rest.reduce((n, r) => n + r.v, 0), conv: rest.reduce((n, r) => n + r.c, 0) });
  return { rows: out, missing: missingChannelDays(day, day) };
}

export function channelDayLine(day: string): string {
  const { rows, missing } = channelDayRows(day);
  // 訪問のあった案件のうち、流入元の記録がない案件があれば、全案件の内訳ではないと書く（一部だけ取り込まれた日を、全案件の内訳として読ませないため）
  const note = missing ? `一部未集計（訪問のあった案件のうち${missing}件は流入元の記録がない。` : "";
  if (!rows.length) return missing ? `記録なし（訪問のあった案件${missing}件の流入元の記録がない）` : "記録なし";
  const parts = rows.map((r) => `${r.label} ${r.visitors}人（利用・登録${r.conv}）`);
  return note ? `${note}以下は記録のある案件だけの合計で、全案件の内訳ではない）: ${parts.join(" / ")}` : parts.join(" / ");
}

// 昨日と、その前の7日の流入元ごとの1日平均との差（多く増えた順）。比べられる記録がなければ null
// 訪問のあった案件・日（昨日と前の7日）に、1つでも流入元の記録がないときは、比べられないとする（取り込みの前の日・一部だけ取り込まれた日など。欠けた分を0人として比べないため）
// ほかのサイトは、日ごとの内訳と同じく、サイト名を出すのは上位3件まで（残りは1行にまとめる）
const COMPARE_ROWS = 6;
// 跳ねた流入元（昨日が前の7日平均の SPIKE_RATIO 倍以上）で、利用・登録が訪問の LOW_CONV 未満なら、端末の種類の内訳を添える（提案箱 #286）
// 1種類の端末に偏り利用がほぼ0なら、人でない読み込み（ボット・下見の読み込み）の疑いを、計画のAIが見分けられるようにする
const LOW_CONV = 0.1;
const KIND_MIN_RATE = 0.5;
type CompareRow = { label: string; y: number; avg: number; conv: number; kinds: Map<string, number> };
const addKinds = (to: Map<string, number>, json: string | null) => {
  if (!json) return;
  try {
    for (const [k, n] of JSON.parse(json) as [unknown, unknown][]) if (isUaKind(k) && Number.isInteger(n) && (n as number) > 0) to.set(k, (to.get(k) ?? 0) + (n as number));
  } catch { /* 壊れた記録は内訳に入れない */ }
};
export function channelCompareLine(now = Date.now()): string | null {
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  if (missingChannelDays(day(8), day(1)) > 0) return null;
  const q = db().prepare(
    "SELECT d.channel, d.host, SUM(d.visitors) AS v, SUM(d.conv) AS c FROM lp_channel_days d JOIN projects p ON p.id = d.project_id WHERE p.demo = 0 AND d.day >= ? AND d.day <= ? GROUP BY d.channel, d.host",
  );
  const yRows = q.all(day(1), day(1)) as { channel: ChannelKey; host: string; v: number; c: number }[];
  const bRows = q.all(day(8), day(2)) as { channel: ChannelKey; host: string; v: number }[];
  if (!yRows.length) return null;
  const kRows = db().prepare(
    "SELECT d.channel, d.host, d.kinds FROM lp_channel_days d JOIN projects p ON p.id = d.project_id WHERE p.demo = 0 AND d.day = ? AND d.kinds IS NOT NULL",
  ).all(day(1)) as { channel: ChannelKey; host: string; kinds: string }[];
  const rows = new Map<string, CompareRow & { other: boolean }>();
  const row = (r: { channel: ChannelKey; host: string }) => {
    const id = `${r.channel}|${r.host}`;
    const cur = rows.get(id) ?? { label: r.channel === "other" ? `ほかのサイト（${r.host}）` : CHANNEL_LABEL[r.channel], y: 0, avg: 0, conv: 0, kinds: new Map<string, number>(), other: r.channel === "other" };
    rows.set(id, cur);
    return cur;
  };
  for (const r of yRows) {
    const cur = row(r);
    cur.y += r.v;
    cur.conv += r.c;
  }
  for (const r of bRows) row(r).avg += r.v / 7;
  for (const r of kRows) addKinds(row(r).kinds, r.kinds);
  const byGain = (a: CompareRow, b: CompareRow) => b.y - b.avg - (a.y - a.avg) || a.label.localeCompare(b.label);
  const sum = (label: string, rs: CompareRow[]): CompareRow => {
    const kinds = new Map<string, number>();
    for (const r of rs) for (const [k, n] of r.kinds) kinds.set(k, (kinds.get(k) ?? 0) + n);
    return { label, y: rs.reduce((n, r) => n + r.y, 0), avg: rs.reduce((n, r) => n + r.avg, 0), conv: rs.reduce((n, r) => n + r.conv, 0), kinds };
  };
  const all = [...rows.values()];
  const others = all.filter((r) => r.other).sort(byGain);
  const restOthers = others.slice(OTHER_HOSTS);
  const sorted: CompareRow[] = [...all.filter((r) => !r.other), ...others.slice(0, OTHER_HOSTS)];
  if (restOthers.length) sorted.push(sum(`ほかのサイト（そのほか${restOthers.length}件）`, restOthers));
  sorted.sort(byGain);
  const round = (n: number) => Math.round(n * 10) / 10;
  const fmt = (r: CompareRow) => {
    const d = round(r.y - r.avg);
    const spiked = r.y > 0 && r.y >= r.avg * SPIKE_RATIO && r.conv < r.y * LOW_CONV && r.kinds.size > 0;
    // 端末の記録のある人数を、訪問者と並べて書く。記録が訪問の KIND_MIN_RATE 未満なら、偏りの判断に使わないと添える（PR #569 のレビューの指摘）
    const known = [...r.kinds.values()].reduce((a, b) => a + b, 0);
    const few = known < r.y * KIND_MIN_RATE ? "。記録が少なく、端末の偏りは判断に使えない" : "";
    const kinds = spiked ? `［利用・登録${r.conv}人・端末（記録のある${known}人／${r.y}人${few}）: ${topKinds(r.kinds).map(([k, n]) => `${k} ${n}`).join("・")}］` : "";
    return `${r.label} 昨日${r.y}人・平均${round(r.avg)}人（${d >= 0 ? "+" : ""}${d}）${kinds}`;
  };
  const parts = sorted.slice(0, COMPARE_ROWS).map(fmt);
  const rest = sorted.slice(COMPARE_ROWS);
  if (rest.length) parts.push(fmt(sum(`そのほか${rest.length}件`, rest)));
  return parts.join(" / ");
}

// 期間の中で、訪問（本物の数字）があるのに流入元の記録がない案件・日の数
function missingChannelDays(from: string, to: string): number {
  return (db().prepare(
    `SELECT COUNT(*) AS n FROM (SELECT m.project_id, m.day FROM metrics m JOIN projects p ON p.id = m.project_id
       WHERE p.demo = 0 AND m.source != 'simulated' AND m.day >= ? AND m.day <= ? GROUP BY m.project_id, m.day HAVING SUM(m.visits) > 0) v
     WHERE NOT EXISTS (SELECT 1 FROM lp_channel_days d WHERE d.project_id = v.project_id AND d.day = v.day)`,
  ).get(from, to) as { n: number }).n;
}

// 前の7日の訪問（本物の数字）。counted は、その7日に数字の行が1件でもあるか（取り込まれているか）
function baseVisits(now: number): { counted: boolean; visits: number } {
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const r = db().prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(m.visits), 0) AS v FROM metrics m JOIN projects p ON p.id = m.project_id WHERE p.demo = 0 AND m.source != 'simulated' AND m.day >= ? AND m.day <= ?",
  ).get(day(8), day(2)) as { n: number; v: number };
  return { counted: r.n > 0, visits: r.v };
}

export function channelDaysText(now = Date.now()): string {
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const y = (db().prepare("SELECT COALESCE(SUM(m.visits), 0) AS v FROM metrics m JOIN projects p ON p.id = m.project_id WHERE p.demo = 0 AND m.source != 'simulated' AND m.day = ?").get(day(1)) as { v: number }).v;
  const base = baseVisits(now);
  const avg = base.visits / 7;
  // 前の7日が取り込まれていないときは比べない。取り込まれていて平均0なら、昨日に1件でもあれば増えたとする
  const spike = !base.counted || y <= 0
    ? ""
    : avg === 0
      ? `\n→ 昨日の訪問は、その前の7日の平均0件から${y}件に増えた（どの流入元で人数が増えたかを振り返りに書く）`
      : y > avg * SPIKE_RATIO
        ? `\n→ 昨日の訪問${y}件は、その前の7日の平均${Math.round(avg * 10) / 10}件の${SPIKE_RATIO}倍を超えた（どの流入元で人数が増えたかを振り返りに書く）`
        : "";
  const compare = channelCompareLine(now);
  return `昨日と一昨日の流入元（全案件の合計。1日ごとに、その日に最初に来た元で1人と数える。利用・登録は、その日に来て同じ日に利用・登録した人。上の訪問の件数はページを開いた回数で、ここの人数（同じ人を1人と数える）とは別の数字）:
- 昨日（${day(1)}）: ${channelDayLine(day(1))}
- 一昨日（${day(2)}）: ${channelDayLine(day(2))}
- 昨日と、その前の7日（${day(8)}〜${day(2)}）の流入元ごとの1日平均との差（増えた順）: ${compare ?? "比べられる流入元の記録がない（どの流入元で増えたかは特定できない）"}${spike}`;
}
