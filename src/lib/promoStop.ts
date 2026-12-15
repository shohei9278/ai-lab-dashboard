import crypto from "node:crypto";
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

// 宣伝として数える、AIの宣伝の投稿の条件（止める判定・戻す判定・観測の1件の判定で同じにする。PR #425 のレビューの指摘）
// 宣伝の投稿の成績と同じ数え方。URL のない「出した」行（Buffer の時間切れなど）と、お試しの案件は入れない
const AI_PROMO = "s.status = 'posted' AND s.author = 'ai' AND s.post_url IS NOT NULL AND p.demo = 0";

function addUp<T extends { platform: string; kind: string; aim: string | null }>(rows: T[], each: (row: { platform: string; type: ProjectType; n: number; visits: number }, r: T) => void) {
  const m = new Map<string, { platform: string; type: ProjectType; n: number; visits: number }>();
  for (const r of rows) {
    const type = projectType(r);
    const k = comboKey(r.platform, type);
    const row = m.get(k) ?? { platform: r.platform, type, n: 0, visits: 0 };
    each(row, r);
    m.set(k, row);
  }
  return m;
}

// 止める判定に使う、直近14日の場所×案件の型ごとのAIの宣伝の投稿の数・訪問（投稿日で数える）
function recent(): Map<string, { platform: string; type: ProjectType; n: number; visits: number }> {
  const rows = db().prepare(
    `SELECT s.platform, p.kind, p.aim, COUNT(*) AS n, COALESCE(SUM(s.visits), 0) AS visits
     FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE ${AI_PROMO} AND s.posted_at >= datetime('now', ?)
     GROUP BY s.platform, p.kind, p.aim`,
  ).all(`-${PROMO_STOP_DAYS} days`) as { platform: string; kind: string; aim: string | null; n: number; visits: number }[];
  return addUp(rows, (row, r) => {
    row.n += r.n;
    row.visits += r.visits;
  });
}

// 直近14日に、AIの宣伝の投稿から登録・利用が出た場所×案件の型（成果が出た日で数える。元の宣伝の投稿日は問わない。PR #425 のレビューの指摘）
// 成果の日（last_conversion_day。日本時間）は、訪問と成果を取り込むときに入る（sns.ts の attributePosts）。まだ入っていない行は、今までどおり投稿日で見る
function converted(): Set<string> {
  const rows = db().prepare(
    `SELECT DISTINCT s.platform, p.kind, p.aim FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE ${AI_PROMO} AND s.conversions > 0
       AND (s.last_conversion_day >= date('now', '+9 hours', ?) OR (s.last_conversion_day IS NULL AND s.posted_at >= datetime('now', ?)))`,
  ).all(`-${PROMO_STOP_DAYS} days`, `-${PROMO_STOP_DAYS} days`) as { platform: string; kind: string; aim: string | null }[];
  return new Set(rows.map((r) => comboKey(r.platform, projectType(r))));
}

// 今止めている組（呼ぶたびに数字を見て、止める・戻すを決め直す。変わったときだけ書き、経過に残す）
export function promoStops(): PromoStop[] {
  const prev = saved();
  const next: Record<string, PromoStop> = {};
  let changed = false;
  const now = recent();
  const conv = converted();
  for (const [k, r] of now) {
    if (conv.has(k) || prev[k]) continue; // 登録・利用が出た組は止めない（止めていた組は下で見る）
    if (r.n >= PROMO_STOP_MIN_POSTS) {
      next[k] = { platform: r.platform, type: r.type, since: new Date().toISOString(), posts: r.n, visits: r.visits };
      changed = true;
      logEvent(null, "system", "promo-stop", `${comboLabel(r.platform, r.type)}の自動の宣伝を止めました（直近${PROMO_STOP_DAYS}日で投稿${r.n}件・訪問${r.visits}人・登録・利用0。観測のため直近${PROMO_STOP_OBSERVE_DAYS}日で1件だけ出します。提案箱 #228）`);
    }
  }
  // 止めていた組は、直近14日に登録・利用が出たら戻す（直近14日に投稿がなくても、止めたまま）
  for (const [k, s] of Object.entries(prev)) {
    if (!conv.has(k)) {
      next[k] = s;
      continue;
    }
    changed = true;
    logEvent(null, "system", "promo-stop", `${comboLabel(s.platform, s.type)}で登録・利用が出たので、自動の宣伝を止めるのをやめ、元の配分に戻しました（提案箱 #228）`);
  }
  if (changed) save(next);
  return Object.values(next);
}

// 観測の1件の予約（送っている間に、ほかの経路が同じ組の観測の1件を使わないように。PR #425 のレビューの指摘）
// 予約ごとに識別子（token）を発行し、確定・取り消しはその識別子で行う（予約できなかった呼び出しが、ほかの呼び出しの予約を消さないように）
// 予約は、送れて URL が分かったと確定するか、送らなかったと分かるまで、7日の間、観測の1件に数える
// （送れたあと投稿の結果を書けず、確定もできなかったときに、実際には出ているのに枠が空かないように。途中で止まった予約も、7日で切れる）

// その組の、直近7日に使った観測の数（AIの宣伝の投稿と、送っている途中・結果の分からない・URL の分からない投稿の予約）
function observedRecently(platform: string, type: ProjectType): number {
  const rows = db().prepare(
    `SELECT p.kind, p.aim FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.platform = ? AND ${AI_PROMO} AND s.posted_at >= datetime('now', ?)`,
  ).all(platform, `-${PROMO_STOP_OBSERVE_DAYS} days`) as { kind: string; aim: string | null }[];
  const held = db().prepare(
    "SELECT COUNT(*) FROM promo_observe_holds WHERE platform = ? AND type = ? AND created_at >= datetime('now', ?)",
  ).pluck().get(platform, type, `-${PROMO_STOP_OBSERVE_DAYS} days`) as number;
  return rows.filter((r) => projectType(r) === type).length + held;
}

// 自動の宣伝を送る直前に呼ぶ。止めている組なら、観測の1件を予約する（空きの確かめと予約を1つのまとまりで行う）
// "free" = 止めていない組（予約は要らない）・"held" = 予約した（token で確定・取り消しする）・"full" = 観測の1件をもう使っている（送らない）
export type ObserveHold = { state: "free" | "full"; token: null } | { state: "held"; token: string };
export function reserveObserve(platform: string, projectId: number, postId: number): ObserveHold {
  const conn = db();
  return conn.transaction((): ObserveHold => {
    const p = conn.prepare("SELECT kind, aim FROM projects WHERE id = ?").get(projectId) as { kind: string; aim: string | null } | undefined;
    if (!p) return { state: "free", token: null };
    const type = projectType(p);
    if (!promoStops().some((x) => x.platform === platform && x.type === type)) return { state: "free", token: null };
    conn.prepare("DELETE FROM promo_observe_holds WHERE created_at < datetime('now', ?)").run(`-${PROMO_STOP_OBSERVE_DAYS} days`);
    if (observedRecently(platform, type) >= 1) return { state: "full", token: null };
    const token = crypto.randomUUID();
    conn.prepare("INSERT INTO promo_observe_holds (token, post_id, platform, type, used, created_at) VALUES (?, ?, ?, ?, 0, datetime('now'))").run(token, postId, platform, type);
    return { state: "held", token };
  })();
}

// 送り終えたら、予約した呼び出しだけが、その予約の token で呼ぶ
// 送れて URL が分かれば、その投稿が観測の1件として数えられるので予約を消す。URL が分からなければ、予約を「送れた」として7日残す。送らなかったら予約を外す
export function settleObserve(token: string, sent: boolean, url: string | null) {
  if (sent && !url) db().prepare("UPDATE promo_observe_holds SET used = 1, created_at = datetime('now') WHERE token = ?").run(token);
  else db().prepare("DELETE FROM promo_observe_holds WHERE token = ?").run(token);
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
