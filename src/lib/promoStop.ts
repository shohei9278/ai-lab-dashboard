import { PROJECT_TYPE_LABEL, projectType, type ProjectType } from "./aims";
import { db } from "./db";
import { logEvent } from "./loop";

// 利用0が続く「場所×案件の型」の自動の宣伝を止める（提案箱 #228）
// 宣伝先の配分の決まり（11/23。直近14日の利用数で決める）は、朝会のAIへの指示だけで、利用0の組にも宣伝が出続けていた
// （11/30〜12/13 で Threads×遊ぶツール 19件・利用0、Bluesky×遊ぶツール 11件・利用0）
// - 直近14日で、AIの宣伝の投稿が10件以上・登録・利用が0の組は、自動の宣伝を止める
// - 止めている間も、観測のため、その組へは直近7日で1件まで出してよい
// - 直近14日に登録・利用が1件でも出たら、止めるのをやめて元の配分に戻す
// 止めた組は設定の表に残す（止めると投稿が減って「10件以上」を満たさなくなり、すぐ戻ってしまうため）

export const PROMO_STOP_DAYS = 14;
export const PROMO_STOP_MIN_POSTS = 10;
export const PROMO_STOP_OBSERVE_DAYS = 7;
const KEY = "promoStops";
const PLATFORM_LABEL: Record<string, string> = { x: "X", threads: "Threads", bluesky: "Bluesky" };

export type PromoStop = { platform: string; type: ProjectType; since: string; posts: number; visits: number };

const comboKey = (platform: string, type: ProjectType) => `${platform}:${type}`;
export const comboLabel = (platform: string, type: ProjectType) => `${PLATFORM_LABEL[platform] ?? platform}×${PROJECT_TYPE_LABEL[type]}`;

function saved(): Record<string, PromoStop> {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined;
  try {
    return row ? (JSON.parse(row.value) as Record<string, PromoStop>) : {};
  } catch {
    return {};
  }
}

function save(all: Record<string, PromoStop>) {
  db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(KEY, JSON.stringify(all));
}

// 直近14日の、場所×案件の型ごとのAIの宣伝の投稿の数・訪問・登録と利用（宣伝の投稿の成績と同じ数え方。お試しの案件は入れない）
function recent(): Map<string, { platform: string; type: ProjectType; n: number; visits: number; conv: number }> {
  const rows = db().prepare(
    `SELECT s.platform, p.kind, p.aim, COUNT(*) AS n, COALESCE(SUM(s.visits), 0) AS visits, COALESCE(SUM(s.conversions), 0) AS conv
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND s.author = 'ai' AND s.post_url IS NOT NULL AND p.demo = 0 AND s.posted_at >= datetime('now', ?)
     GROUP BY s.platform, p.kind, p.aim`,
  ).all(`-${PROMO_STOP_DAYS} days`) as { platform: string; kind: string; aim: string | null; n: number; visits: number; conv: number }[];
  const m = new Map<string, { platform: string; type: ProjectType; n: number; visits: number; conv: number }>();
  for (const r of rows) {
    const type = projectType(r);
    const k = comboKey(r.platform, type);
    const row = m.get(k) ?? { platform: r.platform, type, n: 0, visits: 0, conv: 0 };
    row.n += r.n;
    row.visits += r.visits;
    row.conv += r.conv;
    m.set(k, row);
  }
  return m;
}

// 今止めている組（呼ぶたびに数字を見て、止める・戻すを決め直す。変わったときだけ書き、経過に残す）
export function promoStops(): PromoStop[] {
  const prev = saved();
  const next: Record<string, PromoStop> = {};
  let changed = false;
  const now = recent();
  for (const [k, r] of now) {
    if (r.conv > 0) continue; // 登録・利用が出た組は止めない（止めていたら戻す）
    if (prev[k]) {
      next[k] = prev[k];
    } else if (r.n >= PROMO_STOP_MIN_POSTS) {
      next[k] = { platform: r.platform, type: r.type, since: new Date().toISOString(), posts: r.n, visits: r.visits };
      changed = true;
      logEvent(null, "system", "promo-stop", `${comboLabel(r.platform, r.type)}の自動の宣伝を止めました（直近${PROMO_STOP_DAYS}日で投稿${r.n}件・訪問${r.visits}人・登録・利用0。観測のため直近${PROMO_STOP_OBSERVE_DAYS}日で1件だけ出します。提案箱 #228）`);
    }
  }
  // 止めていた組で、登録・利用が出た（または直近14日に投稿がなくなった）ものは戻す
  for (const [k, s] of Object.entries(prev)) {
    if (next[k]) continue;
    const r = now.get(k);
    if (!r) {
      next[k] = s; // 直近14日に投稿がないだけ（観測の投稿がまだ）なら、止めたままにする
      continue;
    }
    changed = true;
    logEvent(null, "system", "promo-stop", `${comboLabel(s.platform, s.type)}で登録・利用が出たので、自動の宣伝を止めるのをやめ、元の配分に戻しました（提案箱 #228）`);
  }
  if (changed) save(next);
  return Object.values(next);
}

// その組の、直近7日のAIの宣伝の投稿の数（観測の1件を使ったか）
function observedRecently(platform: string, type: ProjectType): number {
  const rows = db().prepare(
    `SELECT p.kind, p.aim FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.platform = ? AND s.status = 'posted' AND s.author = 'ai' AND p.demo = 0 AND s.posted_at >= datetime('now', ?)`,
  ).all(platform, `-${PROMO_STOP_OBSERVE_DAYS} days`) as { kind: string; aim: string | null }[];
  return rows.filter((r) => projectType(r) === type).length;
}

// この案件の、この場所への自動の宣伝を止めているか（止めている組で、観測の1件も直近7日で使ったとき）。止めていなければ null
export function promoStoppedFor(platform: string, projectId: number): PromoStop | null {
  const p = db().prepare("SELECT kind, aim FROM projects WHERE id = ?").get(projectId) as { kind: string; aim: string | null } | undefined;
  if (!p) return null;
  const type = projectType(p);
  const s = promoStops().find((x) => x.platform === platform && x.type === type);
  if (!s) return null;
  return observedRecently(platform, type) >= 1 ? s : null;
}

// 観測の1件がまだ使えるか（同じ計画に、同じ組の予定を何件も入れないため）
export function promoObserveLeft(platform: string, type: ProjectType): number {
  return observedRecently(platform, type) >= 1 ? 0 : 1;
}

// 朝会の材料に出す、止めている組と理由
export function promoStopsText(): string {
  const all = promoStops();
  if (!all.length) return "";
  return `利用0が続いて、自動の宣伝を止めている場所×案件の型（直近${PROMO_STOP_DAYS}日で宣伝${PROMO_STOP_MIN_POSTS}件以上・登録・利用0だった組。提案箱 #228。止めている間は、観測のため直近${PROMO_STOP_OBSERVE_DAYS}日で1件だけ出してよく、それを超える予定は外す。直近${PROMO_STOP_DAYS}日に登録・利用が1件でも出たら、元の配分に戻る）:
${all.map((s) => `- ${comboLabel(s.platform, s.type)}: ${s.since.slice(0, 10)}から止めている（止めたとき: 直近${PROMO_STOP_DAYS}日で投稿${s.posts}件・訪問${s.visits}人・登録・利用0）・観測の1件: ${promoObserveLeft(s.platform, s.type) ? "今週はまだ使っていない" : "今週はもう使った"}`).join("\n")}`;
}
