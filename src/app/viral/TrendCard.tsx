import { jstDateTime } from "@/lib/format";
import { TREND_EVERY_DAYS, TREND_MIN_VIRAL, latestTrend } from "@/lib/viralTrends";

// 伸びるものの傾向の、週ごとのまとめ（12/7 に運営者が決めた。viralTrends.ts）
// 割合はコードで数え、AI は数字を読んで傾向を文にしたもの。AI の出力なので、運営者だけに見せる（呼ぶ側で分ける）
export function TrendCard() {
  const t = latestTrend();
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h2 className="font-bold">伸びるものの傾向</h2>
        <span className="text-xs text-muted">{t ? `${jstDateTime(`${t.at.replace(" ", "T")}Z`)} のまとめ・伸びた投稿${t.stats.viral.all.n}件と、自分たちの「広がる」${t.stats.own.all.n}件を比べたもの` : "まだまとめていません"}</span>
      </div>
      <p className="text-xs text-muted">
        話題の投稿の1件ずつの記録（面白さの置き場・見た目の作り込み・型・反応で語られた瞬間）と、自分たちの「広がる」の案件に同じ物差しで付けた印を、{TREND_EVERY_DAYS}日に1回数え、AIが数字を読んで傾向を書きます。伸びた投稿は伸びたものだけを集めているので、「これがあれば伸びる」とは言い切れません。
        {!t && ` 置き場の記録がある話題の投稿が${TREND_MIN_VIRAL}件以上たまり、自分たちの案件に印がそろうと、まとめ始めます。`}
      </p>
      {t && (
        <>
          {t.summary.summary && <p className="text-sm">{t.summary.summary}</p>}
          <ol className="space-y-2 text-sm">
            {t.summary.patterns.map((p, i) => (
              <li key={i} className="rounded-lg border border-line p-2">
                <p className="font-medium">{i + 1}. {p.what}</p>
                <p className="text-xs text-ink-2">根拠: {p.evidence}</p>
                {p.ours && <p className="text-xs text-ink-2">自分たち: {p.ours}</p>}
                {p.suggestion && <p className="text-xs text-ink-2">次に試せること: {p.suggestion}</p>}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
