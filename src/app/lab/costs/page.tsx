import { getSettings } from "@/lib/db";
import { modelInfo } from "@/lib/models";
import { costBreakdown, dailyCosts, monthTotals, type CostRow } from "@/lib/costs";
import { yen } from "@/lib/format";
import { isOwner } from "@/lib/viewer";
import { PageIntro } from "@/components/PageIntro";
import { LabTabs } from "@/components/LabTabs";
import { Stat } from "@/components/ui";

export const dynamic = "force-dynamic";

// AIの成績: 費用の内訳（運営者だけ。12/5 に運営者が決めた。costs.ts）
export default async function CostsPage() {
  const owner = await isOwner();
  const s = getSettings();
  if (!owner) {
    return (
      <div className="space-y-6">
        <PageIntro title="費用の内訳">AI の費用の内訳です。</PageIntro>
        <LabTabs current="/lab/costs" />
        <p className="text-sm text-muted">この画面は運営者だけが見られます。</p>
      </div>
    );
  }
  const today = costBreakdown("today");
  const month = costBreakdown("month");
  const m = monthTotals();
  const days = dailyCosts();
  const y = (usd: number) => yen(usd, s.usdJpy);
  const budgetJpy = s.monthlyBudgetJpy;
  const usedPct = budgetJpy > 0 ? Math.round(((m.total * s.usdJpy) / budgetJpy) * 100) : null;

  return (
    <div className="space-y-6">
      <PageIntro title="費用の内訳">
        AI の費用を、使い道ごと・モデルごとに分けています。「今日」「今月」は日本時間で区切り、月の予算と同じ数え方です。運営者だけに見せています。
        「今月」の合計は、月の予算に数えるもの全部（製品ループ・基礎テスト・公開サイトのツールがその場で呼んだ AI）です。それ以外（「今日」と下の表）は、製品ループの AI の呼び出しだけを数え、割合も製品ループの中での割合です。
      </PageIntro>
      <LabTabs current="/lab/costs" />

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="今日（製品ループ）" value={y(today.total.usd)} sub={`${today.total.calls.toLocaleString("ja-JP")}回${today.total.errors ? `（失敗 ${today.total.errors}回）` : ""}`} />
        <Stat label="今月（予算に数えるもの全部）" value={y(m.total)} sub={usedPct === null ? "予算の設定なし" : `予算 ${budgetJpy.toLocaleString("ja-JP")}円の ${usedPct}%`} />
        <Stat label="今月のうち製品ループ" value={y(m.loop)} sub={`ほかに基礎テスト ${y(m.eval)}・公開サイトのツールのその場の AI ${y(m.site)}`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <CostTable title="今日の使い道ごと（製品ループ）" rows={today.byPurpose} total={today.total} y={y} />
        <CostTable title="今日のモデルごと（製品ループ）" rows={today.byModel} total={today.total} y={y} model />
        <CostTable title="今月の使い道ごと（製品ループ）" rows={month.byPurpose} total={month.total} y={y} />
        <CostTable title="今月のモデルごと（製品ループ）" rows={month.byModel} total={month.total} y={y} model />
      </div>

      <section className="card space-y-2 p-4">
        <h2 className="font-bold">今月の日ごと（製品ループ）</h2>
        {days.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-muted"><th className="py-1 pr-2 font-normal">日付</th><th className="py-1 pr-2 text-right font-normal">回数</th><th className="py-1 text-right font-normal">費用</th></tr></thead>
              <tbody>
                {days.map((d) => (
                  <tr key={d.day} className="border-t border-line"><td className="num py-1.5 pr-2">{d.day}</td><td className="num py-1.5 pr-2 text-right">{d.calls.toLocaleString("ja-JP")}</td><td className="num py-1.5 text-right">{y(d.usd)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-muted">今月の記録はまだありません。</p>}
      </section>
    </div>
  );
}

function CostTable({ title, rows, total, y, model = false }: { title: string; rows: CostRow[]; total: CostRow; y: (usd: number) => string; model?: boolean }) {
  return (
    <section className="card space-y-2 p-4">
      <h2 className="font-bold">{title}</h2>
      {rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-muted"><th className="py-1 pr-2 font-normal">{model ? "モデル" : "使い道"}</th><th className="py-1 pr-2 text-right font-normal">回数</th><th className="py-1 pr-2 text-right font-normal">費用</th><th className="py-1 text-right font-normal">割合</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-t border-line">
                  <td className="py-1.5 pr-2">{model ? modelInfo(r.key).label : r.key}{r.errors ? <span className="text-xs text-muted">（失敗 {r.errors}回）</span> : null}</td>
                  <td className="num py-1.5 pr-2 text-right">{r.calls.toLocaleString("ja-JP")}</td>
                  <td className="num py-1.5 pr-2 text-right">{y(r.usd)}</td>
                  <td className="num py-1.5 text-right text-ink-2">{total.usd > 0 ? `${Math.round((r.usd / total.usd) * 100)}%` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="text-sm text-muted">まだ記録がありません。</p>}
    </section>
  );
}
