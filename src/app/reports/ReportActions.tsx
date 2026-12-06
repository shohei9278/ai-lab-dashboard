"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useState } from "react";

export function CreateReportButton() {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          const res = await fetch("/api/reports", { method: "POST" }).catch(() => null);
          const data = res ? await res.json().catch(() => ({})) : {};
          setBusy(false);
          if (!res?.ok) return setError(data.error ?? "作れませんでした");
          refresh();
        }}
        className="rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-ink disabled:opacity-50"
      >
        {busy ? "3社が会議をしています（2〜4分）…" : "今すぐ定例会議を開く（約40〜80円）"}
      </button>
      {error && <p className="text-sm" style={{ color: "var(--critical)" }} role="alert">{error}</p>}
    </div>
  );
}

// 週のまとめの気づきを、実験メモに追加する（11/28 からは自動で入れるので、前の週の分でまだ入れていないものだけに出す）
export function AddNoteButton({ title, body, topic }: { title: string; body: string; topic: string }) {
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  return (
    <button
      type="button"
      disabled={state !== "idle"}
      onClick={async () => {
        setState("busy");
        const res = await fetch("/api/notes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "add", author: "ai", title, body, topic, certainty: "once" }) }).catch(() => null);
        setState(res?.ok ? "done" : "idle");
      }}
      className="rounded border border-line px-2 py-0.5 text-xs text-accent disabled:text-muted"
    >
      {state === "done" ? "追加しました" : state === "busy" ? "追加しています…" : "実験メモに追加"}
    </button>
  );
}
