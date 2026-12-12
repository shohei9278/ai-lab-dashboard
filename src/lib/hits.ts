import { db, getSettings, saveSettings } from "./db";
import { AIMS, isAim, type Aim } from "./aims";
import { jstToday, logEvent, projectTotals } from "./loop";
import { X_READ_COST_USD, xConfigured, xMyFollowers } from "./xPost";

// 当たりから学ぶ
// - 運営のアカウントのフォロワー数を1日1回記録する（どの案件の公開のあとに増えたかを、だいたい見る）
// - ねらい・ジャンルごとに、訪問・遊んだ人（と利用率）・シェア・当たり・フォロワーの増えをまとめ、次のアイデア出しに渡す

// ---- フォロワー数 ----

// 今日（日本時間）まだ記録していなければ、X のフォロワー数を読んで記録する（失敗しても、その日はもう読まない）
export async function maybeRecordFollowers(): Promise<number | null> {
  const s = getSettings();
  const today = jstToday();
  if (s.killSwitch || !xConfigured() || s.lastFollowersTry === today) return null;
  saveSettings({ lastFollowersTry: today });
  try {
    const n = await xMyFollowers();
    db().prepare("INSERT INTO account_stats (day, platform, followers) VALUES (?, 'x', ?) ON CONFLICT(day, platform) DO UPDATE SET followers = excluded.followers, at = datetime('now')").run(today, n);
    return n;
  } finally {
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (NULL, ?, 'x-api', 0, 0, ?, NULL)").run("X のフォロワー数", X_READ_COST_USD);
  }
}

export type FollowerRow = { day: string; followers: number };
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
// 直近 days 日（日本時間の今日を含む）のフォロワー数の記録（記録のない日は入らない）
export const followerHistory = (days = 30): FollowerRow[] =>
  db().prepare("SELECT day, followers FROM account_stats WHERE platform = 'x' AND day >= ? ORDER BY day").all(addDays(jstToday(), -(days - 1))) as FollowerRow[];

// その日（日本時間）ちょうどのフォロワー数（記録がなければ null。読めなかった日を、ほかの日の数で埋めない）
function followersOn(day: string): number | null {
  const r = db().prepare("SELECT followers FROM account_stats WHERE platform = 'x' AND day = ?").get(day) as { followers: number } | undefined;
  return r?.followers ?? null;
}
// UTC の日時（"YYYY-MM-DD HH:MM:SS"）を、日本時間の日付にする
const jstDayOf = (utc: string) => new Date(Date.parse(utc.replace(" ", "T") + "Z") + 9 * 3_600_000).toISOString().slice(0, 10);

// ---- ねらい・ジャンルごとの成績 ----

export type HitRow = {
  id: number; title: string; aim: Aim; genre: string | null; publishedDay: string;
  visits: number; plays: number; shares: number;
  hit: boolean | null; // 当たったか（「広がる」は3日の判定、ほかは「続ける」で育てる段階に入ったか。まだ分からなければ null）
  followersGain: number | null; // 公開の日から3日後までのフォロワーの増え（ほかの案件の公開と重なることもあるので、だいたい）
};

// 最近（90日）公開した、ねらいの付いた案件の成績
export function hitRows(days = 90): HitRow[] {
  const rows = db().prepare(
    `SELECT id, title, aim, genre, published_at, stage, growth_phase, spread_hit FROM projects
     WHERE demo = 0 AND aim IS NOT NULL AND published_at IS NOT NULL AND published_at >= datetime('now', ?) ORDER BY published_at DESC`,
  ).all(`-${days} days`) as { id: number; title: string; aim: string; genre: string | null; published_at: string; stage: string; growth_phase: number; spread_hit: number | null }[];
  const today = jstToday();
  return rows.filter((r) => isAim(r.aim)).map((r) => {
    const t = projectTotals(r.id);
    const day = jstDayOf(r.published_at);
    const later = addDays(day, 3);
    // 公開の前の日の数と、3日後の数（3日たっていなければ、まだ測れない。どちらかの日の記録がなければ、測れなかったとする）
    const before = followersOn(addDays(day, -1));
    const after = later <= today ? followersOn(later) : null;
    const hit = r.aim === "spread"
      ? r.spread_hit === null ? null : r.spread_hit === 1
      // 育てる段階に入ったら、そのあと撤退しても当たり（一度は当たった題材・切り口として次に活かす。運営者の判断）
      : r.growth_phase || r.stage === "continued" ? true : r.stage === "killed" ? false : null;
    return {
      id: r.id, title: r.title, aim: r.aim as Aim, genre: r.genre, publishedDay: day,
      visits: t.visits, plays: t.signups, shares: t.rows.reduce((n, x) => n + (x.shares ?? 0), 0),
      hit, followersGain: before !== null && after !== null ? after - before : null,
    };
  });
}

export type HitGroup = { aim: Aim; genre: string; count: number; judged: number; hits: number; visits: number; plays: number; shares: number; gain: number | null; gainCount: number };

// ねらい・ジャンルごとにまとめる（当たりの多い順、同じなら件数の多い順）
export function hitGroups(rows: HitRow[] = hitRows()): HitGroup[] {
  const map = new Map<string, HitGroup>();
  for (const r of rows) {
    const genre = r.genre?.trim() || "（ジャンルなし）";
    const key = `${r.aim}\u0000${genre}`;
    const g = map.get(key) ?? { aim: r.aim, genre, count: 0, judged: 0, hits: 0, visits: 0, plays: 0, shares: 0, gain: null, gainCount: 0 };
    g.count++;
    if (r.hit !== null) g.judged++;
    if (r.hit) g.hits++;
    g.visits += r.visits;
    g.plays += r.plays;
    g.shares += r.shares;
    if (r.followersGain !== null) {
      g.gain = (g.gain ?? 0) + r.followersGain;
      g.gainCount++;
    }
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.hits - a.hits || b.count - a.count);
}

// ---- 採点の答え合わせ ----
// アイデア会議で各社のAIが付けた点と、その案件が当たったかを並べる（どのAIの目が確かか。推し枠・挑戦枠と平均で選んだ案のどれが当たるか）
// 作者が自分の案に付けた点は甘くなりがちなので、数えない。当たったかが分かった案件（hitRows の hit が null でないもの）だけを使う

export type ScorerCheck = { model: string; hitN: number; hitAvg: number | null; missN: number; missAvg: number | null };
export type PickCheck = { kind: "average" | "champion" | "challenge"; count: number; judged: number; hits: number };

export function scoreChecks(rows: HitRow[] = hitRows()): { scorers: ScorerCheck[]; picks: PickCheck[] } {
  const hit = new Map(rows.map((r) => [r.id, r.hit]));
  const scores = db().prepare(
    `SELECT c.project_id AS projectId, s.scorer_model AS model, s.score FROM idea_candidates c JOIN idea_scores s ON s.candidate_id = c.id
     WHERE c.practice = 0 AND c.project_id IS NOT NULL AND s.scorer_model != c.author_model`,
  ).all() as { projectId: number; model: string; score: number }[];
  const by = new Map<string, { hit: number[]; miss: number[] }>();
  for (const x of scores) {
    const h = hit.get(x.projectId);
    if (h === undefined || h === null) continue;
    const m = by.get(x.model) ?? { hit: [], miss: [] };
    (h ? m.hit : m.miss).push(x.score);
    by.set(x.model, m);
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const scorers = [...by].map(([model, m]) => ({ model, hitN: m.hit.length, hitAvg: avg(m.hit), missN: m.miss.length, missAvg: avg(m.miss) }))
    .sort((a, b) => a.model.localeCompare(b.model));
  const picked = db().prepare("SELECT project_id AS projectId, pick_kind AS kind FROM idea_candidates WHERE practice = 0 AND project_id IS NOT NULL AND pick_kind IN ('average', 'champion', 'challenge')")
    .all() as { projectId: number; kind: "average" | "champion" | "challenge" }[];
  const picks: PickCheck[] = (["average", "champion", "challenge"] as const).map((kind) => {
    const ps = picked.filter((x) => x.kind === kind);
    const judged = ps.filter((x) => (hit.get(x.projectId) ?? null) !== null);
    return { kind, count: ps.length, judged: judged.length, hits: judged.filter((x) => hit.get(x.projectId)).length };
  });
  return { scorers, picks };
}

// アイデア出しに渡す文（成績があるときだけ）。当たったジャンルは少し多めに、ただし新しいジャンルを試す分は必ず残す
// 利用率（遊んだ・使った人 ÷ 訪問）。訪問がなければ「—」（アイデア出しに、届いていないのか・届いても遊ばれないのかを見分けてもらうため。12/3 に運営者が決めた）
export const useRate = (g: Pick<HitGroup, "visits" | "plays">) => (g.visits > 0 ? `${Math.round((g.plays / g.visits) * 100)}%` : "—");

// 遊んだ・使った人と利用率の書き方。「需要を確かめる」（事前登録LP）は、同じ数が事前登録の人数・登録率なので、そう書く（PR #299 の ai-review の指摘）
const playLabel = (aim: Aim) => (g: Pick<HitGroup, "visits" | "plays">) => aim === "demand"
  ? `事前登録した人 計${g.plays}人（登録率 ${useRate(g)}）`
  : `遊んだ・使った人 計${g.plays}人（利用率 ${useRate(g)}）`;

// ねらい・ジャンルごとの成績の行（すべての組を渡す。抜けると、試して当たらなかったジャンルを「まだ試していない」と取り違えるため）
function hitLines(groups: HitGroup[]): string[] {
  return groups.map((g) =>
    `- ${AIMS[g.aim].label}・${g.genre}: ${g.count}件（判定済み${g.judged}件のうち当たり${g.hits}件）/ 訪問 計${g.visits}人・${playLabel(g.aim)(g)}/ シェア 計${g.shares}件${g.gainCount ? ` / 公開から3日のフォロワーの増え 計${g.gain}人（${g.gainCount}件分。ほかの公開と重なるので、だいたい）` : ""}`);
}

export function hitsText(): string {
  const groups = hitGroups();
  if (!groups.length) return "";
  const lines = hitLines(groups);
  return `\n\n最近の成績（ねらい・ジャンルごと。公開から90日。件数が少ないうちは偶然の差が大きいので、言い切らない）:\n${lines.join("\n")}\n使い方: 当たったジャンル・切り口は少し多めに出してよいが、広がる・また来てもらう の案のうち3割以上は、まだ試していないジャンルにする（当たりの型に寄りすぎると飽きられ、新しい当たりも見つからない）。当たらなかったジャンルは、切り口を変えるか、別のジャンルにする。利用率（遊んだ・使った人 ÷ 訪問。ツールのねらいの行）が高いのに訪問が少ないジャンルは、来た人を逃さない形として活かし、届け方を工夫する。訪問はあるのに利用率が低いジャンルは、何をするものかが1秒で伝わる入口に直す。需要を確かめる（事前登録LP）の行は、登録率で見る（利用率ではない）。利用率だけを追わない（1回押せば使ったことになる軽さだけで選ばない。当たりは、広がる では遊んだ人とシェア、ほかのねらいでは育てる段階に入ったかで決まる）`;
}

// アイデアの採点に渡す文（12/3 に運営者が決めた。採点の AI は観点だけで点を付けていて、このラボで実際に何が当たり・遊ばれたかを知らなかった）
// 作者を伏せた採点なので、当たったジャンルの案だから高く・外れたジャンルだから低く、と決めつけないよう使い方を添える
export function hitsScoreText(): string {
  const groups = hitGroups();
  if (!groups.length) return "";
  return `\n\nこのラボの最近の成績（ねらい・ジャンルごと。公開から90日。件数が少ないうちは偶然の差が大きいので、言い切らない）:\n${hitLines(groups).join("\n")}\n使い方: 似たジャンル・仕組みの案を採点するときの参考にする。当たったジャンルだから高く、外れたジャンルだから低く、と決めつけない（同じジャンルでも切り口で結果は変わる）。利用率についての見方は、ツールのねらい（広がる・役に立つ・また来てもらう）の案だけに使う: 利用率が高いのに訪問が少ないジャンルの案は、届け方（channel）が具体的かを、訪問はあるのに利用率が低いジャンルの案は、何をするものかが1秒で伝わるかを、特によく見る。需要を確かめる（事前登録LP）の案は、登録率で見て、利用率の見方は使わない`;
}

// 毎日の見回りから呼ぶ（失敗は経過に残すだけ）
export async function maybeRecordFollowersSafe() {
  try {
    const n = await maybeRecordFollowers();
    if (n !== null) logEvent(null, "system", "followers", `X のフォロワー数を記録しました（${n}人）`);
  } catch (e) {
    logEvent(null, "system", "followers-error", `X のフォロワー数を読めませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
}
