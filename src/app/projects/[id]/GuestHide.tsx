"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 運営者だけ: この案件を来訪者に見せるか（guestHidden.ts）。消さずに印を付けるだけで、記録は残る
export function GuestHide({ id, hidden }: { id: number; hidden: boolean }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
      {hidden && <span className="rounded border border-line bg-surface-2 px-1.5 py-0.5">来訪者に見せていません</span>}
      <ActionButton disabled={!!busy} onClick={() => run("変えています…", { action: "guest-hide", projectId: id, hidden: !hidden })}>
        {hidden ? "来訪者にも見せる" : "来訪者に見せない"}
      </ActionButton>
      {!hidden && <span className="text-muted">案件の画面・プレビュー・一覧・判断待ち・ライブの出来事から外します（記録は残り、あなたの画面には出ます）</span>}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
