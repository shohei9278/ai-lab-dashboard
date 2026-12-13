"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// 会議室のアイデア会議で、案件にしなかった3日以内の会議の案を取り置く（selectRoutine.ts の holdBatch。12/14 に運営者が決めた）
// 枠が空いていれば、すぐ選び直しに回り、クラウドの Claude Code（ルーティン「案を選ぶ」）が調べて付け直し、案件にする案を決める。3社の採点はやり直さない
export function HoldBatch({ batch }: { batch: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={busy || note !== null}
        className="rounded-lg border border-line px-2 py-0.5 text-xs disabled:opacity-50"
        onClick={async () => {
          if (!confirm("この会議の案を取り置きますか？ 枠が空いていれば、クラウドの Claude Code が調べて付け直し、案件にする案（1件まで）と推しを決めます。3社の採点はやり直しません。")) return;
          setBusy(true);
          const res = await fetch("/api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ holdBatch: batch }) }).catch(() => null);
          const data = (await res?.json().catch(() => ({}))) as { jobId?: number; released?: boolean; error?: string } | undefined;
          setBusy(false);
          if (data?.jobId) {
            setNote(data.released ? "取り置きました。枠が空いているので、次の見回り（5分ごと）でクラウドに頼みます" : "取り置きました。枠が空いたら選び直します（3日まで）");
            router.refresh();
          } else alert(data?.error ?? "取り置けませんでした");
        }}
      >
        {busy ? "取り置いています…" : "この会議の案を取り置く（枠が空いたら選び直す）"}
      </button>
      {note && <span className="text-xs text-ink-2">{note}</span>}
    </span>
  );
}
