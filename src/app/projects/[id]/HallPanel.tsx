"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 殿堂入りの当たりを、集客（育てる段階）に戻す（hallOfFame.ts。12/24 に運営者が決めた）
export function HallPanel({ id, since }: { id: number; since: string | null }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="card space-y-2 p-4">
      <h2 className="font-bold">殿堂入り{since ? <span className="num ml-2 text-xs font-normal text-muted">{since} から</span> : null}</h2>
      <p className="text-sm text-ink-2">訪問が落ちた当たりです。公開と記録・当たりの印は残し、AI の判断・自動の改善・大きめの更新を止めています。また伸びたら（前の日に20人以上で、その前の7日の平均の5倍以上）、自動で集客に戻します。</p>
      <p className="text-xs text-muted">集客に戻すと、判断・改善・大きめの更新をまた始めます。戻したあとの7日は、もう一度殿堂入りにはしません。</p>
      <ActionButton variant="primary" disabled={!!busy} onClick={() => run("集客に戻しています…", { action: "unhall", projectId: id })}>
        集客に戻す
      </ActionButton>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
