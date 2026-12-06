"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useState } from "react";

// 今日の日報を今すぐ書く
export function WriteDiary({ label }: { label: string }) {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={busy}
        className="rounded-lg border border-line px-3 py-1.5 text-sm disabled:opacity-50"
        onClick={async () => {
          setBusy(true);
          setError(null);
          const res = await fetch("/api/diary", { method: "POST" });
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setBusy(false);
          if (!res.ok) setError(data.error ?? "書けませんでした");
          refresh();
        }}
      >
        {busy ? "AIが書いています（1分ほど）…" : label}
      </button>
      {error && <span className="text-xs" style={{ color: "var(--critical)" }}>{error}</span>}
    </span>
  );
}
