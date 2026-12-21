import { callJson, isObj } from "./ai";
import { PROJECT_TYPE_LABEL, projectType, type ProjectType } from "./aims";
import { db, getSettings } from "./db";
import { hasKey } from "./models";
import { X_POST_COST_USD } from "./xPost";

// 「効いた手」の集計: これまでのAIの投稿（宣伝・普通の投稿）を、場所・宣伝か普通か・時間帯・切り口の型ごとにまとめる
// 毎日の計画で、7日より前の結果も踏まえられるように渡す。件数が増えるほど確かになる

export const ANGLE_TYPES = {
  empathy: "困りごとへの共感",
  result: "結果・完成見本を見せる",
  howto: "使い方の具体例",
  question: "問いかけ",
  story: "作った理由・裏側",
  log: "実験の記録",
  tip: "役立つ小ネタ",
  freebie: "すぐ使える文例・チェックリスト",
  other: "その他",
} as const;
export type AngleType = keyof typeof ANGLE_TYPES;
export const isAngleType = (v: unknown): v is AngleType => typeof v === "string" && v in ANGLE_TYPES;

const BANDS: [string, number, number][] = [["朝（8〜11時）", 8, 11], ["昼（11〜15時）", 11, 15], ["夕方（15〜18時）", 15, 18], ["夜（18〜22時）", 18, 22]];
const PLATFORM_LABEL: Record<string, string> = { x: "X", threads: "Threads", bluesky: "Bluesky" };

type Fact = { platform: string; kind: "promo" | "plain"; type: string | null; at: string; visits: number | null; conversions: number | null; reaction: number | null };

function facts(): Fact[] {
  const a = db().prepare(
    `SELECT platform, 'promo' AS kind, angle_type AS type, posted_at AS at, visits, conversions,
       CASE WHEN reactions_at IS NULL THEN NULL ELSE COALESCE(likes, 0) + COALESCE(replies, 0) + COALESCE(reposts, 0) END AS reaction
     FROM sns_posts WHERE status = 'posted' AND author = 'ai' AND post_url IS NOT NULL`,
  ).all() as Fact[];
  const b = db().prepare(
    `SELECT platform, 'plain' AS kind, angle_type AS type, done_at AS at, NULL AS visits, NULL AS conversions,
       CASE WHEN reactions_at IS NULL THEN NULL ELSE COALESCE(likes, 0) + COALESCE(replies, 0) + COALESCE(reposts, 0) END AS reaction
     FROM plan_tasks WHERE kind = 'plain' AND status = 'done' AND result_url IS NOT NULL`,
  ).all() as Fact[];
  return [...a, ...b];
}

const jstHour = (at: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", hourCycle: "h23" }).format(new Date(at.replace(" ", "T") + "Z")));

export type StatRow = { label: string; n: number; promo: number; avgVisits: number | null; conversions: number; reacted: number; avgReaction: number | null };

function summarize(label: string, list: Fact[]): StatRow {
  const promo = list.filter((f) => f.kind === "promo");
  const reacted = list.filter((f) => f.reaction !== null);
  return {
    label, n: list.length, promo: promo.length,
    avgVisits: promo.length ? promo.reduce((s, f) => s + (f.visits ?? 0), 0) / promo.length : null,
    conversions: promo.reduce((s, f) => s + (f.conversions ?? 0), 0),
    reacted: reacted.length,
    avgReaction: reacted.length ? reacted.reduce((s, f) => s + (f.reaction ?? 0), 0) / reacted.length : null,
  };
}

function groupBy(list: Fact[], key: (f: Fact) => string | null): StatRow[] {
  const m = new Map<string, Fact[]>();
  for (const f of list) {
    const k = key(f);
    if (k) m.set(k, [...(m.get(k) ?? []), f]);
  }
  return [...m].map(([k, v]) => summarize(k, v)).sort((a, b) => b.n - a.n);
}

export function postStats() {
  const all = facts();
  return {
    total: all.length,
    byPlace: groupBy(all, (f) => `${PLATFORM_LABEL[f.platform] ?? f.platform}・${f.kind === "promo" ? "宣伝" : "普通の投稿"}`),
    byTime: groupBy(all, (f) => BANDS.find(([, a, b]) => { const h = jstHour(f.at); return h >= a && h < b; })?.[0] ?? "そのほかの時間"),
    byType: groupBy(all, (f) => (f.type && isAngleType(f.type) ? ANGLE_TYPES[f.type] : "未分類")),
  };
}

const fmt = (r: StatRow) =>
  `- ${r.label}: ${r.n}件${r.promo ? `・宣伝からの訪問 平均${r.avgVisits!.toFixed(1)}人（登録・利用 計${r.conversions}）` : ""}${r.reacted ? `・反応（いいね＋返信＋リポスト）平均${r.avgReaction!.toFixed(1)}（${r.reacted}件で集計）` : "・反応はまだ未集計"}`;

// ---- 場所×案件の型ごとの、宣伝の投稿の成績（宣伝先の配分を、訪問ではなく利用で決めるため。提案箱 #92） ----
// 登録は事前登録LPでの登録、利用はツールを使った数（どちらも、その投稿のリンクから来た人のうち）

export type PlaceTypeRow = {
  platform: string; type: ProjectType; label: string;
  n: number; visits: number; signups: number; uses: number;
  rate: number | null; // 利用率（登録・利用 ÷ 訪問）
  costJpy: number; // 投稿の費用の合計（X は1件 約30円、Threads・Bluesky は無料）
  costPer: number | null; // 登録・利用1件あたりの費用（費用がかかって、登録・利用が0件なら null）
  // SNS のアプリの中のブラウザ（提案箱 #108）: アプリの中かを見分けられた訪問の人数・その登録・利用、そのうちアプリの中の人数・その登録・利用
  inappKnown: number; knownConv: number; inappVisits: number; inappConv: number;
};

export function placeTypeStats(days?: number): PlaceTypeRow[] {
  const rows = db().prepare(
    `SELECT s.platform, p.kind, p.aim, COUNT(*) AS n, COALESCE(SUM(s.visits), 0) AS visits, COALESCE(SUM(s.conversions), 0) AS conv,
       COALESCE(SUM(s.inapp_known), 0) AS inappKnown, COALESCE(SUM(s.known_conversions), 0) AS knownConv, COALESCE(SUM(s.inapp_visits), 0) AS inappVisits, COALESCE(SUM(s.inapp_conversions), 0) AS inappConv
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND s.author = 'ai' AND s.post_url IS NOT NULL AND p.demo = 0${days ? " AND s.posted_at >= datetime('now', ?)" : ""}
     GROUP BY s.platform, p.kind, p.aim`,
  ).all(...(days ? [`-${days} days`] : [])) as { platform: string; kind: string; aim: string | null; n: number; visits: number; conv: number; inappKnown: number; knownConv: number; inappVisits: number; inappConv: number }[];
  const yen = X_POST_COST_USD * getSettings().usdJpy;
  const m = new Map<string, PlaceTypeRow>();
  for (const r of rows) {
    const type = projectType(r);
    const k = `${r.platform}:${type}`;
    const row = m.get(k) ?? { platform: r.platform, type, label: `${PLATFORM_LABEL[r.platform] ?? r.platform}×${PROJECT_TYPE_LABEL[type]}`, n: 0, visits: 0, signups: 0, uses: 0, rate: null, costJpy: 0, costPer: null, inappKnown: 0, knownConv: 0, inappVisits: 0, inappConv: 0 };
    row.n += r.n;
    row.visits += r.visits;
    row.inappKnown += r.inappKnown;
    row.knownConv += r.knownConv;
    row.inappVisits += r.inappVisits;
    row.inappConv += r.inappConv;
    if (type === "lp") row.signups += r.conv;
    else row.uses += r.conv;
    m.set(k, row);
  }
  return [...m.values()].map((r) => {
    const conv = r.signups + r.uses;
    const costJpy = r.platform === "x" ? r.n * yen : 0;
    return { ...r, rate: r.visits ? conv / r.visits : null, costJpy, costPer: costJpy && conv ? costJpy / conv : null };
  }).sort((a, b) => b.uses + b.signups - (a.uses + a.signups) || b.n - a.n);
}

// アプリの中のブラウザの訪問の割合と、アプリの中・それ以外のそれぞれで登録・利用した人（見分けられた訪問がないときは出さない）
const inAppPart = (r: PlaceTypeRow) => {
  if (!r.inappKnown) return "";
  const out = r.inappKnown - r.inappVisits;
  return `・アプリの中のブラウザ ${r.inappVisits}/${r.inappKnown}人（${Math.round((r.inappVisits / r.inappKnown) * 100)}%。登録・利用 ${r.inappConv}）・それ以外 ${out}人（登録・利用 ${r.knownConv - r.inappConv}）`;
};

const fmtPlaceType = (r: PlaceTypeRow) =>
  `- ${r.label}: 投稿${r.n}件・訪問${r.visits}人（平均${(r.visits / r.n).toFixed(1)}人）・登録${r.signups}・利用${r.uses}・利用率${r.rate === null ? "—" : `${Math.round(r.rate * 100)}%`}・1件あたりの費用 ${!r.costJpy ? "0円（無料）" : r.costPer === null ? `まだ登録・利用なし（費用 計${Math.round(r.costJpy)}円）` : `約${Math.round(r.costPer)}円`}${inAppPart(r)}`;

export function placeTypeText(): string {
  const recent = placeTypeStats(14);
  const all = placeTypeStats();
  if (!all.length) return "";
  return `宣伝の投稿の成績（場所×案件の型。登録・利用は、その投稿から来た人のうち。アプリの中のブラウザは、SNS のアプリの中で開いた人（見分けられた訪問のうち）。X は1件 約${Math.round(X_POST_COST_USD * getSettings().usdJpy)}円で計算）:
直近14日:
${recent.map(fmtPlaceType).join("\n") || "- （直近14日の宣伝の投稿はない）"}
これまでの全部:
${all.map(fmtPlaceType).join("\n")}`;
}

// ---- 場所×案件の型×添付の型ごとの、投稿の成績（提案箱 #175） ----
// 遊ぶ様子の動画を付けた投稿と、文字だけの投稿で、来た人の数が大きく違うことがある。添付の型で分けないと、動画の効き方を判断に使えない
// 人が手で出した投稿（遊ぶ様子の動画を付けて出したものなど）も入れる。添付の型が残っていない投稿は「添付の記録なし」にまとめる

export const POST_MEDIA = { video: "遊ぶ様子の動画", image: "静止画", none: "文字だけ" } as const;
export type PostMedia = keyof typeof POST_MEDIA;
export const isPostMedia = (v: unknown): v is PostMedia => typeof v === "string" && Object.hasOwn(POST_MEDIA, v); // in は継承した名前（constructor など）も通すため使わない

export type MediaRow = { platform: string; type: ProjectType; media: PostMedia | null; label: string; n: number; visits: number; signups: number; uses: number };

export function mediaStats(days?: number): MediaRow[] {
  const rows = db().prepare(
    `SELECT s.platform, p.kind, p.aim, s.media, COUNT(*) AS n, COALESCE(SUM(s.visits), 0) AS visits, COALESCE(SUM(s.conversions), 0) AS conv
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND p.demo = 0${days ? " AND s.posted_at >= datetime('now', ?)" : ""}
     GROUP BY s.platform, p.kind, p.aim, s.media`,
  ).all(...(days ? [`-${days} days`] : [])) as { platform: string; kind: string; aim: string | null; media: string | null; n: number; visits: number; conv: number }[];
  const m = new Map<string, MediaRow>();
  for (const r of rows) {
    const type = projectType(r);
    const media = isPostMedia(r.media) ? r.media : null;
    const k = `${r.platform}:${type}:${media ?? ""}`;
    const row = m.get(k) ?? { platform: r.platform, type, media, label: `${PLATFORM_LABEL[r.platform] ?? r.platform}×${PROJECT_TYPE_LABEL[type]}×${media ? POST_MEDIA[media] : "添付の記録なし"}`, n: 0, visits: 0, signups: 0, uses: 0 };
    row.n += r.n;
    row.visits += r.visits;
    if (type === "lp") row.signups += r.conv;
    else row.uses += r.conv;
    m.set(k, row);
  }
  // 同じ場所×案件の型を並べ、その中は件数の多い順
  return [...m.values()].sort((a, b) => a.platform.localeCompare(b.platform) || a.type.localeCompare(b.type) || b.n - a.n);
}

const fmtMedia = (r: MediaRow) =>
  `- ${r.label}: 投稿${r.n}件・訪問${r.visits}人（1件あたり${(r.visits / r.n).toFixed(1)}人）・${r.type === "lp" ? `登録${r.signups}` : `利用${r.uses}`}`;

export function mediaText(): string {
  const all = mediaStats();
  if (!all.length) return "";
  const recent = mediaStats(14);
  return `投稿の成績（場所×案件の型×添付の型。人が手で出した投稿も含む。「添付の記録なし」は、添付の型を残す前の投稿などで、何を付けたか分からない。件数が少ない組は偶然の可能性が高いので、1〜2件の組の数字だけで添付の型の良し悪しを決めない）:
直近14日:
${recent.map(fmtMedia).join("\n") || "- （直近14日の投稿はない）"}
これまでの全部:
${all.map(fmtMedia).join("\n")}`;
}

// X×遊ぶツールの、文字だけの投稿の割合（提案箱 #227。動画付きを既定にしたので、文字だけがどれだけ残っているかを朝会・週の会議・週のまとめで見る）
// 割合は、添付の型が分かる投稿だけで数える（「添付の記録なし」は分母に入れず、件数だけ添える）
export function xPlayTextOnlyLine(days = 14): string {
  const rows = mediaStats(days).filter((r) => r.platform === "x" && r.type === "play");
  const n = (m: PostMedia | null) => rows.filter((r) => r.media === m).reduce((a, r) => a + r.n, 0);
  const none = n("none"), video = n("video"), image = n("image"), unknown = n(null);
  const known = none + video + image;
  const head = `X×遊ぶツールの、文字だけの投稿の割合（直近${days}日）`;
  if (!known) return `${head}: 添付の型が分かる投稿はまだない${unknown ? `（添付の記録なし ${unknown}件）` : ""}`;
  return `${head}: ${Math.round((none / known) * 100)}%（文字だけ ${none}件・動画 ${video}件${image ? `・静止画 ${image}件` : ""}${unknown ? `。ほかに添付の記録なし ${unknown}件` : ""}）`;
}

// ---- X×遊ぶツール×遊ぶ様子の動画の投稿だけで数えた、切り口の型ごとの成績（提案箱 #277） ----
// 全体の切り口の表は、場所・添付を混ぜている（X の動画と文字だけで訪問の桁が違う）。同じ条件の投稿だけで比べ、1本の当たりに引っぱられないよう中央値も出す
// 人が手で出した投稿も入れる（mediaStats と同じ範囲）。切り口の型が付いていない投稿は「未分類」にまとめる

export const ANGLE_MIN_POSTS = 3; // これより少ない型は「まだ分からない」

export type XVideoAngleRow = { label: string; n: number; visits: number; uses: number; median: number; max: number };

const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

export function xVideoAngleStats(): XVideoAngleRow[] {
  const rows = db().prepare(
    `SELECT p.kind, p.aim, s.angle_type AS angleType, COALESCE(s.visits, 0) AS visits, COALESCE(s.conversions, 0) AS conv
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND p.demo = 0 AND s.platform = 'x' AND s.media = 'video'`,
  ).all() as { kind: string; aim: string | null; angleType: string | null; visits: number; conv: number }[];
  const m = new Map<string, { visits: number[]; uses: number }>();
  for (const r of rows) {
    if (projectType(r) !== "play") continue;
    const label = r.angleType && isAngleType(r.angleType) ? ANGLE_TYPES[r.angleType] : "未分類";
    const g = m.get(label) ?? { visits: [], uses: 0 };
    g.visits.push(r.visits);
    g.uses += r.conv;
    m.set(label, g);
  }
  return [...m].map(([label, g]) => ({ label, n: g.visits.length, visits: g.visits.reduce((a, v) => a + v, 0), uses: g.uses, median: median(g.visits), max: Math.max(...g.visits) }))
    .sort((a, b) => b.n - a.n || b.median - a.median);
}

const fmtXVideoAngle = (r: XVideoAngleRow) =>
  `- ${r.label}: ${r.n}件・訪問 計${r.visits}人・利用 計${r.uses}・1件あたりの訪問 中央値${Number.isInteger(r.median) ? r.median : r.median.toFixed(1)}人・最大${r.max}人${r.n < ANGLE_MIN_POSTS ? `（${ANGLE_MIN_POSTS}件未満なので、まだ分からない）` : ""}`;

export function xVideoAngleText(): string {
  const rows = xVideoAngleStats();
  if (!rows.length) return "";
  return `切り口の型（X×遊ぶツール×遊ぶ様子の動画の投稿だけ。これまでの全部。人が手で出した投稿も含む）:
${rows.map(fmtXVideoAngle).join("\n")}`;
}

// アイデア出しに渡す文（12/3 に運営者が決めた。案の channel（最初の届け方）を、どこで何が効いたかを知ったうえで書いてもらうため）
export function postStatsIdeaText(): string {
  const t = postStatsText();
  // 「参考のヒント（使わなくてよい）」の外に、別の節として置く（ヒントの中だと、使い方を書いても使わなくてよいと読めるため。PR #299 の ai-review の指摘）
  return t ? `\n\n宣伝の${t}\n使い方（上の参考のヒントとは別。使わなくてよいものではない）: 案の channel（最初の利用者がいる場所と届け方）と、どの場所・時間帯・切り口で広げるかを決めるときは、対象者に合う場所かを見たうえで、この集計を使う。成果は、ツールなら利用、事前登録LPなら登録で見る（PR #299 の ai-review の指摘）。案と同じ型（遊ぶツール・役立つツール・事前登録LP）の行を優先し、成果が出た場所を選ぶ。訪問はあっても成果が出ていない場所だけに頼る案にしない` : "";
}

// 公開サイトが人でない読み込みを訪問から外すようになる前の数字の注意（提案箱 #154。計画・アイデア出し・週の振り返りの材料に添える）
export const BOT_VISIT_NOTE = "注意: 公開サイトが人でない読み込み（リンクのプレビューの取得・自動で動かすブラウザなど）を訪問から外すようになる前（2026-12-03 まで）の Threads・Bluesky の訪問には、機械の読み込みが混ざる（Bluesky は投稿の多くが「訪問ちょうど1人・利用0」）。その訪問の数や「1件あたりの訪問」で場所の良し悪しを決めず、登録・利用で見る";

// 毎日の計画のAIに渡す文
export function postStatsText(): string {
  const s = postStats();
  if (!s.total) return "";
  const pt = placeTypeText();
  const md = mediaText();
  return `効いた手の集計（これまでの全投稿。件数が少ない組み合わせは偶然の可能性が高い）:
${BOT_VISIT_NOTE}
${pt ? `${pt}\n` : ""}${md ? `${md}\n${xPlayTextOnlyLine()}\n` : ""}場所と種類:
${s.byPlace.map(fmt).join("\n")}
時間帯（日本時間）:
${s.byTime.map(fmt).join("\n")}
切り口の型（全部の場所・添付を混ぜたもの）:
${s.byType.map(fmt).join("\n")}${(() => { const t = xVideoAngleText(); return t ? `\n${t}` : ""; })()}`;
}

// 型がまだ付いていない投稿（計画を使う前の投稿・決まった間隔の自動投稿）に、AIが型を付ける。安いモデルで、1回に60件まで
export async function classifyUntyped(ask: typeof callJson = callJson): Promise<number> {
  // 普通の投稿は、番号が重ならないよう p を付けて区別する
  const rows = [
    ...(db().prepare("SELECT id, angle, text FROM sns_posts WHERE status = 'posted' AND author = 'ai' AND angle_type IS NULL ORDER BY id DESC LIMIT 50").all() as { id: number; angle: string | null; text: string }[])
      .map((r) => ({ key: String(r.id), table: "sns_posts", ...r })),
    ...(db().prepare("SELECT id, angle, result AS text FROM plan_tasks WHERE kind = 'plain' AND status = 'done' AND angle_type IS NULL ORDER BY id DESC LIMIT 10").all() as { id: number; angle: string | null; text: string }[])
      .map((r) => ({ key: `p${r.id}`, table: "plan_tasks", ...r })),
  ];
  if (!rows.length) return 0;
  const out = await ask<{ types: { id: string; type: string }[] }>({
    purpose: "投稿の切り口の分類",
    modelId: hasKey("anthropic") ? "claude-haiku-5-5" : undefined,
    system: `SNSの投稿を、切り口の型に分けます。型: ${Object.entries(ANGLE_TYPES).map(([k, v]) => `${k}（${v}）`).join(" / ")}
形式: {"types":[{"id":"【】の中の番号","type":"型"}]}`,
    user: rows.map((r) => `【${r.key}】切り口: ${r.angle ?? "—"} / 本文: ${r.text.slice(0, 140).replace(/\n/g, " ")}`).join("\n"),
    validate: (v): v is { types: { id: string; type: string }[] } => isObj(v) && Array.isArray(v.types),
  });
  let n = 0;
  for (const t of out.types) {
    const r = rows.find((x) => x.key === String(t.id));
    if (!r) continue;
    n += db().prepare(`UPDATE ${r.table} SET angle_type = ? WHERE id = ? AND angle_type IS NULL`).run(isAngleType(t.type) ? t.type : "other", r.id).changes;
  }
  return n;
}

// ---- AIだけで出した投稿を、人があとから確かめる ----

export type AiPost = {
  table: "sns_posts" | "plan_tasks"; id: number; platform: string; kind: "promo" | "plain"; text: string; url: string | null; at: string;
  project_id: number | null; human_review: string | null; human_note: string | null;
  likes: number | null; replies: number | null; reposts: number | null; reactions_at: string | null;
};

// 直近 days 日のAIの投稿（宣伝・普通の投稿）。新しい順
export function recentAiPosts(days = 3): AiPost[] {
  const a = db().prepare(
    `SELECT 'sns_posts' AS "table", id, platform, 'promo' AS kind, text, post_url AS url, posted_at AS at, project_id, human_review, human_note, likes, replies, reposts, reactions_at
     FROM sns_posts WHERE status = 'posted' AND author = 'ai' AND post_url IS NOT NULL AND posted_at >= datetime('now', ?)`,
  ).all(`-${days} days`) as AiPost[];
  const b = db().prepare(
    `SELECT 'plan_tasks' AS "table", id, platform, 'plain' AS kind, result AS text, result_url AS url, done_at AS at, NULL AS project_id, human_review, human_note, likes, replies, reposts, reactions_at
     FROM plan_tasks WHERE kind = 'plain' AND status = 'done' AND result_url IS NOT NULL AND done_at >= datetime('now', ?)`,
  ).all(`-${days} days`) as AiPost[];
  return [...a, ...b].sort((x, y) => y.at.localeCompare(x.at));
}

export function unreviewedPostCount(days = 3): number {
  return recentAiPosts(days).filter((p) => !p.human_review).length;
}

export function reviewPost(table: AiPost["table"], id: number, verdict: "ok" | "bad", note: string) {
  if (table !== "sns_posts" && table !== "plan_tasks") throw new Error("投稿が分かりません");
  const n = db().prepare(`UPDATE ${table} SET human_review = ?, human_note = ? WHERE id = ?`).run(verdict, note.trim().slice(0, 300) || null, id).changes;
  if (!n) throw new Error("投稿が見つかりません");
}

// 人が「ダメ」とした投稿（次の計画・投稿を書くAIに、同じ書き方を避けさせる）
export function badPostsText(kind?: "promo" | "plain"): string {
  const rows = [
    ...(kind !== "plain" ? db().prepare("SELECT text, human_note FROM sns_posts WHERE human_review = 'bad' ORDER BY id DESC LIMIT 10").all() as { text: string; human_note: string | null }[] : []),
    ...(kind !== "promo" ? db().prepare("SELECT result AS text, human_note FROM plan_tasks WHERE human_review = 'bad' ORDER BY id DESC LIMIT 10").all() as { text: string; human_note: string | null }[] : []),
  ];
  if (!rows.length) return "";
  return `\n\n運営者が「出すべきでなかった」と判断した投稿（同じ書き方・同じ内容を避ける）:\n${rows.map((r) => `- 「${r.text.slice(0, 80).replace(/\n/g, " ")}」${r.human_note ? `→ 理由: ${r.human_note}` : ""}`).join("\n")}`;
}

// ---- 遊ぶツールの宣伝の、X と Threads の同じ条件での比べ（提案箱 #128） ----
// 媒体ごとに出した案件・時間帯・切り口が違うと、媒体全体の数字の差は媒体の差とは言えない。
// 同じ案件・同じ時間帯・同じ切り口の型で、X と Threads の両方に出した組だけを並べる（切り口の型が付いていない投稿は、同じ切り口か分からないので使わない）

export type PairRow = { projectId: number; title: string; band: string; angle: string; x: { n: number; visits: number; uses: number }; threads: { n: number; visits: number; uses: number } };

// 朝・昼・夕方・夜のどれにも入らない投稿は、同じ時間帯と言えないので組に入れない
const bandOf = (at: string) => BANDS.find(([, a, b]) => { const h = jstHour(at); return h >= a && h < b; })?.[0] ?? null;

export function pairedPlayStats(): PairRow[] {
  const rows = db().prepare(
    `SELECT s.project_id AS projectId, p.title, p.kind, p.aim, s.platform, s.angle_type AS angleType, s.posted_at AS at, s.visits, s.conversions
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND s.author = 'ai' AND s.post_url IS NOT NULL AND p.demo = 0 AND s.platform IN ('x', 'threads') AND s.angle_type IS NOT NULL AND s.posted_at IS NOT NULL`,
  ).all() as { projectId: number; title: string; kind: string; aim: string | null; platform: "x" | "threads"; angleType: string; at: string; visits: number; conversions: number }[];
  const m = new Map<string, PairRow>();
  for (const r of rows) {
    if (projectType(r) !== "play") continue;
    const band = bandOf(r.at);
    if (!band) continue;
    const k = `${r.projectId}|${band}|${r.angleType}`;
    const row = m.get(k) ?? { projectId: r.projectId, title: r.title, band, angle: isAngleType(r.angleType) ? ANGLE_TYPES[r.angleType] : ANGLE_TYPES.other, x: { n: 0, visits: 0, uses: 0 }, threads: { n: 0, visits: 0, uses: 0 } };
    const side = row[r.platform];
    side.n++;
    side.visits += r.visits ?? 0;
    side.uses += r.conversions ?? 0;
    m.set(k, row);
  }
  return [...m.values()].filter((r) => r.x.n && r.threads.n).sort((a, b) => b.x.n + b.threads.n - (a.x.n + a.threads.n) || a.projectId - b.projectId);
}

// 次に X と Threads の両方で宣伝する予定がある遊ぶツール（まだ出していない予定）。新しい枠は足さず、この予定を比べに使う
function upcomingBoth(): string[] {
  const rows = db().prepare(
    `SELECT t.project_id AS projectId, p.title, p.kind, p.aim, GROUP_CONCAT(DISTINCT t.platform) AS platforms
     FROM plan_tasks t JOIN projects p ON p.id = t.project_id
     WHERE t.kind = 'promo' AND t.status = 'pending' AND t.platform IN ('x', 'threads') AND p.demo = 0
     GROUP BY t.project_id`,
  ).all() as { projectId: number; title: string; kind: string; aim: string | null; platforms: string }[];
  return rows.filter((r) => projectType(r) === "play" && r.platforms.split(",").length === 2).map((r) => r.title);
}

const side = (s: PairRow["x"]) => `投稿${s.n}件・訪問${s.visits}人・利用${s.uses}件`;

// 毎朝の計画と週の定例会議に渡す文
export function pairedPlayText(): string {
  const pairs = pairedPlayStats();
  const next = upcomingBoth();
  const body = pairs.length
    ? pairs.map((r) => `- ${r.title}・${r.band}・${r.angle}: X ${side(r.x)} / Threads ${side(r.threads)}`).join("\n")
    : "- 比較できず（同じ案件・時間帯・切り口の型で、X と Threads の両方に出した遊ぶツールの宣伝がまだない）";
  return `遊ぶツールの宣伝の、X と Threads の同じ条件での比べ（同じ案件・同じ時間帯・同じ切り口の型の組だけ。切り口の型が付いていない投稿は使わない）:
${body}
${next.length ? `次に両方で出す予定があり、比べに使える案件: ${next.join("、")}（新しい投稿の枠は足さない。両方の投稿の時間帯と切り口をそろえると、比べられる組になる）\n` : ""}上の「宣伝の投稿の成績」の場所ごとの数字は、配信の実績として見る。${pairs.length ? "" : "同じ条件の比べがまだないので、"}X と Threads の差を、媒体そのものの差と書かない（出した案件・時間帯・切り口が違えば、その違いの差かもしれない）${pairs.length ? "。同じ条件の比べがある組だけを、組ごとに投稿の件数と合わせて書く（組をそろえても投稿の件数が媒体で違えば、訪問や利用の合計の差は件数の差かもしれない。1件あたりで見ても、件数が少ないうちは偶然の可能性が高いので、媒体の優劣と言い切らない）" : ""}`;
}
