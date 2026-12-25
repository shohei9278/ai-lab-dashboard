import { db } from "./db";
import { addDays } from "./dayContext";

// 眠っている「広がる」の作品（集客をお休みにした・ページを公開のまま残して撤退した）にも、たまに宣伝を出し、伸びたら集客に戻す（12/16 に運営者が決めた）
// #86「のびろ、お餅」は、公開から5日で訪問20人だったが、毎日の X の投稿を続けて15日目に1日454人になった。
// 撤退・お休みにした作品の多くは、ほとんど届かないまま投稿が止まり、遅れて広がる機会がなかった
// 新しい作品の投稿を減らしすぎないよう、眠っている作品の枠は週2回（火曜・金曜）、その日の宣伝の予定のうち1件だけ

// 眠っている作品の枠で替えた宣伝の予定の理由の頭（plan.ts の swapDormant が付け、runTask が見分ける。提案箱 #246）
export const DORMANT_REASON = "眠っている作品の枠";
// 眠っている作品の枠の曜日（日本時間。0 = 日曜）
export const DORMANT_WEEKDAYS: readonly number[] = [2, 5];
// 伸びたとみなす: 前の日の訪問がこの人数以上で、その前の7日の1日平均の DORMANT_SURGE_RATE 倍以上
export const DORMANT_SURGE_MIN = 20;
export const DORMANT_SURGE_RATE = 5;

export const isDormantDay = (day: string): boolean => DORMANT_WEEKDAYS.includes(new Date(`${day}T00:00:00Z`).getUTCDay());

const DORMANT_WHERE = "p.demo = 0 AND p.aim = 'spread' AND p.public_slug IS NOT NULL AND COALESCE(p.human_review, '') != 'bad' AND p.sns_paused = 0 AND (p.stage = 'hold' OR (p.stage = 'killed' AND p.public_kept = 1))";

// 眠っている作品のうち、宣伝をいちばん長く出していないもの（なければ null）。allowed: その作品に宣伝を出してよいか（呼ぶ側の決まり）
export function dormantPick(allowed: (id: number) => boolean = () => true): { id: number; title: string } | null {
  const rows = db().prepare(
    `SELECT p.id, p.title, (SELECT MAX(posted_at) FROM sns_posts x WHERE x.project_id = p.id AND x.status = 'posted') AS last_post
     FROM projects p WHERE ${DORMANT_WHERE} ORDER BY last_post IS NOT NULL, last_post, p.id`,
  ).all() as { id: number; title: string; last_post: string | null }[];
  const r = rows.find((x) => allowed(x.id));
  return r ? { id: r.id, title: r.title } : null;
}

// 眠っている作品のうち、前の日に伸びたもの（today: 日本時間の今日）
export function dormantSurges(today: string): { id: number; stage: string; yesterday: number; avg: number }[] {
  const y = addDays(today, -1);
  const from = addDays(today, -8);
  // 殿堂入りの当たり（hallOfFame.ts）も、同じ線で見る（また伸びたら集客に戻す。宣伝の枠の dormantPick には入れない）
  const rows = db().prepare(`SELECT p.id, p.stage FROM projects p WHERE (${DORMANT_WHERE}) OR (p.stage = 'hall' AND p.demo = 0)`).all() as { id: number; stage: string }[];
  const out: { id: number; stage: string; yesterday: number; avg: number }[] = [];
  for (const r of rows) {
    const s = surgeOf(r.id, today, y, from);
    if (s) out.push({ id: r.id, stage: r.stage, ...s });
  }
  return out;
}
// 作品が前の日に伸びたか（前の日の訪問が DORMANT_SURGE_MIN 人以上で、その前の7日の1日平均の DORMANT_SURGE_RATE 倍以上）。伸びていなければ null
// 殿堂入りの見回り（hallOfFame.ts）も、伸びている作品を殿堂入りにしないために使う（入れた次の見回りで、同じ数字で戻さないように。PR #530 の ai-review の指摘）
export function surgeOf(id: number, today: string, y = addDays(today, -1), from = addDays(today, -8)): { yesterday: number; avg: number } | null {
  const yesterday = db().prepare("SELECT COALESCE(SUM(visits), 0) FROM metrics WHERE project_id = ? AND source != 'simulated' AND day = ?").pluck().get(id, y) as number;
  if (yesterday < DORMANT_SURGE_MIN) return null;
  const before = db().prepare("SELECT COALESCE(SUM(visits), 0) FROM metrics WHERE project_id = ? AND source != 'simulated' AND day >= ? AND day < ?").pluck().get(id, from, y) as number;
  const avg = before / 7;
  return yesterday >= Math.max(DORMANT_SURGE_MIN, avg * DORMANT_SURGE_RATE) ? { yesterday, avg: Math.round(avg * 10) / 10 } : null;
}
