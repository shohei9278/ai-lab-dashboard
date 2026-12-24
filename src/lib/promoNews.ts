import { db, getSettings } from "./db";
import { addDays } from "./dayContext";

// 宣伝してよい「新しい話」があるか（宣伝は、新作を公開した日と、新しい話があるときだけにする）
// X の投稿の直近45日を見ると、大当たりはどれも作品の初投稿で、2件目以降のふだんの表示は40前後だった。話のないくり返しの宣伝は、ほとんど見られていなかった
// - launch: 初めて公開してから24時間以内（新作の日）
// - update: 大きめの更新を出してから24時間以内（hitUpdate.ts の hit-update-published）
// - surge: 人が急に増えた（今日か昨日の訪問が、その前の3日の平均の2倍以上で、30人以上）。比べる3日が、どれも公開した日の次の日以降のときだけ見る
// 公開したときの宣伝（sns.ts の postOnPublish）と、運営者が手で頼む宣伝は、ここで止めない
export type PromoNews = { kind: "launch" | "update" | "surge"; why: string };

export const NEWS_HOURS = 24;
export const SURGE_MIN_VISITS = 30;
export const SURGE_RATIO = 2;

const jstDayOf = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
const utcMs = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

// 1日ごとの訪問から、人が急に増えたか（今日か昨日が、その日の前の3日の平均の2倍以上で、30人以上）
// 平均は、比べる日ごとに、その日の前の3日で取る（今日を昨日の前の3日と比べると、増え続けている案件を急に増えたと見てしまう。PR #514 の ai-review の指摘）
// publishedDay: 公開した日（日本時間）。比べる3日に、公開した日かその前の日が入るときは、急に増えたとしない
// （公開の前は訪問0で、公開した日は数時間しかないので、公開2日目の自然な数が「急に増えた」になっていた。12/23 の #107 は、0・0・60人と比べて2日目の63人で宣伝が出た）
export function surgeOf(visits: (day: string) => number, today: string, publishedDay: string | null = null): { day: string; v: number; base: number } | null {
  for (const day of [today, addDays(today, -1)]) {
    if (publishedDay && addDays(day, -3) <= publishedDay) continue;
    const base = [1, 2, 3].reduce((a, i) => a + visits(addDays(day, -i)), 0) / 3;
    const v = visits(day);
    if (v >= SURGE_MIN_VISITS && v >= SURGE_RATIO * base) return { day, v, base };
  }
  return null;
}

// 設定の「宣伝は、作品を公開したときだけにする」がオンなら、新しい話があっても宣伝しない（公開したときの宣伝は sns.ts の postOnPublish・launchWithVideo で、ここは通らない。12/24 に運営者が決めた）
export const promoLaunchOnly = () => getSettings().promoLaunchOnly;
export const LAUNCH_ONLY = "宣伝は作品を公開したときだけにしているため見送り（設定の「宣伝は、作品を公開したときだけにする」）";
export function promoNews(projectId: number, now = Date.now()): PromoNews | null {
  if (promoLaunchOnly()) return null;
  const p = db().prepare("SELECT published_at FROM projects WHERE id = ?").get(projectId) as { published_at: string | null } | undefined;
  if (!p) return null;
  const since = now - NEWS_HOURS * 3_600_000;
  if (p.published_at && utcMs(p.published_at) >= since) return { kind: "launch", why: "新作を公開した日" };
  const upd = db().prepare("SELECT at FROM events WHERE project_id = ? AND kind = 'hit-update-published' ORDER BY id DESC LIMIT 1").get(projectId) as { at: string } | undefined;
  if (upd && utcMs(upd.at) >= since) return { kind: "update", why: "大きめの更新を出した" };
  const day = db().prepare("SELECT COALESCE(SUM(visits), 0) FROM metrics WHERE project_id = ? AND day = ? AND source != 'simulated'").pluck();
  const s = surgeOf((d) => Number(day.get(projectId, d)), jstDayOf(now), p.published_at ? jstDayOf(utcMs(p.published_at)) : null);
  if (s) return { kind: "surge", why: `人が急に増えた（${s.day.slice(5)} に訪問${s.v}人。その前の3日の平均${Math.round(s.base)}人）` };
  return null;
}

// 予定を見送るときの理由（計画の予定・決まった間隔の自動投稿で同じ文を使う）
export const NO_NEWS = "新しい話がないため見送り（宣伝は、新作を公開した日と、大きめの更新・人が急に増えたときだけ）";
