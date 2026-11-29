import { db } from "./db";

// アイデア出しの「実験枠」（提案箱 #95）
// 数字の良い方向にばかり寄せると、似たツールばかりになり、大当たりの種がなくなる（運営者の判断）。
// 出す案の1割（直近7日で少なくとも1件）は、これまでの数字・効いた手・人気のジャンルを渡さずに、
// まだ作ったことのないジャンルや形で考えさせる。採点・案件化は今までどおり。成績は分けて集計し、定例会議の材料に出す

export const EXPLORE_SHARE = 0.1;
export const EXPLORE_LABEL = "実験枠";

// 今回の枠のうち、実験枠にする数。done は直近7日に出した案（見るだけのものを除く）の数と、そのうちの実験枠の数
// 直近7日と今回を合わせた案の1割（切り捨て。少なくとも1件）に届くまで足す
export function exploreSlots(total: number, done: { ideas: number; explore: number }): number {
  if (total <= 0) return 0;
  const want = Math.max(1, Math.floor((done.ideas + total) * EXPLORE_SHARE));
  return Math.max(0, Math.min(total, want - done.explore));
}

// 自動の1割の数え方: 手で「実験枠だけ」を頼んで出した案（idea_candidates.explore = 2）は、数えない
// （1割は自動の方の下限。手で出して1割を超えても、自動の方の実験枠は減らさない。docs/design-idea-free.md の 5。11/29 に運営者が決めた）
export const EXPLORE_MANUAL = 2;
export function exploreDone(): { ideas: number; explore: number } {
  const r = db().prepare("SELECT COUNT(*) AS n, COALESCE(SUM(explore = 1), 0) AS e FROM idea_candidates WHERE practice = 0 AND explore != ? AND at >= datetime('now', '-7 days')").get(EXPLORE_MANUAL) as { n: number; e: number };
  return { ideas: r.n, explore: r.e };
}

// ---- 実験枠の「今ない仕組み」（docs/design-idea-free.md の 1） ----
// 実験枠の案は、今ない仕組みが要る案もよい。今ない仕組みは、案の missing（足りない仕組み）に書かせる
export type MissingNeed = { what: string; why: string; how: string; human: string };
export const MISSING_MAX = 3;
// 案の missing を、決まった形にそろえる（3つまで。何が要るか・なぜ要るか・どう作るかがそろったものだけ。人の作業は、なければ「なし」）
export function missingOf(v: unknown): MissingNeed[] {
  if (!Array.isArray(v)) return [];
  const str = (x: unknown, max: number) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : "");
  const out: MissingNeed[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const m = { what: str(o.what, 100), why: str(o.why, 200), how: str(o.how, 300), human: str(o.human, 150) || "なし" };
    if (!m.what || !m.why || !m.how) continue;
    out.push(m);
    if (out.length >= MISSING_MAX) break;
  }
  return out;
}

// 案に足りない仕組みが書いてあるか（形が正しくなくても、何か書いてあれば true）。案件にしない・敗者復活にしない判断に使う
// （「どう作るか」を書き忘れた項目は missingOf では捨てるが、今ない仕組みに頼る案であることは変わらないので、すり抜けさせない。PR #258 の ai-review の指摘）
// 「書いていない」とみなすのは、欄がない・null・空の文字・空の配列・空の項目（{}・空白の文字）だけの配列のときだけ。
// それ以外（入れ子の配列や数など、形が正しくない書き方も）は、書いてあるとみなす（すり抜けさせない側に倒す。PR #258 の ai-review の指摘）
// 案の印 missing_declared（保存するときに付ける。normalizeIdeaMissing）があれば、それも見る
const blankValue = (x: unknown): boolean => x === undefined || x === null || (typeof x === "string" && x.trim() === "") || (Array.isArray(x) && x.every(blankValue)) || (!!x && typeof x === "object" && !Array.isArray(x) && Object.values(x as Record<string, unknown>).every(blankValue));
export function missingDeclared(v: unknown, declaredMark?: unknown): boolean {
  if (declaredMark === true) return true;
  return !blankValue(v);
}

// 保存する前に、案の足りない仕組みを整える（missingOf でそろえ、3つまで）。何か書いてあったかは missing_declared として残す
// （整えて全部消えても、案件にしない判断を保てるように。PR #258 の ai-review の指摘）
export function normalizeIdeaMissing<T extends { missing?: unknown; missing_declared?: unknown }>(idea: T): T & { missing?: unknown; missing_declared?: boolean } {
  const declared = missingDeclared(idea.missing, idea.missing_declared);
  const { missing: _m, missing_declared: _d, ...rest } = idea;
  void _m; void _d;
  return (declared ? { ...rest, missing: missingOf(idea.missing), missing_declared: true } : rest) as T & { missing?: unknown; missing_declared?: boolean };
}

// 直近7日の実験枠の案のうち、今ない仕組みを使う案（missing が1件以上）とそうでない案の数（頼んだ区分ではなく、案の中身で数える）
// 手で出した実験枠の案も数える（実験枠の中の割合なので）
export function exploreMissingDone(): { withMissing: number; without: number } {
  const rows = db().prepare("SELECT payload FROM idea_candidates WHERE practice = 0 AND explore >= 1 AND at >= datetime('now', '-7 days')").all() as { payload: string }[];
  let withMissing = 0;
  for (const r of rows) {
    let m: unknown;
    try { m = (JSON.parse(r.payload) as { missing?: unknown }).missing; } catch { continue; }
    if (missingOf(m).length) withMissing++;
  }
  return { withMissing, without: rows.length - withMissing };
}

// 今回の実験枠の n 件それぞれに、今ない仕組みを使う案を頼むか（true）。1件ごとに、その回に割り当てた分も足して、少ないほうを頼む（同じなら true）
// （実験枠の半分は、今ない仕組みを使う案にする。毎回1件でも、2件ずつでも、直近7日の偏りを縮める。PR #256 の ai-review の指摘）
export function exploreMissingPlan(n: number, done = exploreMissingDone()): boolean[] {
  let w = done.withMissing, o = done.without;
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const pick = w <= o;
    out.push(pick);
    if (pick) w++; else o++;
  }
  return out;
}

// 実験枠の案に渡す、これまで作ったジャンル（これ以外から選ばせる。数字や人気の順は渡さない）
export function madeGenres(): string[] {
  return (db().prepare("SELECT DISTINCT genre FROM projects WHERE demo = 0 AND genre IS NOT NULL AND genre != '' ORDER BY genre").all() as { genre: string }[]).map((r) => r.genre);
}

type SlotStats = { ideas: number; avgScore: number | null; projects: number; published: number; visits: number; conversions: number; continued: number; killed: number };

// 実験枠とふつうの枠の成績（案の数・平均点・案件にした数・公開・訪問・登録や利用・続ける・撤退）
export function exploreStats(): { explore: SlotStats; normal: SlotStats } {
  const one = (flag: 0 | 1): SlotStats => {
    // 手で出した実験枠の案（explore = 2）も、成績では実験枠として数える
    const c = db().prepare(`SELECT COUNT(*) AS n, AVG(avg_score) AS a FROM idea_candidates WHERE practice = 0 AND ${flag ? "explore >= 1" : "explore = 0"}`).get() as { n: number; a: number | null };
    const p = db().prepare(
      `SELECT COUNT(*) AS n, SUM(public_slug IS NOT NULL) AS pub, SUM(stage = 'continued' OR growth_phase = 1) AS cont, SUM(stage = 'killed') AS killed
       FROM projects WHERE demo = 0 AND explore = ?`,
    ).get(flag) as { n: number; pub: number | null; cont: number | null; killed: number | null };
    const m = db().prepare(
      `SELECT COALESCE(SUM(m.visits), 0) AS v, COALESCE(SUM(m.signups), 0) AS s FROM metrics m JOIN projects p ON p.id = m.project_id
       WHERE p.demo = 0 AND p.explore = ? AND m.source != 'simulated'`,
    ).get(flag) as { v: number; s: number };
    return { ideas: c.n, avgScore: c.a, projects: p.n, published: p.pub ?? 0, visits: m.v, conversions: m.s, continued: p.cont ?? 0, killed: p.killed ?? 0 };
  };
  return { explore: one(1), normal: one(0) };
}

export function exploreStatsText(): string {
  const { explore, normal } = exploreStats();
  const line = (name: string, x: SlotStats) =>
    `- ${name}: 案 ${x.ideas}件（平均 ${x.avgScore === null ? "—" : x.avgScore.toFixed(1)}点）・案件 ${x.projects}件・公開 ${x.published}件・訪問 ${x.visits}人・登録や利用 ${x.conversions}人（${x.visits ? ((x.conversions / x.visits) * 100).toFixed(1) : "—"}%）・続ける ${x.continued}件・撤退 ${x.killed}件`;
  return `アイデアの${EXPLORE_LABEL}とふつうの枠の成績（これまで。${EXPLORE_LABEL}は、過去の数字・効いた手・人気のジャンルを渡さずに、まだ作ったことのないジャンルや形で出させた案。出す案の${Math.round(EXPLORE_SHARE * 100)}%）:
${line(EXPLORE_LABEL, explore)}
${line("ふつうの枠", normal)}`;
}
