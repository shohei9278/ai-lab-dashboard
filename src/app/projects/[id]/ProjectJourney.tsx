import { JOURNEY_LABEL, type JourneyStep } from "@/lib/projectJourney";

// 案件のあゆみ（誕生 → 公開 → 反応 → 直し → 結果 → 教訓）。projectJourney.ts が記録から組み立てたものを、縦に並べる
export function ProjectJourney({ steps }: { steps: JourneyStep[] }) {
  return (
    <section className="card space-y-3 p-4" aria-labelledby="journey-title">
      <div className="space-y-1">
        <h2 id="journey-title" className="font-bold">この案件のあゆみ</h2>
        <p className="text-xs text-muted">誕生から教訓までを、記録から短く並べています。細かい記録は、下の「経過」にあります。</p>
      </div>
      <ol className="space-y-0">
        {steps.map((s, i) => (
          <li key={s.key} className="relative flex gap-3 pb-4 last:pb-0">
            {/* 段をつなぐ線（最後の段には付けない） */}
            {i < steps.length - 1 && <span aria-hidden className="absolute left-[7px] top-5 bottom-0 w-px bg-line" />}
            <span
              aria-hidden
              className={`relative mt-1 h-[15px] w-[15px] shrink-0 rounded-full border-2 ${s.done ? "border-accent bg-accent" : "border-line bg-surface"}`}
            />
            <div className={`min-w-0 flex-1 space-y-0.5 ${s.done ? "" : "text-muted"}`}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-xs font-medium text-muted">{JOURNEY_LABEL[s.key]}</span>
                {/* 済んだかどうかは点の塗りで見せているので、読み上げにも伝える（PR #278 の ai-review の指摘） */}
                <span className="sr-only">（{s.done ? "済み" : "まだ"}）</span>
                {s.at && <span className="num text-xs text-muted">{s.at}</span>}
              </div>
              <div className={`text-sm ${s.done ? "font-medium" : ""}`}>{s.title}</div>
              {s.items.length > 0 && (
                <ul className="space-y-0.5 text-xs text-ink-2">
                  {s.items.map((t, k) => <li key={k} className="break-words">{t}</li>)}
                </ul>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
