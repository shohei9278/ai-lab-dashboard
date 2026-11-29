"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

// 緊急停止のボタン。公開サイトのツールの「その場で AI」に止める・予算を伝えられなかったときは、その知らせと、
// 設定は変えずに伝え直すだけのボタンを出す（緊急停止のボタンをもう一度押すと、解除になってしまうため。PR #242 の ai-review の指摘）
export function KillSwitch({ active }: { active: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  async function post(body: Record<string, unknown>): Promise<string | null> {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!res) return "通信できませんでした。少し待ってから、もう一度試してください";
    const d = (await res.json().catch(() => null)) as { toolAiSyncError?: unknown } | null;
    return typeof d?.toolAiSyncError === "string" ? d.toolAiSyncError : null;
  }

  async function toggle() {
    if (!active && !confirm("実行中のものも含めて、すべての処理を止めます。よろしいですか？")) return;
    setBusy(true);
    setSyncError(await post({ killSwitch: !active }));
    setBusy(false);
    router.refresh();
  }

  async function resend() {
    setBusy(true);
    setSyncError(await post({ toolAiResend: true }));
    setBusy(false);
  }

  return (
    <div className="space-y-2">
      <button
        onClick={toggle}
        disabled={busy}
        className="rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50"
        style={
          active
            ? { borderColor: "var(--border)", color: "var(--text)" }
            : { borderColor: "var(--critical)", color: "var(--critical)" }
        }
      >
        {active ? "緊急停止を解除" : "■ 緊急停止"}
      </button>
      {syncError && (
        <div role="alert" className="max-w-md space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: "var(--critical)" }}>
          <p style={{ color: "var(--critical)" }}>{syncError}</p>
          <button type="button" onClick={resend} disabled={busy} className="rounded-lg border border-line px-3 py-1.5 font-medium disabled:opacity-50">
            公開サイトに伝え直す
          </button>
        </div>
      )}
    </div>
  );
}
