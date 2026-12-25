import { MEASURE_KIND_LABEL, versionMeasure } from "@/lib/playMeasure";
import { jstDateTime } from "@/lib/format";

// 遊びの物差しの結果（公開前に、本物のブラウザで何回も遊ばせて測った。playMeasure.ts。12/26）
export function PlayMeasureCard({ projectId, version }: { projectId: number; version: number }) {
  const m = versionMeasure(projectId, version);
  if (!m) return null;
  return (
    <section className="card space-y-2 p-4">
      <div>
        <h2 className="font-bold">遊びの物差し（第{version}版）</h2>
        <p className="text-xs text-muted">公開の前に、ツールを何回か遊ばせて、遊びの型ごとの楽しさが成り立っているかを数で見ました（AI は呼びません）。足りない所は、見た目の直しと一緒に1回だけ作る側に返します。公開は止めません。</p>
      </div>
      {m.missing ? (
        <p className="text-sm [overflow-wrap:anywhere]" style={{ color: "var(--critical)" }}>! {m.issues[0]}</p>
      ) : !m.checks.length ? (
        <p className="text-sm text-ink-2">ブラウザを開けず、測れませんでした。</p>
      ) : (
        <>
          <p className="text-sm">
            型: <b>{MEASURE_KIND_LABEL[m.kind]}</b>
            {m.mix.length > 0 && <span className="text-ink-2">（混ざり: {m.mix.map((k) => MEASURE_KIND_LABEL[k]).join("・")}。記録だけ）</span>}
            <span className="ml-2 text-xs text-muted">{m.runs.length}回遊ばせた・{jstDateTime(m.at)}</span>
          </p>
          <ul className="space-y-1 text-sm">
            {m.checks.map((c) => (
              <li key={c.key} className="[overflow-wrap:anywhere]">
                <span style={{ color: c.ok === false ? "var(--critical)" : c.ok ? "var(--good)" : "var(--muted)" }}>{c.ok === false ? "×" : c.ok ? "○" : "－"}</span> <b>{c.label}</b>
                <span className="ml-1 text-xs text-ink-2">{c.detail}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
