import { db } from "./db";
import { addDays } from "./dayContext";

// 当たった作品の訪問が落ちてきたら、同じ遊びで題材を変えたシリーズを1件作る（12/15 に運営者が決めた）
// - #101（三塁手30人連続アウト）は公開した日に訪問1400人超になった。当たりは、訪問が落ちてきたら、同じシリーズで次を出して引き継ぎたい（例: 外野手のフライキャッチ）
// - シリーズを出してよい決まりはあった（loop.ts の HIT_SERIES_RULE。12/12）が、出すきっかけがなく、「広がる」の枠が埋まっていると作られなかった
// - なので、落ちてきた当たりがあれば、朝会とアイデア出しに知らせ、そのシリーズは「広がる」の枠とは別に1件だけ作れるようにする
//   （空き待ちのお休みより先に作れる。お休みの見直しが戻すのは、枠に空きがあるときだけなので、シリーズの分は取り合わない。holdReview.ts）

// いちばん多い日の訪問がこれ以上の当たりだけ見る（数人の日から落ちたものは、シリーズで引き継ぐほどの当たりではない）
export const SERIES_PEAK_MIN = 100;
// 直近の1日あたりの訪問が、いちばん多い日のこの割合以下になったら「落ちてきた」
export const SERIES_DROP_RATE = 0.2;
// 直近の何日（今日を除く）の平均で見るか。いちばん多い日のあとの日だけで見る（いちばん多い日を平均に入れない）
export const SERIES_RECENT_DAYS = 3;

// 作ったシリーズとして数える案件: 運営者がまだ作ると決めていない「推し」（oshi = 1）は数えず、決めた推しは決めた時刻に作ったものとして数える
// （loop.ts の spreadMadeToday と同じ数え方。推しのまま止まっている間に、知らせが消えたり、シリーズが止められたりしないように。PR #440 の ai-review の指摘）
const DECIDED = "oshi = 0";
const MADE_AT = "COALESCE(oshi_decided_at, created_at)";

export type SeriesDue = { id: number; title: string; peak: number; peakDay: string; recent: number };

// シリーズの案の元の当たり（「#番号 のシリーズ」と書いた #番号。HIT_SERIES_RULE で、reason の最初に、どの案件のシリーズかを書く決まり）
// 「#番号 のシリーズ」「#番号のシリーズ」とそのまま書いたものだけ（「#101 を参考にした別シリーズ」のような言及は、シリーズとみなさない。PR #440 の ai-review の指摘）
export const seriesParentOf = (reason: string | null | undefined): number | null => {
  const m = /#(\d+)\s*の\s*シリーズ/.exec(reason ?? "");
  return m ? Number(m[1]) : null;
};

// 訪問が落ちてきて、まだシリーズを作っていない当たり（today: 日本時間の今日）
// 当たり: 「広がる」の判定で当たった・育てる段階に入った・継続（loop.ts の isHitProject と同じ）で、集客中か継続のもの
// シリーズを作った: いちばん多い日より後に作った案件で、reason の最初の #番号 がその当たりのもの（撤退していても、その山では作ったとみなす）
export function seriesDue(today: string): SeriesDue[] {
  const hits = db().prepare(
    "SELECT id, title FROM projects WHERE demo = 0 AND stage IN ('live', 'continued') AND (spread_hit = 1 OR growth_phase = 1 OR stage = 'continued') ORDER BY id",
  ).all() as { id: number; title: string }[];
  const out: SeriesDue[] = [];
  for (const h of hits) {
    // いちばん多い日は、今日の分も入れて探す（今日すでに過去最高なら、まだ落ちていない。PR #440 の ai-review の指摘）。平均は今日を除いた日で見る
    const days = db().prepare("SELECT day, SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' AND day <= ? GROUP BY day").all(h.id, today) as { day: string; v: number }[];
    if (!days.length) continue;
    const top = days.reduce((a, b) => (b.v > a.v || (b.v === a.v && b.day < a.day) ? b : a));
    if (top.v < SERIES_PEAK_MIN) continue;
    // 見る日（今日の前の SERIES_RECENT_DAYS 日）が、すべていちばん多い日より後のときだけ見る
    const from = addDays(today, -SERIES_RECENT_DAYS);
    if (from <= top.day) continue;
    const byDay = new Map(days.map((d) => [d.day, d.v]));
    let sum = 0;
    for (let i = 1; i <= SERIES_RECENT_DAYS; i++) sum += byDay.get(addDays(today, -i)) ?? 0;
    // 丸める前の合計で比べる（丸めは表示だけ。PR #440 の ai-review の指摘）
    if (sum > top.v * SERIES_DROP_RATE * SERIES_RECENT_DAYS) continue;
    const recent = Math.round(sum / SERIES_RECENT_DAYS);
    const made = (db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED} AND date(${MADE_AT}, '+9 hours') > ?`).all(h.id, top.day) as { ai_reason: string | null }[])
      .some((p) => seriesParentOf(p.ai_reason) === h.id);
    if (made) continue;
    out.push({ id: h.id, title: h.title, peak: top.v, peakDay: top.day, recent });
  }
  return out;
}

// その当たりのシリーズを、直近 days 日に作ったか（案を選んでから作るまでの間に、同じ当たりのシリーズができていたら、2件目を作らないため。PR #440 の ai-review の指摘）
export function seriesMadeRecently(parent: number, days = 7): boolean {
  return (db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED} AND ${MADE_AT} >= datetime('now', ?)`).all(parent, `-${days} days`) as { ai_reason: string | null }[])
    .some((p) => seriesParentOf(p.ai_reason) === parent);
}

const dueLine = (d: SeriesDue) => `#${d.id}「${d.title}」（いちばん多い日 ${d.peakDay.slice(5)} に訪問${d.peak}人 → 直近${SERIES_RECENT_DAYS}日の1日平均 ${d.recent}人）`;

// アイデア出しに渡す（「広がる」を出す回だけ）
export function seriesDueIdeaText(due: readonly SeriesDue[]): string {
  if (!due.length) return "";
  return `\n\n当たりの作品の訪問が落ちてきた（12/15 に運営者が決めた。当たりは、落ちてきたら同じ遊びで題材を変えたシリーズを出して引き継ぐ）:\n${due.map((d) => `- ${dueLine(d)}`).join("\n")}\n「広がる」の案のうち1件は、この作品と同じ遊びで題材を変えたシリーズにする（例: 野球の三塁手なら、外野手のフライ。reason の最初に「#番号 のシリーズ」と書く。題材も同じ言い換えは出さない）。このシリーズは、「広がる」の集客中の上限とは別に、当たり1件につき1件だけ作れる`;
}

// 朝会に渡す
export function seriesDuePlanText(due: readonly SeriesDue[]): string {
  if (!due.length) return "";
  return `当たりの作品の訪問が落ちてきた（同じ遊びで題材を変えたシリーズを、次のアイデア出しで1件作る。「広がる」の集客中の上限とは別に作れる）: ${due.map(dueLine).join(" / ")}`;
}
