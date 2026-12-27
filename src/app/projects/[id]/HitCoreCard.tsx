"use client";

import { useState } from "react";
import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 当たりの作品の芯（hitSeries.ts の hitCore。12/18 に運営者が決めた）。運営者だけ
// シリーズ・学んだ新作の案を出す AI と、採点する AI に同じ文で渡す。元の当たりの芯があるシリーズは、元の芯を使う（ここでは読むだけ）
// 学んだ新作は、学んだ元の当たりの芯を引き継ぐ。運営者がこの作品の芯を書けば、そちらを使う（12/18 に運営者が決めた）
export function HitCoreCard({ projectId, core, max, editBlock, canSplit = false, split = false }: {
  projectId: number;
  // シリーズの作品で、芯を分けられるか・もう分けたか（loop.ts の splitCore。12/27 に運営者が決めた）
  canSplit?: boolean;
  split?: boolean;
  // 書けない理由（シリーズなら、元の当たりの画面で直す案内。hitSeries.ts の coreEditBlock）
  editBlock: string | null;
  core: { id: number; text: string; by: "ai" | "human"; via: "own" | "series" | "learn" } | null;
  max: number;
}) {
  const { run, busy, error } = useLoopAction();
  // シリーズは元の画面で直す。学んだ新作は、引き継いだ芯の代わりに、この作品の芯を書ける
  const own = !editBlock;
  const mine = !!core && core.id === projectId;
  const [text, setText] = useState(mine ? core.text : "");
  const [editing, setEditing] = useState(false);
  return (
    <section className="card space-y-2 p-4">
      <h2 className="font-bold">当たった芯</h2>
      {core ? (
        <p className="text-sm">
          {core.text}
          <span className="ml-2 text-xs text-muted">
            （{core.by === "human" ? "あなたが書いた" : "AI が当たった理由から書いた"}{mine ? "" : core.via === "learn" ? `・学んだ元の当たり #${core.id} の芯を引き継いだ` : `・元の当たり #${core.id} の芯`}）
          </span>
        </p>
      ) : (
        <p className="text-sm text-ink-2">まだありません（芯がないあいだは、AI が教訓から芯を推測します）。</p>
      )}
      <p className="text-xs text-muted">
        シリーズや、当たりから学んだ新作の案を出す AI と、採点する AI に、この文をそのまま渡します（題材や操作の細部ではなく、残したい体験の中心を書きます）。
        {editBlock ? `${editBlock}。` : core?.via === "learn" && !mine ? `この作品だけの芯を書くと、引き継いだ芯の代わりに、この作品とそのシリーズで使います。` : ""}
      </p>
      {split && (
        <p className="text-xs text-muted">この作品は芯を分けています。元の当たりの芯を引き継がず、当たったら AI がこの作品の芯を書き、あなたが確かめます（分けたときにもう当たっていたら、ここで書いてください）。公開も、元の作品が落ち始めるのを待ちません。</p>
      )}
      {canSplit && !editing && (
        <div className="space-y-1 rounded border border-line p-3">
          <p className="text-xs text-ink-2">遊び方を元の当たりから大きく変えたなら、芯を分けられます。分けると、元の当たりの芯を引き継がず、当たったら AI がこの作品の芯を書き、あなたが確かめます。公開も、元の作品が落ち始めるのを待たずに、ふだんの時刻に出します。元には戻せません。</p>
          <ActionButton disabled={!!busy} onClick={() => { if (confirm("この作品の芯を分けますか？（元の当たりの芯を引き継がず、公開も元の作品を待ちません。元には戻せません）")) void run("芯を分けています…", { action: "core-split", projectId }); }}>芯を分ける</ActionButton>
        </div>
      )}
      {own && !editing && (
        <ActionButton disabled={!!busy} onClick={() => { setText(core?.text ?? ""); setEditing(true); }}>{mine ? "芯を直す" : core ? "この作品の芯を書く" : "芯を書く"}</ActionButton>
      )}
      {own && editing && (
        <div className="space-y-2">
          <label className="block text-xs text-ink-2">
            芯（{max}文字まで）
            <textarea
              value={text} onChange={(e) => setText(e.target.value)} maxLength={max} rows={2}
              className="mt-1 block w-full rounded border border-line bg-surface px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <ActionButton variant="primary" disabled={!!busy || !text.trim()} onClick={async () => { if (await run("保存しています…", { action: "hit-core", projectId, text })) setEditing(false); }}>保存する</ActionButton>
            <ActionButton disabled={!!busy} onClick={() => setEditing(false)}>やめる</ActionButton>
          </div>
        </div>
      )}
      <BusyNote busy={busy} error={error} />
    </section>
  );
}
