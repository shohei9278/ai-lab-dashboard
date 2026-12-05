// 予約公開（12/2 に運営者が決めた）: 案件を初めて公開するとき、決めた時刻まで「作成」のまま待ち、5分ごとの見回りが公開する
// - 運営者が公開を承認するときに時刻を決める・全自動の公開では AI が時刻を決める（設定の autoPublishTiming。オフならすぐ公開）
// - 公開した直後の宣伝の投稿は、投稿してよい時間（日本時間の8〜22時）だけ（提案箱 #143。#85 が 23:58 に公開され、夜中に投稿が出た）
// ここは時刻の計算だけ（AIもDBも使わない）。予約・公開は loop.ts の schedulePublish・publishScheduledDue

// 投稿・AIが決める公開の時刻の範囲（日本時間の時）
export const PUBLISH_HOURS = { from: 8, to: 22 } as const;
// AI が決めてよい公開の時刻の先（今から）
export const AI_PUBLISH_MAX_HOURS = 48;
// 運営者が予約してよい先（今から）
export const HUMAN_PUBLISH_MAX_DAYS = 14;
// これより近い予約は、予約せずにすぐ公開する（見回りが5分ごとなので）
export const PUBLISH_NOW_WITHIN_MS = 10 * 60_000;

const JST_MS = 9 * 3_600_000;
// 日本時間の時（0〜23）
export const jstHourAt = (ms: number) => new Date(ms + JST_MS).getUTCHours();
export const inPublishHours = (ms: number) => {
  const h = jstHourAt(ms);
  return h >= PUBLISH_HOURS.from && h < PUBLISH_HOURS.to;
};
// 次に投稿してよい時刻（今が8〜22時なら今。夜なら次の朝8時）
export function nextPublishWindow(ms: number): number {
  if (inPublishHours(ms)) return ms;
  const d = new Date(ms + JST_MS);
  const morning = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), PUBLISH_HOURS.from) - JST_MS;
  return d.getUTCHours() < PUBLISH_HOURS.from ? morning : morning + 86_400_000;
}
// DB に入れる形（UTC の "YYYY-MM-DD HH:MM:SS"。datetime('now') と比べられる）
export const toDbTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
export const fromDbTime = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

// 日本時間の "YYYY-MM-DD HH:MM"（または "YYYY-MM-DDTHH:MM"）を読む。読めなければ null
export function parseJstTime(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi) - JST_MS;
  // 2月30日のような日付は、Date が翌月に繰り越すので、読み直して同じかを見る
  const back = new Date(ms + JST_MS);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? ms : null;
}
export const jstLabel = (ms: number) => {
  const d = new Date(ms + JST_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

// 運営者が承認するときに決めた時刻を確かめる。予約する時刻（ms）か、すぐ公開（"now"）か、理由つきの誤り
export function checkHumanPublishAt(v: unknown, now = Date.now()): { at: number } | { now: true } | { error: string } {
  // 文字以外・長すぎる値は、切らずに断る（切ると、うしろに余計な文字がある値が通るため。PR #285 の ai-review の指摘）
  if (typeof v !== "string" || v.length > 20) return { error: "公開の時刻が読めません（日本時間の 2026-12-03 19:00 の形）" };
  const at = parseJstTime(v);
  if (at === null) return { error: "公開の時刻が読めません（日本時間の 2026-12-03 19:00 の形）" };
  // 過ぎた時刻は、少しでも断る（承認待ちのまま残す。PR #285 の ai-review の指摘）
  if (at < now) return { error: "公開の時刻が過ぎています" };
  if (at <= now + PUBLISH_NOW_WITHIN_MS) return { now: true };
  if (at > now + HUMAN_PUBLISH_MAX_DAYS * 86_400_000) return { error: `公開の時刻は${HUMAN_PUBLISH_MAX_DAYS}日以内にしてください` };
  return { at };
}

// AI が決めた時刻を、決まりに合わせる（8〜22時・48時間以内。読めない・外れたときは、次に投稿してよい時刻）
// 返す at が今から10分以内なら、すぐ公開する
export function fitAiPublishAt(when: unknown, now = Date.now()): { at: number; adjusted: string | null } {
  const fallback = nextPublishWindow(now);
  if (when === "now") return inPublishHours(now) ? { at: now, adjusted: null } : { at: fallback, adjusted: "今は投稿してよい時間の外なので、次の朝8時にした" };
  const at = parseJstTime(when);
  if (at === null) return { at: fallback, adjusted: "時刻が読めなかったので、次に投稿してよい時刻にした" };
  if (at < now) return { at: fallback, adjusted: "過ぎた時刻だったので、次に投稿してよい時刻にした" };
  if (at > now + AI_PUBLISH_MAX_HOURS * 3_600_000) return { at: fallback, adjusted: `${AI_PUBLISH_MAX_HOURS}時間より先だったので、次に投稿してよい時刻にした` };
  if (!inPublishHours(at)) {
    // 次の朝に合わせた結果が48時間より先になるなら、今から見て次に投稿してよい時刻にする（PR #285 の ai-review の指摘）
    const morning = nextPublishWindow(at);
    return morning <= now + AI_PUBLISH_MAX_HOURS * 3_600_000
      ? { at: morning, adjusted: "投稿してよい時間（8〜22時）の外だったので、次の朝8時にした" }
      : { at: fallback, adjusted: `投稿してよい時間の外で、次の朝だと${AI_PUBLISH_MAX_HOURS}時間より先になるので、次に投稿してよい時刻にした` };
  }
  return { at, adjusted: null };
}

// 計画の投稿の前後、この分だけは公開しない（公開した直後に各場所へ宣伝を1件ずつ出すので、計画の投稿と重ねない。12/5 に運営者が決めた）
export const PUBLISH_POST_GAP_MIN = 60;

// 公開の時刻（want）に近い、計画の投稿の前後 gapMs に入らない時刻を、今から AI_PUBLISH_MAX_HOURS 時間以内・投稿してよい時間の中で、15分刻みで探す。なければ null
// （あとにずらすと48時間の上限を超えるとき、上限の中の別の枠を選ぶため。PR #316 の ai-review の指摘）
export function nearestFreePublishTime(want: number, posts: number[], now: number, gapMs = PUBLISH_POST_GAP_MIN * 60_000): number | null {
  const step = 15 * 60_000;
  const start = Math.ceil(now / step) * step;
  const end = now + AI_PUBLISH_MAX_HOURS * 3_600_000;
  let best: number | null = null;
  for (let t = start; t <= end; t += step) {
    if (!inPublishHours(t) || posts.some((p) => Math.abs(t - p) < gapMs)) continue;
    if (best === null || Math.abs(t - want) < Math.abs(best - want)) best = t;
  }
  return best;
}

// 公開の時刻を、計画の投稿（posts。それぞれの時刻）の前後 gapMs から外す。重なったら、その投稿の gapMs あとにずらし、
// 投稿してよい時間の外になったら次の朝8時にする（ずらした先でまた重なれば、くり返す）。ずらさなかったら null
export function avoidPlannedPosts(at: number, posts: number[], gapMs = PUBLISH_POST_GAP_MIN * 60_000): { at: number; moved: number | null } {
  let t = at;
  let moved: number | null = null;
  for (let i = 0; i < 50; i++) {
    const hit = posts.filter((p) => Math.abs(t - p) < gapMs).sort((a, b) => b - a)[0];
    if (hit === undefined) return { at: t, moved };
    moved = hit;
    t = hit + gapMs;
    if (!inPublishHours(t)) t = nextPublishWindow(t);
  }
  return { at: t, moved };
}

// 計画の投稿の予定（その日の "HH:MM"）を、公開の予約（publishes）の前後 gapMs から外す。重なったら、その公開の gapMs あとにずらす
// ずらした先が同じ日の投稿してよい時間を過ぎたら null（予定から外す）。ずらさなかったら moved は false（12/5 に運営者が決めた）
export function shiftPostAroundPublishes(day: string, hm: string, publishes: number[], gapMs = PUBLISH_POST_GAP_MIN * 60_000): { hm: string | null; moved: boolean } {
  let t = parseJstTime(`${day} ${hm}`);
  if (t === null) return { hm, moved: false };
  let moved = false;
  for (let i = 0; i < 50; i++) {
    const hit = publishes.filter((p) => Math.abs(t! - p) < gapMs).sort((a, b) => b - a)[0];
    if (hit === undefined) break;
    t = hit + gapMs;
    moved = true;
  }
  if (!moved) return { hm, moved };
  const d = new Date(t + JST_MS);
  const sameDay = d.toISOString().slice(0, 10) === day;
  if (!sameDay || !inPublishHours(t)) return { hm: null, moved };
  return { hm: `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`, moved };
}
