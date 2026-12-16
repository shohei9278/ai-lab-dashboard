"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 撤退した案件を、集客に戻す（ページを公開のまま残したツールだけ。12/16 に運営者が決めた）
export function RevivePanel({ id }: { id: number }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="card space-y-2 p-4">
      <h2 className="font-bold">撤退（ページは公開のまま）</h2>
      <p className="text-sm text-ink-2">宣伝・判断・改善は止めています。集客に戻すと、宣伝の投稿と判定をまた始めます。撤退の理由と教訓は残し、戻したあとの数字で次の判定をします。</p>
      <ActionButton variant="primary" disabled={!!busy} onClick={() => run("集客に戻しています…", { action: "revive", projectId: id })}>
        集客に戻す
      </ActionButton>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
