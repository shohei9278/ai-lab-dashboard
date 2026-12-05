import { MATERIAL_DAYS, materialReach } from "@/lib/materials";

// AIの成績: 材料が AI に届いているか（12/5 に運営者が決めた。materials.ts）
// 数だけを出す（材料の中身は出さないので、来訪者にも見せてよい）
export function MaterialReachCard() {
  const rows = materialReach();
  return (
    <section className="card space-y-3 p-4">
      <div>
        <h2 className="font-bold">材料が AI に届いているか</h2>
        <p className="text-xs text-muted">
          直近{MATERIAL_DAYS}日に集めた材料のうち、AI に一度でも渡したものの数です。渡す数に上限がある材料は、新しいものや上位のものだけが渡り、残りが届かないことがあります（12/4 に、話題の投稿と欲しい声の多くがアイデア出しに届いていなかったと分かりました）。外の声・SNSのコメント・調べもの・教訓の「渡した」は、12/6 から、AI に渡す文に載せた時点で数えています（予算の上限などで、そのあと AI を呼ばなかった回も含みます）。
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="py-1 font-normal">材料</th>
              <th className="whitespace-nowrap py-1 pl-2 text-right font-normal">集めた</th>
              <th className="whitespace-nowrap py-1 pl-2 text-right font-normal">渡した</th>
              <th className="whitespace-nowrap py-1 pl-2 text-right font-normal">まだ</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const left = Math.max(0, r.collected - r.passed);
              const rate = r.collected ? Math.round((r.passed / r.collected) * 100) : null;
              return (
                <tr key={r.key} className="border-t border-line align-top">
                  <td className="py-1.5">
                    <div>{r.label}</div>
                    <div className="text-xs text-muted">渡す所: {r.where}</div>
                    {r.scenes.length > 0 && <div className="num text-xs text-ink-2">渡した場面: {r.scenes.map((x) => `${x.scene} ${x.n}件`).join("・")}</div>}
                  </td>
                  <td className="num whitespace-nowrap py-1.5 pl-2 text-right">{r.collected}件</td>
                  <td className="num whitespace-nowrap py-1.5 pl-2 text-right font-medium">{r.passed}件{rate === null ? "" : `（${rate}%）`}</td>
                  <td className="num whitespace-nowrap py-1.5 pl-2 text-right" style={left > 0 ? { color: "var(--warning)" } : undefined}>{left}件</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
