import fs from "node:fs";
import { GuardError, aiPaused, callClaude, callJson, isObj, type ClaudeContent } from "./ai";
import { db } from "./db";
import { FUN_PLACES, FUN_SCALE_VERSION, FUN_TRAITS, POLISH_LEVELS, dealFunPlaces, funScaleText, parseFunPlace, parsePolish, parseTraits, type FunPlace, type FunTrait, type PolishLevel } from "./funTraits";
import { logEvent } from "./loop";
import { hasKey } from "./models";
import { screenshotPath } from "./toolTest";
import { external } from "./untrusted";
import { RETAG_SQL, VIRAL_ANALYZE_MODEL, type ViralAnalysis, type ViralReaction } from "./viralPosts";

// 伸びるものの傾向の、週ごとのまとめ（第2段。12/7 に運営者が決めた）
// 1件ずつの記録（funTraits.ts の物差し・反応のまとめ）を、話題の投稿と自分たちの「広がる」の案件の両方で数え、
// 何が伸びているか・自分たちに何が欠けているかを、仕組みが自分で見つけられるようにする（人の印象で決まりを足さない）
// - 割合はコードで数える。AI は数字を読んで傾向を文にするだけ（根拠のない一般論を書かせない）
// - 自分たちの案件には、話題の投稿と同じ物差しで、説明と最初の画面から AI が印をつける（tagOwnProjects）

type Tags = { fun: FunPlace | null; polish: PolishLevel | null; traits: FunTrait[] };
// 動いている間は重ねない印（サーバーの中だけ）
const g = globalThis as unknown as { __aiLabTrend?: boolean; __aiLabOwnTag?: boolean };
type OwnRow = { id: number; title: string; genre: string | null; solution: string; fun_tags: string | null };

// ---- 自分たちの「広がる」の案件に印をつける ----

// まだ印のない、公開した「広がる」の案件（新しい順）
// 答えを受け取れなかった（通信など）ときは、間を空けて OWN_TAG_TRIES 回までやり直す（ずっと失敗扱いにしない。PR #349 の ai-review の指摘）
export const OWN_TAG_TRIES = 3;
const RETRY_SQL = "json_extract(fun_tags, '$.retryAt') IS NOT NULL";
// 自分たちの印の物差しの版（版のない印は、最初から版2の物差しで付けたものなので版2とみなす）。版が上がったら付け直す（PR #350 の ai-review の指摘）
const OWN_OLD_SCALE_SQL = `(json_extract(fun_tags, '$.failed') IS NULL AND NOT (${RETRY_SQL}) AND COALESCE(json_extract(fun_tags, '$.scaleV'), 2) < ${FUN_SCALE_VERSION})`;
export function untaggedOwn(limit: number): OwnRow[] {
  return db().prepare(
    `SELECT id, title, genre, solution, fun_tags FROM projects WHERE aim = 'spread' AND demo = 0 AND published_at IS NOT NULL
       AND (fun_tags IS NULL OR (${RETRY_SQL} AND json_extract(fun_tags, '$.retryAt') <= datetime('now')) OR ${OWN_OLD_SCALE_SQL})
     ORDER BY published_at DESC, id DESC LIMIT ?`,
  ).all(limit) as OwnRow[];
}
// まだ印がない・やり直しを待っている案件の数（そろうまで、週のまとめを待つ）
const pendingOwn = () => (db().prepare(`SELECT COUNT(*) AS n FROM projects WHERE aim = 'spread' AND demo = 0 AND published_at IS NOT NULL AND (fun_tags IS NULL OR ${RETRY_SQL} OR ${OWN_OLD_SCALE_SQL})`).get() as { n: number }).n;
// 自分たちの有効な印の数（失敗・やり直し待ちを除く）
const validOwn = () => (db().prepare(`SELECT COUNT(*) AS n FROM projects WHERE aim = 'spread' AND demo = 0 AND published_at IS NOT NULL AND fun_tags IS NOT NULL AND json_extract(fun_tags, '$.failed') IS NULL AND NOT (${RETRY_SQL}) AND NOT ${OWN_OLD_SCALE_SQL}`).get() as { n: number }).n;

// 案件の、いちばん新しい版の自動テストで撮った最初の画面（なければ null）
function firstShotFile(projectId: number): string | null {
  // いちばん新しい版の画面だけを使う（新しい版に画面がなければ、見た目は分からないとする。古い版の画面で判断しない。PR #349 の ai-review の指摘）
  const r = db().prepare("SELECT test FROM lp_versions WHERE project_id = ? ORDER BY version DESC LIMIT 1").get(projectId) as { test: string | null } | undefined;
  try {
    const t = r?.test ? (JSON.parse(r.test) as { firstShot?: unknown }) : null;
    return typeof t?.firstShot === "string" ? screenshotPath(t.firstShot) : null;
  } catch {
    return null;
  }
}

// 1件に印をつける（説明は話題の投稿と詳しさをそろえるため200文字まで。見た目は画面があるときだけ）
export async function tagOwnProject(p: OwnRow, call: typeof callClaude = callClaude): Promise<Tags> {
  const shot = firstShotFile(p.id);
  const content: ClaudeContent = [{ type: "text", text: `作品: ${p.title}（${p.genre ?? "ジャンルなし"}）\n説明: ${p.solution.replace(/\s+/g, " ").slice(0, 200)}` }];
  if (shot) {
    content.push({ type: "text", text: "作品を開いた最初の画面（スマホの幅）:" }, { type: "image", source: { type: "base64", media_type: shot.endsWith(".jpg") ? "image/jpeg" : "image/png", data: fs.readFileSync(shot).toString("base64") } });
  }
  const out = await call({
    purpose: "自分たちの案件の置き場と型",
    projectId: p.id,
    modelId: VIRAL_ANALYZE_MODEL,
    system: `小さなWebの遊び・ツールの作品を、次の物差しで記録します（Xで伸びた作品と同じ物差しで比べるため）。作品の出来や人気は判定しない。
${funScaleText()}
出力はJSONのみ: {"fun":"look","polish":"mid","traits":["one_verb"]}`,
    content,
    maxTokens: 1000,
  });
  const s = out.replace(/```(?:json)?/g, "");
  let v: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)) as unknown;
    if (isObj(parsed)) v = parsed;
  } catch {
    v = {};
  }
  const tags: Tags = { fun: parseFunPlace(v.fun), polish: shot ? parsePolish(v.polish) : null, traits: parseTraits(v.traits) };
  // 答えを読み取れなかった・置き場が決めた値でなかったときは、失敗の印を付ける（「どの型もない案件」として数えない。PR #349 の ai-review の指摘）
  // 型が配列で返っていないときも失敗（「どの型もない」とはっきり答えたのと区別する。PR #349 の ai-review の指摘）
  // 空でない配列から決めた型が1つも取れなかったとき（知らない名前だけ）も失敗（はっきり空の配列を返したときだけ「型なし」。PR #349 の ai-review の指摘）
  const failed = !tags.fun || !Array.isArray(v.traits) || (v.traits.length > 0 && tags.traits.length === 0);
  db().prepare(`UPDATE projects SET fun_tags = ? WHERE id = ? AND (fun_tags IS NULL OR ${RETRY_SQL} OR ${OWN_OLD_SCALE_SQL})`).run(JSON.stringify({ ...tags, ...(failed ? { failed: true } : {}), scaleV: FUN_SCALE_VERSION, at: new Date().toISOString() }), p.id);
  return tags;
}

// 見回りから呼ぶ（1回に1件）
export async function backfillOwnTags(call: typeof callClaude = callClaude): Promise<number> {
  // 前の見回りの印つけが終わっていなければ重ねない（同じ案件で AI を二重に呼ばないように。PR #349 の ai-review の指摘）
  if (aiPaused() || !hasKey("anthropic") || g.__aiLabOwnTag) return 0;
  const [p] = untaggedOwn(1);
  if (!p) return 0;
  g.__aiLabOwnTag = true;
  try {
    await tagOwnProject(p, call);
    return 1;
  } catch (e) {
    if (e instanceof GuardError) return 0;
    // 答えを受け取れなかった: 1時間あけて、OWN_TAG_TRIES 回までやり直す。それでもだめなら失敗の印（数えない）
    let tries = 1;
    try {
      tries = Number((p.fun_tags ? (JSON.parse(p.fun_tags) as { tries?: unknown }) : {}).tries ?? 0) + 1;
    } catch {
      tries = 1;
    }
    const mark = tries >= OWN_TAG_TRIES
      ? JSON.stringify({ fun: null, polish: null, traits: [], failed: true, tries, at: new Date().toISOString() })
      : JSON.stringify({ tries, retryAt: new Date(Date.now() + 3_600_000).toISOString().slice(0, 19).replace("T", " ") });
    db().prepare(`UPDATE projects SET fun_tags = ? WHERE id = ? AND (fun_tags IS NULL OR ${RETRY_SQL} OR ${OWN_OLD_SCALE_SQL})`).run(mark, p.id);
    logEvent(p.id, "system", "trend-error", `案件の置き場と型を付けられませんでした（${tries}回目）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return 0;
  } finally {
    g.__aiLabOwnTag = false;
  }
}

// ---- 数える ----

// 置き場が分かった（決めた値の）話題の投稿だけを数える（不明の投稿は、割合の分母にも、まとめ始める件数にも入れない。PR #349 の ai-review の指摘）
// 今の物差しの版で付けた投稿だけを数える（古い版の投稿は、足した型を持たないので、比べると0件に見える）
// 付け直しで型が分からなかった投稿（traitsUnknown）も数えない
const FUN_KNOWN_SQL = `json_extract(analysis, '$.fun') IN (${Object.keys(FUN_PLACES).map((k) => `'${k}'`).join(", ")}) AND COALESCE(json_extract(analysis, '$.scaleV'), 1) >= ${FUN_SCALE_VERSION} AND json_extract(analysis, '$.traitsUnknown') IS NULL`;
// 今の物差しで付け直しを待っている話題の投稿の数（viralPosts.ts の backfillViralTags が付け直す）
// 付け直す投稿の選び方（viralPosts.ts の backfillViralTags）と同じ条件を使う（片方だけ変えて、ずれないように。PR #350 の ai-review の指摘）
const pendingViralRetag = () => (db().prepare(`SELECT COUNT(*) AS n FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND ${RETAG_SQL}`).get() as { n: number }).n;

// 伸びた投稿の線（いいね）。上位はこれ以上（12/7 の比べ方と同じ）
export const TREND_TOP_LIKES = 10_000;

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);
type Group = { n: number; fun: Record<string, number>; polish: Record<string, number>; polishKnown: number; traits: Record<string, number> };
function group(rows: Tags[]): Group {
  const g: Group = { n: rows.length, fun: {}, polish: {}, polishKnown: 0, traits: {} };
  for (const r of rows) {
    const f = r.fun ?? "unknown";
    g.fun[f] = (g.fun[f] ?? 0) + 1;
    if (r.polish) {
      g.polish[r.polish] = (g.polish[r.polish] ?? 0) + 1;
      g.polishKnown++;
    }
    for (const t of r.traits) g.traits[t] = (g.traits[t] ?? 0) + 1;
  }
  return g;
}

export type TrendStats = {
  at: string;
  scaleV?: number; // 数えたときの物差しの版（古い版のまとめは使わず、作り直す）
  viral: { all: Group; top: Group; topLikes: number; byFun: Record<string, { n: number; top: number; polish: Record<string, number>; polishKnown: number; bookmarkRatio: number; bookmarkN: number }> };
  reactions: { posts: number; moments: { what: string; count: number; likes: number | null }[]; shareForms: string[] };
  own: { all: Group; outcomes: Record<string, { n: number; measured: number; visits: number; plays: number; shares: number }> };
};

// 話題の投稿（置き場の記録があるもの）と、自分たちの「広がる」の案件（印のあるもの）を数える
export function trendStats(): TrendStats {
  const vrows = (db().prepare(`SELECT likes, bookmarks, analysis FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND ${FUN_KNOWN_SQL}`).all() as { likes: number | null; bookmarks: number | null; analysis: string }[])
    .map((r) => ({ likes: r.likes ?? 0, rawLikes: r.likes, bookmarks: r.bookmarks, a: JSON.parse(r.analysis) as ViralAnalysis }));
  const tagsOf = (a: ViralAnalysis): Tags => ({ fun: a.fun ?? null, polish: a.polish ?? null, traits: a.traits ?? [] });
  const byFun: TrendStats["viral"]["byFun"] = {};
  for (const r of vrows) {
    const f = r.a.fun ?? "unknown";
    const b = (byFun[f] ??= { n: 0, top: 0, polish: {}, polishKnown: 0, bookmarkRatio: 0, bookmarkN: 0 });
    b.n++;
    if (r.likes >= TREND_TOP_LIKES) b.top++;
    if (r.a.polish) {
      b.polish[r.a.polish] = (b.polish[r.a.polish] ?? 0) + 1;
      b.polishKnown++;
    }
    // ブックマーク数が分かり、いいねが1以上の投稿だけで平均を出す（分からない投稿を0として数えない。PR #349 の ai-review の指摘）
    if (typeof r.bookmarks === "number" && typeof r.rawLikes === "number" && r.rawLikes > 0) {
      b.bookmarkRatio += r.bookmarks / r.rawLikes;
      b.bookmarkN++;
    }
  }
  // 丸めずに持つ（小さな差を消さない。表に出すときに％で書く。PR #349 の ai-review の指摘）
  for (const b of Object.values(byFun)) b.bookmarkRatio = b.bookmarkN ? b.bookmarkRatio / b.bookmarkN : 0;

  // 反応で語られた瞬間（件数の多い順に30まで。どの投稿のものかの、いいねも添える）とシェアの形
  const moments: TrendStats["reactions"]["moments"] = [];
  const shareForms: string[] = [];
  let rposts = 0;
  for (const r of vrows) {
    const rx = r.a.reaction as ViralReaction | undefined;
    if (!rx || "none" in rx) continue;
    rposts++;
    for (const m of rx.moments) moments.push({ what: m.what, count: m.count, likes: r.rawLikes });
    if (rx.share_form) shareForms.push(rx.share_form);
  }
  moments.sort((a, b) => b.count - a.count);

  const own = (db().prepare("SELECT id, fun_tags FROM projects WHERE aim = 'spread' AND demo = 0 AND published_at IS NOT NULL AND fun_tags IS NOT NULL").all() as { id: number; fun_tags: string }[])
    .map((r) => ({ id: r.id, t: JSON.parse(r.fun_tags) as Tags & { failed?: boolean; retryAt?: string; scaleV?: number } }))
    .filter((r) => !r.t.failed && !r.t.retryAt && (r.t.scaleV ?? 2) >= FUN_SCALE_VERSION);
  const outcomes: TrendStats["own"]["outcomes"] = {};
  for (const r of own) {
    const m = db().prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(signups), 0) AS u, COALESCE(SUM(shares), 0) AS s FROM metrics WHERE project_id = ? AND source = 'real'").get(r.id) as { rows: number; v: number; u: number; s: number };
    const o = (outcomes[r.t.fun ?? "unknown"] ??= { n: 0, measured: 0, visits: 0, plays: 0, shares: 0 });
    o.n++;
    // 数字がまだ入っていない案件（公開したばかりなど）は、成績を0として数えない（PR #349 の ai-review の指摘）
    if (!m.rows) continue;
    o.measured++;
    o.visits += m.v;
    o.plays += m.u;
    o.shares += m.s;
  }
  return {
    at: new Date().toISOString(),
    scaleV: FUN_SCALE_VERSION,
    viral: { all: group(vrows.map((r) => tagsOf(r.a))), top: group(vrows.filter((r) => r.likes >= TREND_TOP_LIKES).map((r) => tagsOf(r.a))), topLikes: TREND_TOP_LIKES, byFun },
    reactions: { posts: rposts, moments: moments.slice(0, 30), shareForms: shareForms.slice(0, 12) },
    own: { all: group(own.map((r) => r.t)), outcomes },
  };
}

// AI に渡す、数字の表（割合は%）
// compact: アイデア出し・採点・設計書に渡す短い版（置き場ごとの細かい表と自分たちの成績を省き、反応の瞬間は上位8・シェアの形は4まで）
export function statsText(st: TrendStats, opts: { compact?: boolean } = {}): string {
  const label = (k: string) => (Object.hasOwn(FUN_PLACES, k) ? FUN_PLACES[k as FunPlace].split("（")[0] : Object.hasOwn(FUN_TRAITS, k) ? FUN_TRAITS[k as FunTrait].split("（")[0] : Object.hasOwn(POLISH_LEVELS, k) ? POLISH_LEVELS[k as PolishLevel].split("（")[0] : "不明");
  // 件数は「該当件数/対象件数（割合）」で渡す。対象が0件なら「対象なし」（0% と読ませない。PR #349 の ai-review の指摘）
  const frac = (n: number, d: number) => (d ? `${n}/${d}件（${pct(n, d)}%）` : "対象なし");
  const dist = (rec: Record<string, number>, d: number) => (d ? Object.entries(rec).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${label(k)} ${frac(n, d)}`).join("・") || "なし" : "対象なし");
  const top = `いいね${st.viral.topLikes.toLocaleString("en-US")}以上`;
  const traitKeys = Object.keys(FUN_TRAITS);
  // 画面で分かりやすい型（演出・手ざわり）は、付け方が違うので数字を出さない（注意書きだけに頼らず、AI が使えないようにする。PR #350 の ai-review の指摘）
  const traitRows = traitKeys.map((k) => SCREEN_TRAITS.has(k)
    ? `- ${label(k)}: 比べない（伸びた投稿は画面を見て付けていないため）`
    : `- ${label(k)}: 伸びた投稿 ${frac(st.viral.all.traits[k] ?? 0, st.viral.all.n)} / うち、${top} ${frac(st.viral.top.traits[k] ?? 0, st.viral.top.n)} / 自分たち ${frac(st.own.all.traits[k] ?? 0, st.own.all.n)}`).join("\n");
  const funRows = Object.entries(st.viral.byFun).sort((a, b) => b[1].n - a[1].n).map(([k, b]) => `- ${label(k)}: ${b.n}件（${top} ${b.top}件）・ブックマーク÷いいね 平均${b.bookmarkN ? `${(b.bookmarkRatio * 100).toFixed(1)}%（分かった${b.bookmarkN}件）` : "対象なし"}・見た目: ${dist(b.polish, b.polishKnown)}`).join("\n");
  const ownRows = Object.entries(st.own.outcomes).map(([k, o]) => `- ${label(k)}: ${o.n}件（数字が入っている${o.measured}件）・${o.measured ? `訪問 計${o.visits}人・遊んだ人 計${o.plays}人・シェア 計${o.shares}件` : "まだ数字なし"}`).join("\n") || "- まだない";
  return `伸びた投稿（話題の投稿として取り込んだもの）: ${st.viral.all.n}件（うち、いいね${st.viral.topLikes.toLocaleString("en-US")}以上 ${st.viral.top.n}件）
自分たちの「広がる」の案件: ${st.own.all.n}件
付け方の違い: 伸びた投稿の型は、投稿の文とまとめから付けたものが多い（画面は見ていない）。自分たちの印は、作品の説明と最初の画面から付けた。演出・手ざわりは付け方の違いで差が出るので、下の表では比べない。見た目の作り込みも、伸びた投稿の側は画面を見て分かったものだけを数える

面白さの置き場:
- 伸びた投稿: ${dist(st.viral.all.fun, st.viral.all.n)}
- ${top}: ${dist(st.viral.top.fun, st.viral.top.n)}
- 自分たち: ${dist(st.own.all.fun, st.own.all.n)}

${opts.compact ? "" : `置き場ごとの伸びた投稿:
${funRows}

`}見た目の作り込み（画面を見て分かったものだけ）:
- 伸びた投稿: ${dist(st.viral.all.polish, st.viral.all.polishKnown)}
- ${top}: ${dist(st.viral.top.polish, st.viral.top.polishKnown)}
- 自分たち: ${dist(st.own.all.polish, st.own.all.polishKnown)}

型（当てはまる割合）:
${traitRows}

${opts.compact ? "" : `自分たちの置き場ごとの成績:
${ownRows}

`}反応で語られた瞬間（反応を読んだ伸びた投稿 ${st.reactions.posts}件から、件数の多い順。括弧は件数・その投稿のいいね）:
${st.reactions.moments.slice(0, opts.compact ? 8 : 30).map((m) => `- ${m.what}（${m.count}件・${typeof m.likes === "number" ? `いいね${m.likes.toLocaleString("en-US")}` : "いいね数不明"}）`).join("\n") || "- まだない"}

シェアの形（反応のまとめから）:
${st.reactions.shareForms.slice(0, opts.compact ? 4 : 12).map((f) => `- ${f}`).join("\n") || "- まだない"}`;
}

// 画面で分かりやすく、文からは付きにくい型（伸びた投稿は文から、自分たちは画面からも付けるので、差が付け方の違いで出やすい。PR #350 の ai-review の指摘）
export const SCREEN_TRAITS = new Set<string>(["staging", "touch"]);
// 比べないとした型に触れている文か（型の呼び名と、よく使う言い換え）
// 物差しの説明（funTraits.ts の staging・touch）にある具体例（暗転・効果音・光の演出など）も拾う（PR #350 の ai-review の指摘）。ほかの言い換えは拾いきれないので、
// 根本では、型ごとに根拠にした集計項目を記号で返させて判定する（次の作業）
export const mentionsScreenTrait = (s: string) => /演出|カットイン|暗転|効果音|エフェクト|フラッシュ|手ざわり|手触り|触り心地|感触|触る気持ちよさ/.test(s);

// ---- 傾向を文にする ----

export type TrendSummary = {
  patterns: { what: string; evidence: string; ours: string; suggestion: string }[];
  summary: string;
};

// 有効な型（型・根拠・自分たちとの差・試せることがそろい、根拠に数字があるもの）だけを残す
export function parseTrendSummary(v: Record<string, unknown>): TrendSummary {
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
  const patterns = (Array.isArray(v.patterns) ? v.patterns : []).filter(isObj)
    .map((p) => ({ what: str(p.what, 120), evidence: str(p.evidence, 240), ours: str(p.ours, 200), suggestion: str(p.suggestion, 200) }))
    .filter((p) => p.what && /\d/.test(p.evidence) && p.ours && p.suggestion).slice(0, 8);
  return { patterns, summary: str(v.summary, 400) };
}
// 保存してよいまとめか（有効な型が TREND_MIN_PATTERNS 個以上。満たさなければ保存せず、1日あけてやり直す。PR #349 の ai-review の指摘）
export const TREND_MIN_PATTERNS = 3;
export const trendSummaryOk = (s: TrendSummary) => s.patterns.length >= TREND_MIN_PATTERNS;

// 数えて、AI に傾向を書かせ、残す（週に1回。見回りの maybeWeeklyTrend から）
export async function writeTrend(call: typeof callJson = callJson): Promise<{ id: number; summary: TrendSummary }> {
  const st = trendStats();
  const out = await call<Record<string, unknown>>({
    purpose: "伸びるものの傾向のまとめ",
    modelId: VIRAL_ANALYZE_MODEL,
    system: `あなたは、Xで伸びた個人制作の作品（遊び・ネタ・ツール）と、自分たちが作った「広がる」の作品を比べる分析担当です。渡す数字（コードで数えたもの）と、反応の要約だけを根拠に、伸びる作品に共通する型と、自分たちに欠けているものをまとめます。
決まり:
- 1つの型ごとに、根拠の数字（何件中何件・何%）を必ず書く。数字にない一般論・推測は書かない
- 件数が少ない数字（10件未満）は、少ないと書き添える
- 伸びた投稿は、伸びたものだけを集めている（伸びなかった作品は入っていない）ので、「これがあれば伸びる」とは言い切らない
- 表で「比べない」とした型（演出・手ざわり）は、伸びた投稿と自分たちの差を根拠にしない。それらを減らす・増やす提案も書かない
- 自分たちとの差（ours）と、次の作品で試せること（suggestion）を、短く具体的に書く
- 3〜8個。差が大きく、件数の多いものから。どの型も、what・evidence・ours・suggestion をすべて書く
- what（型）と suggestion（次に試せること）には、集計の件数・割合（〇件・〇%・〇割・半数 など）を書かない。数字は evidence と ours だけに書く（what と suggestion は、アイデア出しなどにそのまま渡すため）
形式: {"patterns":[{"what":"型（例: 結果を数字入りの定型文と画像で見せ合う）","evidence":"根拠の数字","ours":"自分たちとの差（数字）","suggestion":"次の作品で試せること"}],"summary":"全体を2文で"}`,
    user: external(statsText(st)),
    validate: (v): v is Record<string, unknown> => isObj(v) && Array.isArray(v.patterns),
  });
  const summary = parseTrendSummary(out);
  if (!trendSummaryOk(summary)) throw new Error(`まとめの有効な型が${summary.patterns.length}個で、${TREND_MIN_PATTERNS}個に足りませんでした`);
  const id = Number(db().prepare("INSERT INTO viral_trends (stats, summary) VALUES (?, ?)").run(JSON.stringify(st), JSON.stringify(summary)).lastInsertRowid);
  logEvent(null, "system", "viral-trend", `伸びるものの傾向をまとめました（伸びた投稿${st.viral.all.n}件・自分たち${st.own.all.n}件・型${summary.patterns.length}個）`);
  return { id, summary };
}

export const TREND_EVERY_DAYS = 7;
// 数える材料の下限（置き場の記録がある話題の投稿・有効な印のある自分たちの「広がる」の案件）
export const TREND_MIN_VIRAL = 30;
export const TREND_MIN_OWN = 5;

export function latestTrend(): { id: number; at: string; stats: TrendStats; summary: TrendSummary } | null {
  const r = db().prepare("SELECT id, at, stats, summary FROM viral_trends ORDER BY id DESC LIMIT 1").get() as { id: number; at: string; stats: string; summary: string } | undefined;
  return r ? { id: r.id, at: r.at, stats: JSON.parse(r.stats) as TrendStats, summary: JSON.parse(r.summary) as TrendSummary } : null;
}

// 見回りから呼ぶ。前のまとめから TREND_EVERY_DAYS 日たっていて、材料がそろっていれば、まとめる
// 自分たちの案件に印がまだ残っていれば、先に印をつけ終えてからまとめる（比べる相手が欠けないように）
export async function maybeWeeklyTrend(now = Date.now(), call: typeof callJson = callJson): Promise<boolean> {
  if (aiPaused() || !hasKey("anthropic") || g.__aiLabTrend) return false;
  const last = latestTrend();
  // 前のまとめから日が浅ければまとめない。ただし、古い版の物差しで作ったまとめなら、日を待たずに作り直す
  if (last && last.stats.scaleV === FUN_SCALE_VERSION && now - Date.parse(`${last.at.replace(" ", "T")}Z`) < TREND_EVERY_DAYS * 86_400_000) return false;
  // 話題の投稿の付け直しが終わるまで待つ（古い版の投稿を数えずにまとめると、件数が少なくなる）
  if (pendingViralRetag() > 0) return false;
  // 自分たちの印がそろうまで待ち、有効な印が TREND_MIN_OWN 件に満たなければ、比べる相手がいないのでまとめない（PR #349 の ai-review の指摘）
  if (pendingOwn() > 0 || validOwn() < TREND_MIN_OWN) return false;
  // まとめに失敗したら、1日あけてからやり直す（5分ごとの見回りで AI を呼び続けないように）
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'trend-error' AND project_id IS NULL AND at >= datetime(?, '-1 day')").get(new Date(now).toISOString().slice(0, 19).replace("T", " "))) return false;
  const n = (db().prepare(`SELECT COUNT(*) AS n FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND ${FUN_KNOWN_SQL}`).get() as { n: number }).n;
  if (n < TREND_MIN_VIRAL) return false;
  g.__aiLabTrend = true;
  try {
    await writeTrend(call);
    return true;
  } catch (e) {
    if (!(e instanceof GuardError)) logEvent(null, "system", "trend-error", `伸びるものの傾向をまとめられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return false;
  } finally {
    g.__aiLabTrend = false;
  }
}

// ---- 使う（第3段の前半。12/7 に運営者が決めた） ----
// 週のまとめを、アイデア出し・採点・設計書の AI に渡す。数字はコードで数えた表を根拠にさせ、AI が書いた型は「仮説」として渡す
// （AI が書いた根拠の数字は、集計と照らし合わせていないので渡さない。PR #349 の「直さないと決めたこと」）
// まとめが古い（TREND_USE_DAYS 日より前）・ないときは渡さない
export const TREND_USE_DAYS = 14;
export type TrendUse = "idea" | "score" | "design";
const TREND_USE_HEAD: Record<TrendUse, string> = {
  idea: "合う案にだけ活かす。全部の案を同じ形にしない。題材や作品をまねない",
  score: "合う案は加点してよいが、合わないことだけで減点しない。新しい形を探す案には当てはめない",
  design: "この作品に合うものだけを、遊び方・演出・結果の見せ方・シェアの形に活かす。合わないものは使わない",
};
// 集計の数字を書いた文か（件数・割合・〇割・半数・大半 など）。「結果を3種類にする」「10秒で終わる」のような、提案そのものの数字は含まない
export const hasStatClaim = (s: string) => /\d[\d,.]*\s*(%|％|件|割|パーセント)|半数|大半|過半|ほとんどの(投稿|作品)|[〇一二三四五六七八九十]割/.test(s);
// いま使ってよいまとめ（なければ null）
// 古い版の物差しで作ったまとめは使わない（12/7 の最初のまとめは、伸びた投稿に「演出」が付いていない版で作られ、「演出を減らす」と出た）
function usableTrend(now: number) {
  const t = latestTrend();
  return !t || t.stats.scaleV !== FUN_SCALE_VERSION || now - Date.parse(`${t.at.replace(" ", "T")}Z`) > TREND_USE_DAYS * 86_400_000 ? null : t;
}

// 「広がる」の案に割り当てる置き場の割合（12/12 に運営者が決めた）
// 前は、よく伸びた投稿の置き場の割合に合わせていた。その割り当てで「役に立つ」を受けた案が、1回見て終わる道具になり、点も低かった（12/12 の手のアイデア出し）。
// 「役に立つ」は別のねらい（useful）があるので、「広がる」には割り当てない。残りの3つは均等に回す（社ごとに違う置き場にして、案が同じ方向に寄らないようにする仕組みは残す）
export const SPREAD_PLACE_SHARES = { look: 1 / 3, content: 1 / 3, words: 1 / 3, useful: 0 } as const satisfies Record<FunPlace, number>;

// 「広がる」の案 n 件に割り当てる面白さの置き場（funTraits.ts）
// 直近7日に割り当てた案（見るだけの案は除く）と合わせて、3つの置き場が均等になるように、足りないものから決める
export function funPlacePlan(n: number, now = Date.now()): FunPlace[] {
  if (n <= 0) return [];
  const shares = { ...SPREAD_PLACE_SHARES };
  const rows = db().prepare("SELECT json_extract(payload, '$.fun_place') AS k, COUNT(*) AS n FROM idea_candidates WHERE practice = 0 AND at >= datetime(?, '-7 days') GROUP BY k").all(new Date(now).toISOString()) as { k: unknown; n: number }[];
  const done: Partial<Record<FunPlace, number>> = {};
  for (const r of rows) { const k = parseFunPlace(r.k); if (k) done[k] = r.n; }
  return dealFunPlaces(n, shares, done);
}

export function trendUseText(use: TrendUse, now = Date.now()): string {
  const t = usableTrend(now);
  if (!t) return "";
  // AI が書いた「自分たちとの差」（ours）は、照らし合わせていない数字が入るので渡さない。差は、コードで数えた表の「伸びた投稿」と「自分たち」の並びから読ませる（PR #350 の ai-review の指摘）
  // 型・次に試せることに集計の数字（〇件・〇%・〇割・半数 など）が入っているものも渡さない（PR #350 の ai-review の指摘）
  // 比べないとした型（演出・手ざわり）が出てくる型も渡さない（指示を破って「演出を減らす」と書いても、渡す前に止める。
  // 渡さない根拠の欄（evidence・ours）にだけ出てくる型も、その差を根拠にした提案なので外す。PR #350 の ai-review の指摘）
  const pats = t.summary.patterns.filter((p) => !hasStatClaim(p.what) && !hasStatClaim(p.suggestion) && ![p.what, p.suggestion, p.evidence, p.ours].some(mentionsScreenTrait))
    .map((p, i) => `${i + 1}. ${p.what}（次に試せること: ${p.suggestion}）`).join("\n");
  return `\n\n伸びるものの傾向（週ごとのまとめ。参考。${TREND_USE_HEAD[use]}）。根拠はコードで数えた下の表（自分たちとの差も、表の「伸びた投稿」と「自分たち」の並びで見る）で、型は AI がそこから読んだ仮説:\n${external(`${statsText(t.stats, { compact: true })}\n\n型（仮説）:\n${pats}`)}`;
}
