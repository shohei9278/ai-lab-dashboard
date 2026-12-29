"use client";

import { useState } from "react";
import { useRouterRefresh } from "@/components/RefreshProvider";
import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";
import { jstDateTime } from "@/lib/format";
import type { DesignStopView } from "@/lib/designRoutine";

// 設計書を書くルーティンの中断と再開（12/30 に運営者が決めた。docs/design-routine-stop.md）
// 方向を変えたいときに、書き終わるのを待たずに止める。中断した依頼は、ルーティンが読んでも結果を入れられず、区切りで止まる
export function DesignRoutineStop({ projectId, v }: { projectId: number; v: DesignStopView }) {
  const { refresh } = useRouterRefresh();
  const { run, busy, error } = useLoopAction();
  const [note, setNote] = useState("");
  return (
    <section className="card space-y-2 p-4 text-sm">
      <h2 className="font-bold">設計書のルーティン</h2>
      {v.state === "stopped" ? (
        <>
          <p className="text-ink-2">設計書を書く作業を中断しています。そのまま頼み直すか、指示を足して頼み直してください（やめるなら、案件を見送ってください）。</p>
          <label className="block text-xs text-ink-2">
            足す指示（任意）
            <textarea
              id="design-resume-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1500} rows={3}
              placeholder="例: 道具の使い方を決め打ちにせず、本物でできることはできるようにする"
              className="mt-1 block w-full rounded border border-line bg-surface px-2 py-1.5 text-sm text-ink"
            />
          </label>
          <ActionButton variant="primary" disabled={!!busy} onClick={async () => { if (await run("頼み直しています…", { action: "design-resume", projectId, jobId: v.id, note })) { setNote(""); refresh(); } }}>
            {note.trim() ? "指示を足して頼み直す" : "そのまま頼み直す"}
          </ActionButton>
        </>
      ) : (
        <>
          <p className="text-ink-2">
            {v.state === "working" && v.at ? `クラウドの Claude Code（ルーティン）が設計書を書いています（${jstDateTime(v.at)}に頼みました）。` : "設計書を書く依頼が、ルーティンに頼まれるのを待っています。"}
            方向を変えたいときは、書き終わるのを待たずに中断できます（ルーティンは作業の区切りで止まり、結果は入れられません）。
          </p>
          <ActionButton disabled={!!busy} onClick={async () => { if (await run("中断しています…", { action: "design-stop", projectId, jobId: v.id })) refresh(); }}>設計書の作業を中断</ActionButton>
        </>
      )}
      <BusyNote busy={busy} error={error} />
    </section>
  );
}
