"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useState } from "react";

// 緊急停止のボタン。公開サイトのツールの「その場で AI」に止める・予算を伝えられなかったときは、その知らせと、
// 設定は変えずに伝え直すだけのボタンを出す（緊急停止のボタンをもう一度押すと、解除になってしまうため。PR #242 の ai-review の指摘）
export function KillSwitch({ active }: { active: boolean }) {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  // save: 設定を保存できたか分からない（もう一度押せばよい）。sync: 保存はできたが、公開サイトに伝えられていない（伝え直すボタンを出す）
  const [problem, setProblem] = useState<{ kind: "save" | "sync"; text: string } | null>(null);

  // 答えの形と HTTP の状態を確かめる（失敗を成功と取り違えない。PR #242 の ai-review の指摘）
  // 止める・解除: 返ってきた設定の killSwitch が送った値と同じなら保存できた。伝え直す: ok が true なら伝わった
  async function post(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    const d = (await res?.json().catch(() => null)) as unknown;
    return res?.ok && d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : null;
  }
  const syncText = (d: Record<string, unknown> | null) =>
    typeof d?.toolAiSyncError === "string" ? d.toolAiSyncError : "公開サイトのツールの「その場で AI」に伝わったか、確かめられませんでした。もう一度「公開サイトに伝え直す」を押してください";

  async function toggle() {
    if (!active && !confirm("実行中のものも含めて、すべての処理を止めます。よろしいですか？")) return;
    setBusy(true);
    const want = !active;
    const d = await post({ killSwitch: want });
    if (!d || d.killSwitch !== want) {
      setProblem({ kind: "save", text: `保存できたか確かめられませんでした${typeof d?.error === "string" ? `（${d.error}）` : ""}。画面を読み直して、今の状態を確かめてください` });
    } else setProblem(typeof d.toolAiSyncError === "string" ? { kind: "sync", text: d.toolAiSyncError } : null);
    setBusy(false);
    refresh();
  }

  // 伝え直すのは設定を変えないので、失敗しても「保存できたか」の知らせにはせず、伝え直すボタンを残す（PR #242 の ai-review の指摘）
  async function resend() {
    setBusy(true);
    const d = await post({ toolAiResend: true });
    setProblem(d?.ok === true ? null : { kind: "sync", text: syncText(d) });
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
      {problem && (
        <div role="alert" className="max-w-md space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: "var(--critical)" }}>
          <p style={{ color: "var(--critical)" }}>{problem.text}</p>
          {problem.kind === "sync" && (
            <button type="button" onClick={resend} disabled={busy} className="rounded-lg border border-line px-3 py-1.5 font-medium disabled:opacity-50">
              公開サイトに伝え直す
            </button>
          )}
        </div>
      )}
    </div>
  );
}
