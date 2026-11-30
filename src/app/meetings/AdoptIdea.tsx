"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// 会議室のアイデア会議で、案件にならなかった案を、運営者が案件にする（loop.ts の adoptCandidate。11/30 に運営者が決めた）
// ねらいの配分や「広がる」の上限では止めない。今ない仕組みが要る実験枠の案は、仕組み待ちの案件になる
export function AdoptIdea({ id, title }: { id: number; title: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className="rounded-lg border border-line px-2 py-0.5 text-xs disabled:opacity-50"
      onClick={async () => {
        if (!confirm(`${title}で案件を作りますか？（ふだんの作り方で作ります。1件 約100〜300円）`)) return;
        setBusy(true);
        const res = await fetch("/api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ adoptCandidateId: id }) }).catch(() => null);
        const data = (await res?.json().catch(() => ({}))) as { projectId?: number; error?: string } | undefined;
        setBusy(false);
        if (data?.projectId) router.push(`/projects/${data.projectId}`);
        else alert(data?.error ?? "作れませんでした");
      }}
    >
      {busy ? "作っています…" : "この案を案件にする"}
    </button>
  );
}
