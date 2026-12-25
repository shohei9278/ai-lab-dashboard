"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useState } from "react";

// 見本を消す
export function DeleteGameRef({ id }: { id: number }) {
  const { refresh } = useRouterRefresh();
  return (
    <button
      type="button"
      className="underline"
      onClick={async () => {
        if (!confirm("この見本を消しますか？（画像も消えます）")) return;
        await fetch("/api/game-refs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deleteId: id }) });
        refresh();
      }}
    >
      消す
    </button>
  );
}

// 遊びの作りを、いまルーティン「案を選ぶ」に読んでもらう（playReads.ts）
export function ReadPlay({ id, again }: { id: number; again: boolean }) {
  const { refresh } = useRouterRefresh();
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button" className="underline disabled:opacity-50" disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const res = await fetch("/api/game-refs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "play-read", id }) });
            const d = (await res.json().catch(() => ({}))) as { error?: string };
            setMsg(res.ok ? "頼みました（10分ほどで入ります）" : d.error ?? "頼めませんでした");
            if (res.ok) refresh();
          } catch {
            // 通信が切れたときも、ボタンを押せないまま残さない（PR #541 の ai-review の指摘）
            setMsg("通信に失敗しました。もう一度押してください");
          } finally {
            setBusy(false);
          }
        }}>
        {again ? "遊びの作りを読み直す" : "遊びの作りを読む"}
      </button>
      {msg && <span role="status">{msg}</span>}
    </span>
  );
}

// 手元で読んだ遊びの作りを入れる（JSON。形はルーティンの結果と同じ。playReads.ts の savePlayReadByHand）
export function SavePlayByHand({ id, keys }: { id: number; keys: string[] }) {
  const { refresh } = useRouterRefresh();
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = `play-hand-${id}`;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-ink-2">手元で読んだ作りを入れる</summary>
      <div className="mt-1 space-y-1">
        <label htmlFor={field} className="block text-muted [overflow-wrap:anywhere]">JSON で入れる（game_url と {keys.join("・")}）</label>
        <textarea id={field} value={text} onChange={(e) => setText(e.target.value)} rows={4} className="block w-full rounded-lg border border-line bg-surface px-2 py-1 font-mono text-xs" placeholder='{"game_url":"https://…","rule":"…"}' />
        <span className="inline-flex flex-wrap items-center gap-2">
          <button type="button" disabled={!text.trim() || busy} className="rounded-lg border border-line px-3 py-1 disabled:opacity-50"
            onClick={async () => {
              let read: unknown;
              try { read = JSON.parse(text); } catch { setMsg("JSON として読めません"); return; }
              setBusy(true);
              try {
                const res = await fetch("/api/game-refs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "play-save", id, read }) });
                const d = (await res.json().catch(() => ({}))) as { error?: string };
                setMsg(res.ok ? "入れました" : d.error ?? "入れられませんでした");
                if (res.ok) { setText(""); refresh(); }
              } catch {
                setMsg("通信に失敗しました。もう一度押してください");
              } finally {
                setBusy(false);
              }
            }}>
            入れる
          </button>
          {msg && <span role="status" className="[overflow-wrap:anywhere]">{msg}</span>}
        </span>
      </div>
    </details>
  );
}

// 見本を送る: URL をまとめて貼るか、画像（JPEG・PNG を4枚まで）を送る
export function AddGameRefs() {
  const { refresh } = useRouterRefresh();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <label htmlFor="game-ref-urls" className="text-xs text-muted">X の投稿の URL か、ゲームのページの URL（1行に1つ）</label>
        <textarea id="game-ref-urls" value={text} onChange={(e) => setText(e.target.value)} rows={3} className="block w-full rounded-lg border border-line bg-surface px-2 py-1 text-sm" placeholder="https://x.com/…/status/…" />
        <button
          type="button"
          disabled={!text.trim() || busy}
          className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
          onClick={async () => {
            setBusy(true);
            const res = await fetch("/api/game-refs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ urls: text.split(/\s+/).filter(Boolean) }) });
            const data = await res.json().catch(() => ({}));
            setBusy(false);
            setMsg(res.ok ? `${data.added}件を受け付けました（画像を取ってタグを付けます。1件 30秒ほど）` : data.error ?? "受け付けられませんでした");
            if (res.ok) { setText(""); refresh(); }
          }}
        >
          URL を送る
        </button>
      </div>
      <div className="space-y-1 border-t border-line pt-3">
        <label htmlFor="game-ref-files" className="text-xs text-muted">または、画像を送る（JPEG・PNG を4枚まで。1つの見本にまとめます）</label>
        <input id="game-ref-files" type="file" accept="image/jpeg,image/png" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []).slice(0, 4))} className="block w-full text-sm" />
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="名前（任意。例: 斬撃豆腐）" aria-label="見本の名前" className="block w-full rounded-lg border border-line bg-surface px-2 py-1 text-sm" />
        <button
          type="button"
          disabled={!files.length || busy}
          className="rounded-lg border border-line px-3 py-1 text-xs disabled:opacity-50"
          onClick={async () => {
            setBusy(true);
            const form = new FormData();
            for (const f of files) form.append("files", f);
            if (title.trim()) form.append("title", title.trim());
            const res = await fetch("/api/game-refs", { method: "POST", body: form });
            const data = await res.json().catch(() => ({}));
            setBusy(false);
            setMsg(res.ok ? "受け付けました（タグを付けます）" : data.error ?? "受け付けられませんでした");
            if (res.ok) { setFiles([]); setTitle(""); refresh(); }
          }}
        >
          画像を送る
        </button>
      </div>
      {msg && <p className="text-xs text-ink-2" role="status">{msg}</p>}
    </div>
  );
}

// itch.io の人気・高評価のブラウザゲームを、今すぐ読む（ふだんは週1回。12/23 に運営者が決めた）
export function ReadItchNow() {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <button
        type="button"
        disabled={busy}
        className="rounded-lg border border-line px-3 py-1 disabled:opacity-50"
        onClick={async () => {
          setBusy(true);
          setMsg(null);
          // 通信に失敗しても、ボタンを押せる状態に戻す（PR #522 の ai-review の指摘）
          try {
            const res = await fetch("/api/game-refs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "itch" }) });
            const data = (await res.json().catch(() => ({}))) as { added?: number; read?: number; error?: string };
            setMsg(res.ok ? `${data.read ?? 0}件を読み、${data.added ?? 0}件を棚に入れました（タグ付けは裏で進みます）${data.error ? `（${data.error}）` : ""}` : data.error ?? "読めませんでした");
            refresh();
          } catch {
            setMsg("通信に失敗しました。もう一度押してください");
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "読んでいます…" : "itch.io を今すぐ読む"}
      </button>
      {msg && <span role="status" className="text-ink-2">{msg}</span>}
    </div>
  );
}
