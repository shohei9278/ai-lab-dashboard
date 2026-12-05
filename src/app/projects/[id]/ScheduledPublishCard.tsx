"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 公開を予約した案件（publishSchedule.ts。12/2 に運営者が決めた）。時刻になったら、5分ごとの見回りが公開する
// 運営者には「今すぐ公開」「予約を取り消す」（取り消すと、公開の承認待ちに戻る）を出す。AI が決めた理由も運営者だけに出す
export function ScheduledPublishCard({ id, at, by, reason, owner }: { id: number; at: string; by: string | null; reason: string | null; owner: boolean }) {
  const { run, busy, error } = useLoopAction();
  return (
    <section className="card space-y-2 p-4" style={{ borderColor: "var(--accent)" }}>
      <h2 className="font-bold">公開の予約: {at}</h2>
      <p className="text-sm text-ink-2">
        {by === "ai" ? "全自動の公開で、AI が時刻を決めて予約しました。" : by === "human-ai" ? "公開を承認するときに、時刻を AI に任せて予約しました。" : "公開を承認するときに、時刻を決めて予約しました。"}
        時刻まで「作成」のまま待ち、時刻になったら公開して、Threads・Bluesky に宣伝を1件ずつ出します（宣伝は8〜22時だけ）。
      </p>
      {owner && reason && <p className="text-xs text-muted">AI が決めた理由: {reason}</p>}
      {owner && (
        <>
          <div className="flex flex-wrap gap-2">
            <ActionButton variant="primary" disabled={!!busy} onClick={() => run("公開しています…", { action: "publish-now", projectId: id })}>今すぐ公開する</ActionButton>
            <ActionButton disabled={!!busy} onClick={() => run("取り消しています…", { action: "publish-cancel", projectId: id })}>予約を取り消す（公開の承認待ちに戻す）</ActionButton>
          </div>
          <BusyNote busy={busy} error={error} />
        </>
      )}
    </section>
  );
}
