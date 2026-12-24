import { addDays } from "./dayContext";
import { db } from "./db";
import { surgeOf } from "./dormant";
import { SERIES_FALL_RATE } from "./hitSeries";
import { notifyHuman } from "./liveNotify";
import { jstToday, logEvent } from "./loop";

// 当たりの殿堂入り（docs/design-hall-of-fame.md。12/24 に運営者が決めた）
// 当たりの寿命は数日だった（12/24 に本番で見ると、#108 以外の6件は、山から3〜5日で山の1〜2%まで落ちていた）。
// 落ちた当たりにも、AI の判断・自動の改善・大きめの更新が動き続けて費用がかかり、大きめの更新を出しても訪問は戻らなかった（#86・#100・#102・#103）。
// そこで、落ちた当たりは「殿堂入り」にする: 公開と記録・当たりの印は残し、判断・改善・大きめの更新を止める（これらは集客中 live だけを見る）。
// また伸びたら、眠っている作品と同じ線で集客に戻す（dormant.ts の dormantSurges・loop.ts の reviveSurging）。AI は使わない

// 落ち始めてから、この日数たったら入れる（落ち始め = 山の日より後で、訪問が初めて山の SERIES_FALL_RATE 以下になった日。シリーズと同じ線）
export const HALL_FALL_DAYS = 7;
// 直近 HALL_RECENT_DAYS 日（今日を除く）の訪問の1日平均が、山のこの割合以下なら「戻っていない」
export const HALL_RATE = 0.05;
export const HALL_RECENT_DAYS = 3;
// 殿堂入りから集客に戻したあと、この日数はもう一度入れない（また伸びた日の次の日に、山と比べてすぐ戻されないように）
export const HALL_GRACE_DAYS = 7;

// 入れてよい当たり: 「広がる」のツールで、当たりの印か育てる段階。集客中で公開している。判断待ち（大きめの更新の開発待ち・差し替えの承認など）がない
const ELIGIBLE = `p.demo = 0 AND p.aim = 'spread' AND p.kind = 'tool' AND p.stage = 'live' AND p.public_slug IS NOT NULL
  AND (p.spread_hit = 1 OR p.growth_phase = 1)
  AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.project_id = p.id AND a.status = 'pending')`;

// recent: 直近 HALL_RECENT_DAYS 日の訪問（古い日から）。経過に残す（毎日低かったのか、持ち直していたのかが分かるように。PR #530 の ai-review の指摘）
export type HallCheck = { peak: number; peakDay: string; fallDay: string; recentAvg: number; recent: number[] };
// 日ごとの訪問は、取り込みのたびに公開からの全部の記録から作り直す（publish.ts の syncRealMetrics）ので、行のない日は0人。
// 取り込みに失敗した回は数字が古いままなので、殿堂入りの見回りは、その回の取り込みが通ったときだけ呼ぶ（scheduler.ts。PR #530 の ai-review の指摘）

// 日ごとの訪問（day → 人数）から、殿堂入りの条件を満たすか（満たさなければ null）。today は日本時間の今日
export function hallCheckOf(visits: Map<string, number>, today: string): HallCheck | null {
  const days = [...visits.entries()].filter(([d]) => d < today).sort(([a], [b]) => a.localeCompare(b));
  if (!days.length) return null;
  // 山: いちばん多い日（同じなら早い日）
  const [peakDay, peak] = days.reduce((a, b) => (b[1] > a[1] ? b : a));
  if (peak <= 0) return null;
  // 落ち始め: 山の日より後で、初めて山の半分以下になった日（記録のない日は0人）
  let fallDay: string | null = null;
  for (let d = addDays(peakDay, 1); d < today; d = addDays(d, 1)) {
    if ((visits.get(d) ?? 0) <= peak * SERIES_FALL_RATE) { fallDay = d; break; }
  }
  if (!fallDay || addDays(fallDay, HALL_FALL_DAYS) > today) return null;
  const recent = Array.from({ length: HALL_RECENT_DAYS }, (_, i) => visits.get(addDays(today, i - HALL_RECENT_DAYS)) ?? 0);
  const recentAvg = recent.reduce((a, b) => a + b, 0) / HALL_RECENT_DAYS;
  return recentAvg <= peak * HALL_RATE ? { peak, peakDay, fallDay, recentAvg: Math.round(recentAvg * 10) / 10, recent } : null;
}

// 殿堂入りにする当たり（AI は使わない）
export function hallDue(today = jstToday()): ({ id: number; title: string } & HallCheck)[] {
  const rows = db().prepare(`SELECT p.id, p.title FROM projects p WHERE ${ELIGIBLE} ORDER BY p.id`).all() as { id: number; title: string }[];
  const out: ({ id: number; title: string } & HallCheck)[] = [];
  for (const r of rows) {
    // 殿堂入りから戻して HALL_GRACE_DAYS 日の間は入れない
    const back = db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hall-return' AND date(at, '+9 hours') > ?").get(r.id, addDays(today, -HALL_GRACE_DAYS));
    if (back) continue;
    // 前の日に伸びている作品は入れない（入れても、次の見回りで同じ数字のまま集客に戻すことになるため）
    if (surgeOf(r.id, today)) continue;
    const visits = new Map((db().prepare("SELECT day, SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' GROUP BY day").all(r.id) as { day: string; v: number }[]).map((x) => [x.day, x.v]));
    const c = hallCheckOf(visits, today);
    if (c) out.push({ id: r.id, title: r.title, ...c });
  }
  return out;
}

// 落ちた当たりを殿堂入りにする（集客の数字を取り込んだあとの見回りで呼ぶ。入れたら運営者にまとめて知らせる）
export function runHallOfFame(today = jstToday()): number {
  const due = hallDue(today);
  const done: string[] = [];
  for (const d of due) {
    const why = `殿堂入りにしました: 訪問の山は ${d.peakDay.slice(5)} の${d.peak}人で、${d.fallDay.slice(5)} から落ち始めて${HALL_FALL_DAYS}日たち、直近${HALL_RECENT_DAYS}日は ${d.recent.join("・")}人で1日平均${d.recentAvg}人（山の${Math.round(HALL_RATE * 100)}%以下）。公開と記録・当たりの印は残し、AI の判断・自動の改善・大きめの更新を止めます。また伸びたら、自動で集客に戻します`;
    const n = db().transaction(() => {
      const r = db().prepare(`UPDATE projects SET stage = 'hall', hall_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND id IN (SELECT p.id FROM projects p WHERE ${ELIGIBLE})`).run(d.id).changes;
      if (r) logEvent(d.id, "system", "hall", why);
      return r;
    })();
    if (n) done.push(`#${d.id} ${d.title}`);
  }
  if (done.length) notifyHuman(`落ちた当たりを殿堂入りにしました（公開は残し、判断・改善・大きめの更新を止めます）: ${done.join("・")}`);
  return done.length;
}
