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
// シリーズの区切り（12/15 に運営者が決めた。当たり続ける限りシリーズのシリーズが作られ続け、同じ遊びの題材替えばかりでは飽きられるため）
// - シリーズは、元の当たりを入れて SERIES_MAX_WORKS 作まで
// - シリーズのいちばん多い日の訪問が、元の当たりのいちばん多い日の SERIES_WEAK_RATE に届かなければ、そこで打ち切る（伸びなくなった題材替えを続けない）
// 区切ったら、シリーズの代わりに「なぜ当たったか（教訓）を使い、遊び方を変えた新作」を1件頼む（kind: "learn"。ふつうの枠で作る）
export const SERIES_MAX_WORKS = 3;
export const SERIES_WEAK_RATE = 0.3;
// 当たりにならなかったシリーズも、公開から SERIES_OBSERVE_DAYS 日たって、いちばん多い日が元の当たりの SERIES_WEAK_RATE に届かなければ区切る（PR #444 の ai-review の指摘。
// 前は、シリーズ自身が当たって落ちたときだけ3割を見ていて、当たらずに終わったシリーズのあと、学んだ新作の知らせが出なかった）。公開直後には区切らない
export const SERIES_OBSERVE_DAYS = 5;

// 作ったシリーズとして数える案件: 運営者がまだ作ると決めていない「推し」（oshi = 1）は数えず、決めた推しは決めた時刻に作ったものとして数える
// （loop.ts の spreadMadeToday と同じ数え方。推しのまま止まっている間に、知らせが消えたり、シリーズが止められたりしないように。PR #440 の ai-review の指摘）
const DECIDED = "oshi = 0";
const MADE_AT = "COALESCE(oshi_decided_at, created_at)";

// kind: series = 題材を変えたシリーズを頼む（「広がる」の上限とは別に作れる）・learn = シリーズを区切り、学んだ新作を頼む（why: 区切った理由・lesson: 当たりの教訓）
export type SeriesDue = { id: number; title: string; peak: number; peakDay: string; recent: number; kind: "series" | "learn"; why?: string; lesson?: string | null };

// シリーズの案の元の当たり（「#番号 のシリーズ」と書いた #番号。HIT_SERIES_RULE で、reason の最初に、どの案件のシリーズかを書く決まり）
// 「#番号 のシリーズ」「#番号のシリーズ」とそのまま書いたものだけ（「#101 を参考にした別シリーズ」のような言及は、シリーズとみなさない。PR #440 の ai-review の指摘）
// 見るのは、reason の中の最初の #番号 と、そのすぐあとの言葉だけ（「#101 から学んだ。#101 のシリーズではなく…」のように、あとで触れただけのものを、シリーズとみなさない。PR #444 の ai-review の指摘）
const firstTag = (reason: string | null | undefined): { id: number; kind: "series" | "learn" | null } | null => {
  // 「#101 のシリーズではなく」「#101 のシリーズとは別の」「#101 のシリーズにせず」のような打ち消しは、シリーズとみなさない
  // （PR #444 の ai-review の指摘。打ち消しの言い方を並べる形なので、「にせず」「にしない」「にはしない」「から外れ」などは、あとから足した）
  // 「にしない」は「ない・なく・なかっ」まで見る（「#101 のシリーズにしながら」はシリーズ。PR #446 の ai-review の指摘）
  // 「から外」「を外」は「外れ・外す・外し」まで見る（「#101 のシリーズを外野手編として続ける」はシリーズ。PR #446 の ai-review の指摘）
  const m = /#(\d+)\s*(の\s*シリーズ(?!\s*(?:では|でな|でも|とは|と違|と異|じゃ|に(?:は)?せず|に(?:は)?し(?:ない|なく|なかっ)|から外れ|から外す|から外し|を外す|を外し|をやめ|ではない))|から\s*学んだ)?/.exec(reason ?? "");
  if (!m) return null;
  return { id: Number(m[1]), kind: !m[2] ? null : m[2].startsWith("の") ? "series" : "learn" };
};
export const seriesParentOf = (reason: string | null | undefined): number | null => {
  const t = firstTag(reason);
  return t?.kind === "series" ? t.id : null;
};
// 当たりから学んだ新作の元の当たり（「#番号 から学んだ」と書いた #番号。seriesDueIdeaText で、reason の最初に書かせる）
export const learnedFromOf = (reason: string | null | undefined): number | null => {
  const t = firstTag(reason);
  return t?.kind === "learn" ? t.id : null;
};

// シリーズの元をたどった、元の当たりと、何代目のシリーズか（元の当たりは 0）
export function seriesChain(id: number): { root: number; depth: number } {
  let root = id;
  let depth = 0;
  const seen = new Set<number>([id]);
  for (let i = 0; i < 10; i++) {
    const r = db().prepare("SELECT ai_reason FROM projects WHERE id = ?").get(root) as { ai_reason: string | null } | undefined;
    const parent = seriesParentOf(r?.ai_reason);
    if (parent === null || seen.has(parent) || !db().prepare("SELECT 1 FROM projects WHERE id = ?").get(parent)) break;
    seen.add(parent);
    root = parent;
    depth++;
  }
  return { root, depth };
}
// 今日までの、いちばん多い日の訪問
const peakOf = (id: number, today: string): number =>
  (db().prepare("SELECT MAX(v) FROM (SELECT SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' AND day <= ? GROUP BY day)").pluck().get(id, today) as number | null) ?? 0;
// 当たりの教訓（育てる段階に入るときに、なぜ当たったかを書かせている。loop.ts の continueHit）
// 元の当たりと、その作品の両方の新しいものを、作品の番号を添えて渡す（片方だけにしない。PR #444 の ai-review の指摘）
const hitLesson = (ids: number[]): string | null => {
  const lines = [...new Set(ids)].flatMap((id) => {
    const t = db().prepare("SELECT interpretation FROM lessons WHERE project_id = ? AND interpretation IS NOT NULL ORDER BY id DESC LIMIT 1").pluck().get(id) as string | undefined;
    return t ? [`#${id}: ${t}`] : [];
  });
  return lines.length ? lines.join(" / ") : null;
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
    // 元を入れて何作目か（元の当たりは 0）。いちばん多い日の下限（SERIES_PEAK_MIN）は、元の当たりにだけ当てる
    // （シリーズは、シェアで当たりになって訪問が100人に届かなくても、元の当たりの3割に届いたかを見て区切る。PR #444 の ai-review の指摘）
    const { root, depth } = seriesChain(h.id);
    if (depth === 0 && top.v < SERIES_PEAK_MIN) continue;
    // 見る日（今日の前の SERIES_RECENT_DAYS 日）が、すべていちばん多い日より後のときだけ見る
    const from = addDays(today, -SERIES_RECENT_DAYS);
    if (from <= top.day) continue;
    const byDay = new Map(days.map((d) => [d.day, d.v]));
    let sum = 0;
    for (let i = 1; i <= SERIES_RECENT_DAYS; i++) sum += byDay.get(addDays(today, -i)) ?? 0;
    // 丸める前の合計で比べる（丸めは表示だけ。PR #440 の ai-review の指摘）
    if (sum > top.v * SERIES_DROP_RATE * SERIES_RECENT_DAYS) continue;
    const recent = Math.round(sum / SERIES_RECENT_DAYS);
    // シリーズの区切り: 元を入れて SERIES_MAX_WORKS 作目、または元の当たりより伸びなかったシリーズなら、学んだ新作に切り替える
    let kind: SeriesDue["kind"] = "series";
    let why: string | undefined;
    // 打ち切ったシリーズ（当たらなかったもの。教訓の材料にも入れる。PR #444 の ai-review の指摘）
    let flopId: number | null = null;
    if (depth + 1 >= SERIES_MAX_WORKS) {
      kind = "learn";
      why = `元の当たり #${root} から数えて${depth + 1}作目で、シリーズは${SERIES_MAX_WORKS}作まで`;
    } else if (depth >= 1) {
      const rootPeak = peakOf(root, today);
      if (top.v < rootPeak * SERIES_WEAK_RATE) {
        kind = "learn";
        why = `シリーズのいちばん多い日（訪問${top.v}人）が、元の当たり #${root}（${rootPeak}人）の${Math.round(SERIES_WEAK_RATE * 100)}%に届かなかった`;
      }
    }
    if (kind === "series") {
      // いちばん多い日のあとに作った、この当たりのシリーズ
      const kids = (db().prepare(`SELECT id, ai_reason, published_at, spread_hit FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED} AND date(${MADE_AT}, '+9 hours') > ?`).all(h.id, top.day) as
        { id: number; ai_reason: string | null; published_at: string | null; spread_hit: number | null }[]).filter((p) => seriesParentOf(p.ai_reason) === h.id);
      if (kids.length) {
        // 作ったシリーズが当たらずに、公開から SERIES_OBSERVE_DAYS 日たっても元の当たりの3割に届かなければ、区切って学んだ新作を頼む（当たったシリーズは、自分が落ちたときに見る）
        const rootPeak = peakOf(root, today);
        const observed = (k: { published_at: string | null }) => !!k.published_at && Date.parse(`${k.published_at.replace(" ", "T")}Z`) <= Date.now() - SERIES_OBSERVE_DAYS * 86_400_000;
        const flop = kids.find((k) => k.spread_hit !== 1 && observed(k) && peakOf(k.id, today) < rootPeak * SERIES_WEAK_RATE);
        if (!flop) continue;
        kind = "learn";
        flopId = flop.id;
        why = `シリーズ #${flop.id} が、公開から${SERIES_OBSERVE_DAYS}日たっても、いちばん多い日の訪問${peakOf(flop.id, today)}人で、元の当たり #${root}（${rootPeak}人）の${Math.round(SERIES_WEAK_RATE * 100)}%に届かなかった`;
      }
    }
    // 学んだ新作を作ったかは、日付で絞らずに見る（作ったあとに、この作品がまた伸びて落ちても、もう一度は頼まない。PR #444 の ai-review の指摘）
    if (kind === "learn" && (db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED}`).all(h.id) as { ai_reason: string | null }[]).some((p) => learnedFromOf(p.ai_reason) === h.id)) continue;
    out.push({ id: h.id, title: h.title, peak: top.v, peakDay: top.day, recent, kind, ...(kind === "learn" ? { why, lesson: hitLesson([...(flopId ? [flopId] : []), h.id, root]) } : {}) });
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
  const series = due.filter((d) => d.kind === "series");
  const learn = due.filter((d) => d.kind === "learn");
  const a = series.length
    ? `\n\n当たりの作品の訪問が落ちてきた（12/15 に運営者が決めた。当たりは、落ちてきたら同じ遊びで題材を変えたシリーズを出して引き継ぐ）:\n${series.map((d) => `- ${dueLine(d)}`).join("\n")}\n「広がる」の案のうち1件は、この作品と同じ遊びで題材を変えたシリーズにする（例: 野球の三塁手なら、外野手のフライ。reason の最初に「#番号 のシリーズ」と書く。題材も同じ言い換えは出さない）。このシリーズは、「広がる」の集客中の上限とは別に、当たり1件につき1件だけ作れる`
    : "";
  const b = learn.length
    ? `\n\n当たりのシリーズを区切った（12/15 に運営者が決めた。同じ遊びの題材替えばかりでは飽きられるため、シリーズは元を入れて${SERIES_MAX_WORKS}作まで・伸びなくなったら打ち切る）:\n${learn.map((d) => `- ${dueLine(d)}。区切った理由: ${d.why}${d.lesson ? `\n  なぜ当たったか（教訓）: ${d.lesson}` : ""}`).join("\n")}\n「広がる」の案のうち1件は、この当たりがなぜ当たったか（教訓）を使い、遊び方（何を、どう操作して、どんな形の結果が出るか）を変えた新作にする（reason の最初に「#番号 から学んだ」と書き、何を学んで何を変えたかを続ける。同じ遊びで題材を替えただけのシリーズにはしない）。この新作は、ふつうの枠で作る`
    : "";
  return a + b;
}

// 朝会に渡す
export function seriesDuePlanText(due: readonly SeriesDue[]): string {
  const series = due.filter((d) => d.kind === "series");
  const learn = due.filter((d) => d.kind === "learn");
  return [
    series.length ? `当たりの作品の訪問が落ちてきた（同じ遊びで題材を変えたシリーズを、次のアイデア出しで1件作る。「広がる」の集客中の上限とは別に作れる）: ${series.map(dueLine).join(" / ")}` : "",
    learn.length ? `当たりのシリーズを区切った（次のアイデア出しで、なぜ当たったかを使い、遊び方を変えた新作を1件作る。ふつうの枠で作る）: ${learn.map((d) => `${dueLine(d)}・${d.why}`).join(" / ")}` : "",
  ].filter(Boolean).join("\n");
}

// そのシリーズの案を作ってはいけない理由（なければ null）。特別枠かどうかに関係なく、ふつうの枠でも止める（PR #444 の ai-review の指摘）
// - 元を入れて SERIES_MAX_WORKS 作を超える（区切った作品のシリーズ）
// - その作品のシリーズを打ち切り、学んだ新作を頼んでいる
export function seriesRefusal(reason: string | null | undefined, today: string): string | null {
  const parent = seriesParentOf(reason);
  if (parent === null) return null;
  const { root, depth } = seriesChain(parent);
  if (depth + 2 > SERIES_MAX_WORKS) return `元の当たり #${root} のシリーズは、元を入れて${SERIES_MAX_WORKS}作までのため`;
  if (seriesDue(today).some((d) => d.id === parent && d.kind === "learn")) return `#${parent} のシリーズは打ち切り、学んだ新作を頼んでいるため`;
  return null;
}

// シリーズに宣伝を渡したか（12/15 に運営者が決めた。その当たりのシリーズが公開されたら、元の当たりの自動の宣伝は止める。ページは公開したまま）
// シリーズは、当たりの訪問が落ちてきたときにだけ作るので、公開されたら、人を呼ぶ役はシリーズに移す
export function seriesTookOver(projectId: number): number | null {
  const rows = db().prepare(
    `SELECT id, ai_reason FROM projects WHERE demo = 0 AND ${DECIDED} AND id != ? AND public_version IS NOT NULL AND stage NOT IN ('killed', 'rejected')`,
  ).all(projectId) as { id: number; ai_reason: string | null }[];
  return rows.find((r) => seriesParentOf(r.ai_reason) === projectId)?.id ?? null;
}
