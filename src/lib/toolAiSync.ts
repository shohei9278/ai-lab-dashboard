import { getSettings, jstMonth, monthSpendUsd, saveSettings } from "./db";
import { publishingConfigured, sb } from "./publish";

// 公開サイトのツールが、その場で AI を呼ぶときの「止める」と「予算」を、ダッシュボードから伝える（docs/design-tool-limits.md の ③）
// - 公開サイトのサーバー（/api/tool-ai）は、Supabase の tool_ai_settings が enabled かつ budget_ok のときだけ、AI を呼ぶ前の額を取れる
// - enabled: 止めるスイッチ（killSwitch）が切れている
// - budget_ok: 今月の公開サイトの額を、最近（SPEND_FRESH_MS 以内に）読めていて、今月のAI費用（公開サイトの分も含む）が月の予算に届いていない
//   読めない状態が続いたら、古い額のまま「予算内」と書き続けない（PR #241 の ai-review の指摘）
// - 書き込みは、このサーバーの中で1つずつ順番に行い、書く直前に設定を読む。Supabase の側でも、番号（rev）が新しいときだけ書く
//   （5分ごとの書き込みと、止めるスイッチを保存したときの書き込みの順が入れ替わって、止めたのに有効に戻らないように。PR #241 の ai-review の指摘）

export const SPEND_FRESH_MS = 15 * 60_000;

const g = globalThis as unknown as { __aiLabToolAiChain?: Promise<unknown>; __aiLabToolAiRev?: number };
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = (g.__aiLabToolAiChain ?? Promise.resolve()).catch(() => {}).then(fn);
  g.__aiLabToolAiChain = run;
  return run;
}
// 書くたびに必ず大きくなる番号（時刻のミリ秒 × 1000 ＋ 同じミリ秒の中の順番）
function nextRev(): number {
  const r = Math.max(Date.now() * 1000, (g.__aiLabToolAiRev ?? 0) + 1);
  g.__aiLabToolAiRev = r;
  return r;
}

// 予算の印（今の設定と、最後に読めた今月の額から）
export function budgetOk(now = Date.now()): boolean {
  const s = getSettings();
  const at = Date.parse(s.toolAiMonthAt);
  const fresh = Number.isFinite(at) && now - at <= SPEND_FRESH_MS && s.toolAiMonth === jstMonth(now);
  return fresh && monthSpendUsd() * s.usdJpy < s.monthlyBudgetJpy;
}

async function writeFlags(): Promise<void> {
  const s = getSettings();
  const { error } = await sb().rpc("set_tool_ai_flags", { p_enabled: !s.killSwitch, p_budget_ok: budgetOk(), p_rev: nextRev() });
  if (error) throw new Error(`止めるスイッチ・予算を伝えられませんでした: ${error.message}`);
}

// 止めるスイッチと予算の印だけを書く（設定を保存したとき）
export function pushToolAiFlags(): Promise<void> {
  if (!publishingConfigured()) return Promise.resolve();
  return serial(writeFlags);
}

// 今月の額の答え（{ month: "YYYY-MM", spent: 円 }）を読む。形が違えば null
export function monthSpentOf(v: unknown): { month: string; spent: number } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const spent = Number(o.spent);
  if (typeof o.month !== "string" || !/^\d{4}-\d{2}$/.test(o.month) || !Number.isFinite(spent) || spent < 0) return null;
  return { month: o.month, spent: Math.round(spent * 100) / 100 };
}

// スケジューラーの5分ごとに呼ぶ。先に印を書き（止めるスイッチを、ほかの失敗に巻き込まない）、前の日までの接続元の印を消し、
// 今月の額を取り込んでから、予算の印を書き直す。Supabase の表・関数がまだなければ失敗する（呼んだ側で1回だけ記録する）
export function syncToolAiSettings(): Promise<void> {
  if (!publishingConfigured()) return Promise.resolve();
  return serial(async () => {
    await writeFlags();
    const purge = await sb().rpc("purge_tool_ai_ip");
    if (purge.error) throw new Error(`前の日の接続元の印を消せませんでした: ${purge.error.message}`);
    const res = await sb().rpc("tool_ai_month_spent");
    if (res.error) throw new Error(`今月の額を読めませんでした: ${res.error.message}`);
    const m = monthSpentOf(res.data);
    if (!m) throw new Error("今月の額の形が違います");
    saveSettings({ toolAiMonthJpy: m.spent, toolAiMonth: m.month, toolAiMonthAt: new Date().toISOString() });
    await writeFlags();
  });
}
