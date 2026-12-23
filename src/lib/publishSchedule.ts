// 予約公開（12/2 に運営者が決めた）: 案件を初めて公開するとき、決めた時刻まで「作成」のまま待ち、5分ごとの見回りが公開する
// - 運営者が公開を承認するときに時刻を決める・全自動の公開では AI が時刻を決める（設定の autoPublishTiming。オフならすぐ公開）
// - 公開した直後の宣伝・当たった作品の更新のお知らせは、時刻にかかわらずその場で出す（12/20 に運営者が決めた。前は8〜22時だけで、夜中に承認した #102 の更新のお知らせが出なかった）
// ここは時刻の計算だけ（AIもDBも使わない）。予約・公開は loop.ts の schedulePublish・publishScheduledDue

// 計画の投稿の予定を置いてよい時間（日本時間の時。公開の予約とずらしたとき、その日のこの時間を過ぎたら予定から外す。shiftPostAroundPublishes）
export const PUBLISH_HOURS = { from: 8, to: 22 } as const;
// AI が決める初めての公開の時刻の範囲（日本時間の時）。人がよく見る夜に出す（12/16 に運営者が決めた。前は投稿してよい時間と同じ8〜22時で、次の作品は朝8時台に出やすかった）
// ふつうの作品の初めての公開・当たりの次の作品の公開（loop.ts の decidePublishTime・publishStep・publishScheduledDue）で使う。運営者が時刻を決めるときは使わない
export const AI_PUBLISH_HOURS = { from: 18, to: 22 } as const;
type Hours = { readonly from: number; readonly to: number };
// AI が決めてよい公開の時刻の先（今から）
export const AI_PUBLISH_MAX_HOURS = 48;
// 運営者が予約してよい先（今から）
export const HUMAN_PUBLISH_MAX_DAYS = 14;
// これより近い予約は、予約せずにすぐ公開する（見回りが5分ごとなので）
export const PUBLISH_NOW_WITHIN_MS = 10 * 60_000;

const JST_MS = 9 * 3_600_000;
// 日本時間の時（0〜23）
export const jstHourAt = (ms: number) => new Date(ms + JST_MS).getUTCHours();
const inHours = (ms: number, w: Hours) => {
  const h = jstHourAt(ms);
  return h >= w.from && h < w.to;
};
const nextWindow = (ms: number, w: Hours): number => {
  if (inHours(ms, w)) return ms;
  const d = new Date(ms + JST_MS);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), w.from) - JST_MS;
  return d.getUTCHours() < w.from ? start : start + 86_400_000;
};
export const inPublishHours = (ms: number) => inHours(ms, PUBLISH_HOURS);
// AI が決める公開の時間か・次にその時間になる時刻（今が18〜22時なら今。それ以外は次の18時）
export const inAiPublishHours = (ms: number) => inHours(ms, AI_PUBLISH_HOURS);
export const nextAiPublishWindow = (ms: number): number => nextWindow(ms, AI_PUBLISH_HOURS);
// その日（日本時間）の18時
const aiStartOn = (ms: number) => {
  const d = new Date(ms + JST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), AI_PUBLISH_HOURS.from) - JST_MS;
};
// その日（日本時間）の18〜22時の時刻: 18〜22時ならそのまま、ほかはその日の18時（22時を過ぎていても、次の日にしない。次の作品の7日目の予約。PR #449 の ai-review の指摘）
export const aiPublishTimeOnDay = (ms: number): number => (inAiPublishHours(ms) ? ms : aiStartOn(ms));
// 「広がる」の初めての公開は、毎日19時にそろえる（12/23 に運営者が決めた）。前は AI が18〜22時の中で決めるか、承認したときの時刻で、11時台〜22時台にばらけていた。
// 確かめ・直しの時間をとるため、作品は前の日までに作っておき、その日の17時より前に承認されたものだけを、その日の19時に出す（17時以降は、次の日の19時）
// 当たりのシリーズ（元が落ち始めた日・7日目）も、同じ19時に出す。時刻は AI に聞かない
export const SPREAD_PUBLISH_HOUR = 19;
export const SPREAD_CUTOFF_HOUR = 17;
// その日（日本時間）の19時
export const spreadTimeOnDay = (ms: number): number => {
  const d = new Date(ms + JST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SPREAD_PUBLISH_HOUR) - JST_MS;
};
// 今決まった「広がる」の初めての公開の時刻: 17時より前なら今日の19時、17時以降は次の日の19時
export const spreadPublishAt = (now: number): number => spreadTimeOnDay(jstHourAt(now) < SPREAD_CUTOFF_HOUR ? now : now + 86_400_000);
// その時刻の理由の文
export const spreadPublishWhy = (now: number): string =>
  `「広がる」の初めての公開は毎日${SPREAD_PUBLISH_HOUR}時にそろえる（${SPREAD_CUTOFF_HOUR}時より前に決まったものはその日、${SPREAD_CUTOFF_HOUR}時以降は次の日。${jstHourAt(now) < SPREAD_CUTOFF_HOUR ? "今は締め切りの前なので今日" : "今は締め切りを過ぎたので次の日"}）`;
// 「広がる」の在庫を足すアイデア出しをする時間の終わり（日本時間の時。毎朝の実行の時刻〜この時刻の前。翌日の19時に間に合わせるため。loop.ts の runSpreadStock）
export const SPREAD_STOCK_UNTIL_HOUR = 14;
// 在庫を足す時間（毎朝の実行の時刻から。"9〜14時" の形）。時間がない（毎朝の実行が14時以降）なら null
export const spreadStockHours = (dailyHour: number): string | null => dailyHour < SPREAD_STOCK_UNTIL_HOUR ? `${dailyHour}〜${SPREAD_STOCK_UNTIL_HOUR}時` : null;
// 在庫の足し方の案内（画面向けの言い方）。時間がないときは、足さないことだけを書く（PR #521 の ai-review の指摘）
export const spreadStockHowText = (dailyHour: number): string => {
  const h = spreadStockHours(dailyHour);
  return h ? `在庫が目安より少なければ、${h}に「広がる」だけのアイデア出しで足します` : `毎日の自動実行の時刻が${SPREAD_STOCK_UNTIL_HOUR}時以降なので、自動では足しません`;
};
// 今夜の18〜22時（もう22時を過ぎていれば、次の日の夜）。start〜end（end は含まない）
export function tonight(now: number): { start: number; end: number } {
  const start = aiStartOn(now);
  const end = start + (AI_PUBLISH_HOURS.to - AI_PUBLISH_HOURS.from) * 3_600_000;
  return now < end ? { start, end } : { start: start + 86_400_000, end: end + 86_400_000 };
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

// AI が決めた時刻を、決まりに合わせる（18〜22時・48時間以内。読めない・外れたときは、次の18〜22時）
// 返す at が今から10分以内なら、すぐ公開する
const AI_HOURS_LABEL = `${AI_PUBLISH_HOURS.from}〜${AI_PUBLISH_HOURS.to}時`;
export function fitAiPublishAt(when: unknown, now = Date.now()): { at: number; adjusted: string | null } {
  const fallback = nextAiPublishWindow(now);
  if (when === "now") return inAiPublishHours(now) ? { at: now, adjusted: null } : { at: fallback, adjusted: `今は公開する時間（${AI_HOURS_LABEL}）の外なので、次の${AI_PUBLISH_HOURS.from}時にした` };
  const at = parseJstTime(when);
  if (at === null) return { at: fallback, adjusted: `時刻が読めなかったので、次の公開する時間（${AI_HOURS_LABEL}）にした` };
  if (at < now) return { at: fallback, adjusted: `過ぎた時刻だったので、次の公開する時間（${AI_HOURS_LABEL}）にした` };
  if (at > now + AI_PUBLISH_MAX_HOURS * 3_600_000) return { at: fallback, adjusted: `${AI_PUBLISH_MAX_HOURS}時間より先だったので、次の公開する時間（${AI_HOURS_LABEL}）にした` };
  if (!inAiPublishHours(at)) {
    // 次の18時に合わせた結果が48時間より先になるなら、今から見て次の公開する時間にする（PR #285 の ai-review の指摘）
    const next = nextAiPublishWindow(at);
    return next <= now + AI_PUBLISH_MAX_HOURS * 3_600_000
      ? { at: next, adjusted: `公開する時間（${AI_HOURS_LABEL}）の外だったので、次の${AI_PUBLISH_HOURS.from}時にした` }
      : { at: fallback, adjusted: `公開する時間の外で、次の${AI_PUBLISH_HOURS.from}時だと${AI_PUBLISH_MAX_HOURS}時間より先になるので、次の公開する時間にした` };
  }
  return { at, adjusted: null };
}

// 計画の投稿の前後、この分だけは公開しない（公開した直後に各場所へ宣伝を1件ずつ出すので、計画の投稿と重ねない。12/5 に運営者が決めた）
export const PUBLISH_POST_GAP_MIN = 60;

// 公開の時刻（want）に近い、計画の投稿の前後 gapMs に入らない時刻を、今から AI_PUBLISH_MAX_HOURS 時間以内・AI が決める公開の時間（18〜22時）の中で、15分刻みで探す。なければ null
// （あとにずらすと48時間の上限を超えるとき、上限の中の別の枠を選ぶため。PR #316 の ai-review の指摘）
export function nearestFreePublishTime(want: number, posts: number[], now: number, gapMs = PUBLISH_POST_GAP_MIN * 60_000): number | null {
  const step = 15 * 60_000;
  const start = Math.ceil(now / step) * step;
  const end = now + AI_PUBLISH_MAX_HOURS * 3_600_000;
  let best: number | null = null;
  for (let t = start; t <= end; t += step) {
    if (!inAiPublishHours(t) || posts.some((p) => Math.abs(t - p) < gapMs)) continue;
    if (best === null || Math.abs(t - want) < Math.abs(best - want)) best = t;
  }
  return best;
}

// 公開の時刻を、計画の投稿（posts。それぞれの時刻）の前後 gapMs から外す。重なったら、その投稿の gapMs あとにずらし、
// AI が決める公開の時間（18〜22時）の外になったら次の18時にする（ずらした先でまた重なれば、くり返す）。ずらさなかったら null
export function avoidPlannedPosts(at: number, posts: number[], gapMs = PUBLISH_POST_GAP_MIN * 60_000): { at: number; moved: number | null } {
  let t = at;
  let moved: number | null = null;
  for (let i = 0; i < 50; i++) {
    const hit = posts.filter((p) => Math.abs(t - p) < gapMs).sort((a, b) => b - a)[0];
    if (hit === undefined) return { at: t, moved };
    moved = hit;
    t = hit + gapMs;
    if (!inAiPublishHours(t)) t = nextAiPublishWindow(t);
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
