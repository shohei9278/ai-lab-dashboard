import { JST_TODAY_START, db, jstThisMonth, monthSpendBreakdownUsd } from "./db";

// AI の費用の内訳（12/5 に運営者が決めた。使い道・モデルごとの費用を、毎回本番のサーバーに入って数えていたため）
// - 「今日」「今月」は日本時間で区切る（db.ts の JST_TODAY_START・jstThisMonth。予算の数え方と同じ）
// - 製品ループの AI の呼び出し（ai_calls）を、使い道（purpose）とモデルごとに分ける。基礎テストと、公開サイトのツールがその場で呼んだ AI は、月の合計の内訳に別に出す
// - 運営者だけに見せる（AI の入出力ではないが、お金の使い方なので。/lab/costs）

export type CostRow = { key: string; calls: number; errors: number; usd: number };
export type CostRange = "today" | "month";

const whereOf = (range: CostRange) => (range === "today" ? `at >= ${JST_TODAY_START}` : jstThisMonth("at"));

function grouped(range: CostRange, col: "purpose" | "model_id"): CostRow[] {
  return db().prepare(
    `SELECT ${col} AS key, COUNT(*) AS calls, COALESCE(SUM(error IS NOT NULL), 0) AS errors, COALESCE(SUM(cost_usd), 0) AS usd FROM ai_calls WHERE ${whereOf(range)} GROUP BY ${col} ORDER BY usd DESC, calls DESC, key`,
  ).all() as CostRow[];
}

// 今日か今月の、使い道ごと・モデルごとの費用（製品ループの AI の呼び出し）
export function costBreakdown(range: CostRange): { total: CostRow; byPurpose: CostRow[]; byModel: CostRow[] } {
  const byPurpose = grouped(range, "purpose");
  const total = byPurpose.reduce((t, r) => ({ ...t, calls: t.calls + r.calls, errors: t.errors + r.errors, usd: t.usd + r.usd }), { key: "合計", calls: 0, errors: 0, usd: 0 });
  return { total, byPurpose, byModel: grouped(range, "model_id") };
}

// 今月の日ごとの費用（日本時間の日付。新しい順）
export function dailyCosts(): { day: string; calls: number; usd: number }[] {
  return db().prepare(
    `SELECT strftime('%Y-%m-%d', at, '+9 hours') AS day, COUNT(*) AS calls, COALESCE(SUM(cost_usd), 0) AS usd FROM ai_calls WHERE ${jstThisMonth("at")} GROUP BY day ORDER BY day DESC`,
  ).all() as { day: string; calls: number; usd: number }[];
}

// 今月の合計の内訳（予算に数えるもの全部。製品ループ・基礎テスト・公開サイトのツールがその場で呼んだ AI）
export const monthTotals = () => monthSpendBreakdownUsd();
