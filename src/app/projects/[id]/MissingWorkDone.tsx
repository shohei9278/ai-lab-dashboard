"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 足りない仕組みの PR のマージのあとの運営者の作業（Supabase の SQL・Vercel や Railway の変数など）を終えたら押す（missingWait.ts の markMissingWorkDone）
export function MissingWorkDone({ projectId, idx, pr }: { projectId: number; idx: number; pr: number }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="mt-1 space-y-1">
      <p className="text-xs text-ink-2">PR #{pr} の説明文の「マージのあとに運営者の作業が要ること」を終えたら押してください。</p>
      <ActionButton disabled={!!busy} onClick={() => run("受け付けています…", { action: "missing-work-done", projectId, idx })}>作業を終えた</ActionButton>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
