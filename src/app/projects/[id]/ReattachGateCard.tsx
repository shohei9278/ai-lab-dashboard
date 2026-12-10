"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 作り直しで外れた決まり（みんなで共有する保存・その場の AI）を、前の版のもので付け直すカード（運営者だけ。toolAi.ts の reattachCandidate）
// 公開中の版なら、押すとこの決まりを承認して、公開サイトに出し直す。AI は呼ばない
export function ReattachGateCard({ id, items, digest, live }: { id: number; items: { label: string; detail: string }[]; digest: string; live: boolean }) {
  const { run, busy, error } = useLoopAction();
  return (
    <section role="alert" className="card space-y-3 border-warning p-4">
      <div>
        <h2 className="font-bold text-warning">{items.map((x) => x.label).join("・")}の決まりが付いていません</h2>
        <p className="mt-1 text-xs text-ink-2">
          このツールは{items.map((x) => x.label).join("・")}を使っていますが、今の版のコードに決まりが付いていないため、公開サイトではその仕組みが動いていません（順位・人数・その場の AI の答えなどが出ません）。
          前の版で付けていた、次の決まりを付け直せます。
        </p>
      </div>
      <ul className="space-y-1 text-sm">
        {items.map((x) => (
          <li key={x.label} className="break-words rounded bg-surface-2 px-2 py-1">
            <span className="font-bold">{x.label}</span>: {x.detail}
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-2">
        {live
          ? "押すと、今のコードとこの決まりの組み合わせを承認して、公開中のページに出し直します。ツールの中身は変わりません。AI は呼びません。"
          : "押すと、今のコードにこの決まりを付けます。公開の承認のカードで確かめてから公開します。AI は呼びません。"}
      </p>
      <ActionButton disabled={!!busy} onClick={() => run(live ? "付け直して、公開し直しています…" : "付け直しています…", { action: "gate-reattach", projectId: id, digest })}>
        {live ? "この決まりを付け直して、公開し直す" : "この決まりを付け直す"}
      </ActionButton>
      <BusyNote busy={busy} error={error} />
    </section>
  );
}
