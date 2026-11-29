import { getSettings, jstMonth, monthSpendUsd, saveSettings } from "./db";
import { publishingConfigured, sb } from "./publish";

// 公開サイトのツールが、その場で AI を呼ぶときの「止める」と「予算」を、ダッシュボードから伝える（docs/design-tool-limits.md の ③）
// - 公開サイトのサーバー（/api/tool-ai）は、Supabase の tool_ai_settings が enabled で、予算の印が今月の期限内のときだけ、AI を呼ぶ前の額を取れる
// - enabled: 止めるスイッチ（killSwitch）が切れている
// - budget_ok: 今月の公開サイトの額を、最近（SPEND_FRESH_MS 以内に）読めていて、今月のAI費用（公開サイトの分も含む）が月の予算に届いていない
//   印には、どの月の判断か（budget_month）と期限（budget_until。読めた時刻＋SPEND_FRESH_MS）を付ける。ダッシュボードが止まって書き直さなくなっても、
//   期限を過ぎたら公開サイトが予算内とみなさない（reserve_tool_ai。PR #242 の ai-review の指摘）
// - 印を書くのは、このサーバーの中で1つずつ順番に行い、書く直前に設定を読む。Supabase の側でも、番号（rev）が新しいときだけ書く
//   番号が古くて断られたら（再起動して時計が遅れたときなど）、今の番号を読み直して続きの番号で1回だけ書き直す。それでも書けなければ失敗にする
// - 順番に並べるのは印の書き込みだけ。前の日の接続元の印を消す・今月の額を読む処理は、並びの外で行う（止めるスイッチを待たせない）

export const SPEND_FRESH_MS = 15 * 60_000;
// ダッシュボードと Supabase の時計のずれとして許す幅（これより大きくずれていたら、予算内とは書かない）
export const CLOCK_SKEW_MS = 60_000;
// Supabase への呼び出しの期限。答えが返らなくても、ここで失敗として並びを進める（止めるスイッチの書き込みを待たせ続けない。PR #242 の ai-review の指摘）
// 期限で切った書き込みが遅れて Supabase に届いても、あとの書き込みのほうが番号（rev）が新しいので、新しい設定を上書きしない
export const FLAG_TIMEOUT_MS = 10_000;

const g = globalThis as unknown as { __aiLabToolAiChain?: Promise<unknown>; __aiLabToolAiRev?: number };
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = (g.__aiLabToolAiChain ?? Promise.resolve()).catch(() => {}).then(fn);
  g.__aiLabToolAiChain = run;
  return run;
}
// 書くたびに必ず大きくなる番号（時刻のミリ秒 × 1000 ＋ 同じミリ秒の中の順番。Supabase で断られたら、そこから続ける）
function nextRev(): number {
  const r = Math.max(Date.now() * 1000, (g.__aiLabToolAiRev ?? 0) + 1);
  g.__aiLabToolAiRev = r;
  return r;
}

// 予算の印（今の設定と、最後に読めた今月の額から）。予算内なら、どの月の判断かと期限も返す
export function budgetFlag(now = Date.now()): { ok: true; month: string; until: string } | { ok: false } {
  const s = getSettings();
  const at = Date.parse(s.toolAiMonthAt);
  const month = jstMonth(now);
  // 集計した時刻（Supabase の時計）が、こちらの時計で未来すぎる・古すぎるなら信じない（時計のずれ。PR #242 の ai-review の指摘）
  const age = now - at;
  const fresh = Number.isFinite(at) && age >= -CLOCK_SKEW_MS && age <= SPEND_FRESH_MS && s.toolAiMonth === month;
  if (!fresh || monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) return { ok: false };
  return { ok: true, month, until: new Date(at + SPEND_FRESH_MS).toISOString() };
}
export const budgetOk = (now = Date.now()) => budgetFlag(now).ok;

async function writeFlagsOnce(rev: number): Promise<boolean> {
  const s = getSettings();
  const b = budgetFlag();
  const { data, error } = await sb().rpc("set_tool_ai_flags", {
    p_enabled: !s.killSwitch,
    p_budget_ok: b.ok,
    p_budget_month: b.ok ? b.month : null,
    p_budget_until: b.ok ? b.until : null,
    p_rev: rev,
  }).abortSignal(AbortSignal.timeout(FLAG_TIMEOUT_MS));
  if (error) throw new Error(`止めるスイッチ・予算を伝えられませんでした: ${error.message}`);
  return data !== null && data !== undefined;
}

async function writeFlags(): Promise<void> {
  if (await writeFlagsOnce(nextRev())) return;
  // 番号が古くて断られた（PR #242 の ai-review の指摘）。今の番号を読み、続きの番号で1回だけ書き直す
  const cur = await sb().rpc("tool_ai_flags_rev").abortSignal(AbortSignal.timeout(FLAG_TIMEOUT_MS));
  if (cur.error) throw new Error(`止めるスイッチ・予算を伝えられませんでした（番号を読めませんでした）: ${cur.error.message}`);
  const n = Number(cur.data);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("止めるスイッチ・予算を伝えられませんでした（番号の形が違います）");
  g.__aiLabToolAiRev = Math.max(g.__aiLabToolAiRev ?? 0, n);
  if (!(await writeFlagsOnce(nextRev()))) throw new Error("止めるスイッチ・予算を伝えられませんでした（新しい番号でも断られました）");
}

// 止めるスイッチと予算の印だけを書く（設定を保存したとき・伝え直すとき）
// 運営者が押したとき（explicit）は、ダッシュボードに Supabase の設定がなければ、送れていないことを失敗として返す
// （公開サイトが動いているのに、ダッシュボードの設定だけが欠けていると、止めても伝わらないため。PR #242 の ai-review の指摘）
export function pushToolAiFlags(opts: { explicit?: boolean } = {}): Promise<void> {
  if (!publishingConfigured()) {
    return opts.explicit ? Promise.reject(new Error("ダッシュボードに公開サイトのデータ（Supabase）の設定がないため、送れていません")) : Promise.resolve();
  }
  return serial(writeFlags);
}

// 今月の額の答え（{ month: "YYYY-MM", spent: 円, at: 集計した時刻（Supabase の時計） }）を読む。形が違えば null
// 額は数か、空でない数の文字列のときだけ受け取る（null・空・真偽値を 0 や 1 と読まない。PR #242 の ai-review の指摘）
export function monthSpentOf(v: unknown): { month: string; spent: number; at: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const raw = o.spent;
  const spent = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : NaN;
  const at = typeof o.at === "string" ? Date.parse(o.at) : NaN;
  if (typeof o.month !== "string" || !/^\d{4}-\d{2}$/.test(o.month) || !Number.isFinite(spent) || spent < 0 || !Number.isFinite(at)) return null;
  return { month: o.month, spent: Math.round(spent * 100) / 100, at: new Date(at).toISOString() };
}

// スケジューラーの5分ごとに呼ぶ。3つの処理を同時に始め、失敗はまとめて返す（1つが失敗・止まっても、ほかは待たずに行う。PR #242 の ai-review の指摘）
// 1. 止めるスイッチと予算の印を書く（先に。ほかの失敗に巻き込まない）
// 2. 前の日までの接続元の印を消す（プライバシーポリシーの「翌日に消します」を、印の書き込みの成否と関係なく守る）
// 3. 今月の額を取り込み、予算の印を書き直す
// Supabase の表・関数がまだなければ失敗する（呼んだ側で1回だけ記録する）
export async function syncToolAiSettings(): Promise<void> {
  if (!publishingConfigured()) return;
  const errors: string[] = [];
  const step = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); } };
  await Promise.all([
    step(() => pushToolAiFlags()),
    step(async () => {
      const purge = await sb().rpc("purge_tool_ai_ip").abortSignal(AbortSignal.timeout(FLAG_TIMEOUT_MS));
      if (purge.error) throw new Error(`前の日の接続元の印を消せませんでした: ${purge.error.message}`);
    }),
    step(async () => {
      // 予算の印の期限は、Supabase が集計した時刻から数える（答えが遅れて届いても古い集計を長く信じず、時計のずれにも引きずられない。PR #242 の ai-review の指摘）
      const res = await sb().rpc("tool_ai_month_spent").abortSignal(AbortSignal.timeout(FLAG_TIMEOUT_MS));
      if (res.error) throw new Error(`今月の額を読めませんでした: ${res.error.message}`);
      const m = monthSpentOf(res.data);
      if (!m) throw new Error("今月の額の形が違います");
      saveSettings({ toolAiMonthJpy: m.spent, toolAiMonth: m.month, toolAiMonthAt: m.at });
      await pushToolAiFlags();
    }),
  ]);
  if (errors.length) throw new Error(errors.join(" / "));
}
