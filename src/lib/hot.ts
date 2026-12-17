import { db } from "./db";
import { jstDay } from "./sns";
import { logEvent } from "./loop";

// 当たりの兆し（運営者が決めた）: 昨日（日本時間）、普段より訪問か利用が跳ねた公開中の案件
// 見つけた日の朝会は、新しい案件づくりを休み、その案件に集中する（宣伝の切り口を変える・ツールの直し）。
// 次のアイデア出しには、最近跳ねた案件の派生（同じ仕組みを別の対象者に・同じ対象者の別の困りごと）を候補として渡す。
// 訪問が少ない今は数字の揺れが大きいので、下限（訪問10人・利用3人）と、普段の3倍の両方を満たしたときだけにする。
// 普段 = 昨日より前の7日のうち、公開していた日の1日あたり。公開していた日が3日に満たない案件は、比べられないので見ない
export const HOT_MIN_VISITS = 10;
export const HOT_MIN_CONVERSIONS = 3;
export const HOT_RATIO = 3;
const BASE_DAYS = 7;
const BASE_MIN_DAYS = 3;
const HOT_MAX = 2;

export type HotProject = { id: number; title: string; visits: number; conversions: number; baseVisits: number; baseConversions: number; why: string };
// 公開サイトの中（ほかの作品から回ってきた訪問）が昨日の人数の半分以上で、兆しにしなかった案件（提案箱 #237）
export type RoamingProject = { id: number; title: string; site: number; total: number };

const dayOf = (now: number, back: number) => jstDay(new Date(now - back * 86_400_000));
const round1 = (n: number) => Math.round(n * 10) / 10;

export function hotProjects(now = Date.now()): HotProject[] {
  return hotScan(now).hot;
}

// 流入元の記録（lp_channel_days）が、見る日すべてにある案件は、公開サイトの中（'site'）を除いた人数・利用で数える（提案箱 #237）。
// 1つの作品が跳ねた日に、そこからの回遊で、ほかの作品まで兆しにしないため。記録が欠ける日（訪問か登録があるのに流入元の記録がない日）が
// 1日でもあれば、伸びの比較は metrics の訪問・登録で数える（funnel.ts の missingChannelDays と同じ考え。欠けた分を0人として比べないため）。
// 訪問が0人で登録だけの日も欠けに数える（PR #460 のレビューの指摘）。
// ただし、昨日の流入元の記録で半分以上が公開サイトの中と分かる案件は、普段の記録の欠けに関わらず兆しにしない。昨日の記録がなければ割合は分からないので、metrics で見る
export function hotScan(now = Date.now()): { hot: HotProject[]; roaming: RoamingProject[] } {
  const yesterday = dayOf(now, 1);
  const from = dayOf(now, 1 + BASE_DAYS);
  const to = dayOf(now, 2);
  const rows = db().prepare("SELECT id, title, published_at FROM projects WHERE stage = 'live' AND demo = 0 AND public_slug IS NOT NULL ORDER BY id").all() as { id: number; title: string; published_at: string | null }[];
  const sum = db().prepare("SELECT COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(signups), 0) AS c FROM metrics WHERE project_id = ? AND day >= ? AND day <= ? AND source != 'simulated'");
  const missing = db().prepare(
    `SELECT COUNT(*) AS n FROM (SELECT day FROM metrics WHERE project_id = ? AND source != 'simulated' AND day >= ? AND day <= ? GROUP BY day HAVING SUM(visits) + SUM(signups) > 0) m
     WHERE NOT EXISTS (SELECT 1 FROM lp_channel_days d WHERE d.project_id = ? AND d.day = m.day)`,
  );
  const ch = db().prepare(
    `SELECT COALESCE(SUM(CASE WHEN channel != 'site' THEN visitors ELSE 0 END), 0) AS v, COALESCE(SUM(CASE WHEN channel != 'site' THEN conv ELSE 0 END), 0) AS c,
            COALESCE(SUM(CASE WHEN channel = 'site' THEN visitors ELSE 0 END), 0) AS sv, COALESCE(SUM(conv), 0) AS tc
     FROM lp_channel_days WHERE project_id = ? AND day >= ? AND day <= ?`,
  );
  const hasDay = db().prepare("SELECT 1 FROM lp_channel_days WHERE project_id = ? AND day = ? LIMIT 1");
  const hot: (HotProject & { ratio: number })[] = [];
  const roaming: RoamingProject[] = [];
  for (const p of rows) {
    if (!p.published_at) continue;
    // 普段に数える日は、公開した日の翌日から（公開した日は途中からなので数えない）
    const pubDay = jstDay(new Date(Date.parse(`${p.published_at.replace(" ", "T")}Z`)));
    const start = pubDay >= from ? dayOf(Date.parse(`${pubDay}T12:00:00+09:00`), -1) : from;
    if (start > to) continue;
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
    if (days < BASE_MIN_DAYS) continue;
    // 昨日の流入元の記録は、訪問が0人の日（登録だけの日）でも、行があるかを別に確かめる。なければ metrics で比べる（PR #460 のレビューの指摘）
    const byChannel = !!hasDay.get(p.id, yesterday) && (missing.get(p.id, start, to, p.id) as { n: number }).n === 0;
    const check = (y: { v: number; c: number }, b: { v: number; c: number }) => {
      const baseV = b.v / days;
      const baseC = b.c / days;
      const rv = y.v / Math.max(baseV, 1);
      const rc = y.c / Math.max(baseC, 1);
      const byVisits = y.v >= HOT_MIN_VISITS && rv >= HOT_RATIO;
      const byConv = y.c >= HOT_MIN_CONVERSIONS && rc >= HOT_RATIO;
      return { baseV, baseC, rv, rc, byVisits, byConv };
    };
    // 昨日の回遊の割合は、普段の記録がそろっているかに関わらず、昨日の流入元の記録があれば見る（PR #460 のレビューの指摘）
    const yc = ch.get(p.id, yesterday, yesterday) as { v: number; c: number; sv: number; tc: number };
    const yTotal = yc.v + yc.sv;
    if (yc.sv > 0 && yc.sv * 2 >= yTotal) {
      // 昨日の人数の半分以上が公開サイトの中なら兆しにしない。公開サイトの中も含めた数で跳ねていたときだけ、朝会の材料に1行添える
      let all: ReturnType<typeof check>;
      if (byChannel) {
        const bc = ch.get(p.id, start, to) as { v: number; c: number; sv: number; tc: number };
        all = check({ v: yTotal, c: yc.tc }, { v: bc.v + bc.sv, c: bc.tc });
      } else {
        all = check(sum.get(p.id, yesterday, yesterday) as { v: number; c: number }, sum.get(p.id, start, to) as { v: number; c: number });
      }
      if (all.byVisits || all.byConv) roaming.push({ id: p.id, title: p.title, site: yc.sv, total: yTotal });
      continue;
    }
    let y: { v: number; c: number };
    let b: { v: number; c: number };
    let site = 0;
    if (byChannel) {
      const bc = ch.get(p.id, start, to) as { v: number; c: number; sv: number; tc: number };
      site = yc.sv;
      y = yc;
      b = bc;
    } else {
      // 普段の記録が欠けるので伸びは metrics で比べる（公開サイトの中も含んだ数。回遊が半分に満たないことは上で確かめた）
      y = sum.get(p.id, yesterday, yesterday) as { v: number; c: number };
      b = sum.get(p.id, start, to) as { v: number; c: number };
    }
    const { baseV, baseC, rv, rc, byVisits, byConv } = check(y, b);
    if (!byVisits && !byConv) continue;
    const why = [
      byVisits ? `訪問${y.v}人（普段は1日${round1(baseV)}人${site ? `。うち公開サイトの中${site}人は除いた` : ""}）` : "",
      byConv ? `利用・登録${y.c}人（普段は1日${round1(baseC)}人）` : "",
    ].filter(Boolean).join("・");
    hot.push({ id: p.id, title: p.title, visits: y.v, conversions: y.c, baseVisits: round1(baseV), baseConversions: round1(baseC), why: `昨日 ${why}`, ratio: Math.max(byVisits ? rv : 0, byConv ? rc : 0) });
  }
  return {
    hot: hot.sort((a, b) => b.ratio - a.ratio).slice(0, HOT_MAX).map((h) => ({ id: h.id, title: h.title, visits: h.visits, conversions: h.conversions, baseVisits: h.baseVisits, baseConversions: h.baseConversions, why: h.why })),
    roaming,
  };
}

// 見つけた案件を記録する（次のアイデア出しの hotIdeaHint が読む）。同じ日（日本時間）・同じ案件は1件だけ（計画を作り直しても増やさない）
export function recordHot(hot: HotProject[], day: string) {
  for (const h of hot) {
    if (db().prepare("SELECT 1 FROM events WHERE kind = 'hot-project' AND project_id = ? AND date(at, '+9 hours') = ?").get(h.id, day)) continue;
    logEvent(h.id, "system", "hot-project", `当たりの兆し（${h.why}）。今日は新しい案件づくりを休み、この案件に集中します`);
  }
}

// 朝会の材料
export function hotText(hot: HotProject[], roaming: RoamingProject[] = []): string {
  const note = roaming.length ? `\nほかの作品からの回遊で増えた（兆しには数えない）: ${roaming.map((r) => `#${r.id} 公開サイトの中${r.site}人／全体${r.total}人`).join("、")}` : "";
  if (!hot.length) return `当たりの兆し（昨日、普段より訪問か利用が跳ねた案件）: なし${note}`;
  return `当たりの兆し（昨日、普段より訪問か利用が跳ねた案件。今日は新しい案件づくりを休み、ここに集中する）:\n${hot.map((h) => `- #${h.id} ${h.title}: ${h.why}`).join("\n")}${note}`;
}

// 朝会の「新しい案件づくりを休む」理由
export const hotPauseReason = (hot: HotProject[]) =>
  `当たりの兆し（${hot.map((h) => `#${h.id} ${h.title}: ${h.why}`).join(" / ")}）。新しい案件づくりを休み、この案件に集中する`;

// アイデア出しの材料: 直近7日に跳ねた案件（朝会が見つけたときに events に残す）
export function hotIdeaHint(): string {
  const rows = db().prepare(
    `SELECT DISTINCT p.id, p.title, p.target FROM events e JOIN projects p ON p.id = e.project_id
     WHERE e.kind = 'hot-project' AND e.at >= datetime('now', '-7 days') AND p.demo = 0 ORDER BY e.id DESC LIMIT 3`,
  ).all() as { id: number; title: string; target: string }[];
  if (!rows.length) return "";
  return `\n\n最近、訪問や利用が普段より跳ねた案件（派生を考えてよい: 同じ仕組みを別の対象者に・同じ対象者の別の困りごとに。同じものの言い換えにはしない）:\n${rows.map((r) => `- #${r.id} ${r.title}（対象: ${r.target}）`).join("\n")}`;
}
