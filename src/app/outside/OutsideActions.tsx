"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useEffect, useState } from "react";

const post = (body: unknown) => fetch("/api/outside", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// あなたが聞いた声を記録する（知人の感想・コミュニティの反応・DM など）
export function AddOutsideVoice({ projects, defaultProjectId }: { projects: { id: number; title: string }[]; defaultProjectId?: number }) {
  const { refresh } = useRouterRefresh();
  const [projectId, setProjectId] = useState<number | "">(defaultProjectId ?? "");
  const [source, setSource] = useState("acquaintance");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form
      className="space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await post({ projectId: projectId || null, source, text });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) return setMsg(data.error ?? "記録できませんでした");
        setText("");
        setMsg("記録しました。次の朝会・判断・会議でAIが読みます");
        refresh();
      }}
    >
      <div className="flex flex-wrap gap-2 text-sm">
        {/* 案件の名前が長いと、選んだ名前の幅で欄が広がり、スマホで画面の外にはみ出す（#79。運営者が見つけた）。幅は親に収め、はみ出す名前は切る */}
        <select value={projectId} onChange={(e) => setProjectId(e.target.value ? Number(e.target.value) : "")} className="w-full min-w-0 max-w-full truncate rounded-lg border border-line bg-surface px-2 py-1 sm:w-auto sm:max-w-md">
          <option value="">案件を選ばない（全体について）</option>
          {projects.map((p) => <option key={p.id} value={p.id}>#{p.id} {p.title}</option>)}
        </select>
        <select value={source} onChange={(e) => setSource(e.target.value)} className="rounded-lg border border-line bg-surface px-2 py-1">
          <option value="acquaintance">知人に聞いた</option>
          <option value="community">コミュニティでの反応</option>
          <option value="sns">SNS（DMなど）</option>
          <option value="other">その他</option>
        </select>
      </div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={600} rows={3} required placeholder="例: 使ってみたら、最初に何を入れればいいか分からず止まった。例文があれば続けたかも" className="block w-full rounded-lg border border-line bg-surface px-2 py-1 text-sm" />
      <div className="flex items-center gap-3">
        <button type="submit" className="rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-accent-ink">記録する</button>
        {msg && <span className="text-xs text-ink-2">{msg}</span>}
      </div>
      <p className="text-xs text-muted">聞いた言葉をなるべくそのまま書いてください（あなたの解釈は分けて書くと、AIが事実と解釈を混ぜずに読めます）。相手の名前や連絡先は書かないでください。</p>
    </form>
  );
}

export function DeleteOutsideVoice({ id }: { id: number }) {
  const { refresh } = useRouterRefresh();
  return (
    <button type="button" className="text-xs underline" onClick={async () => { if (!confirm("この声を消しますか？")) return; await post({ deleteId: id }); refresh(); }}>
      消す
    </button>
  );
}

// 週の外の調べもの（日曜の夜に自動で動く）を今すぐ動かす。AIの費用がかかるので、押す前に確かめる
// 動いている間は数秒ごとに終わったかを見て、終わったら一覧を読み直し、ボタンを戻す（PR #379 の ai-review の指摘）
// running: 画面を作ったときに動いていたか。読み直しで true になったときも、終わるのを待つ（PR #379 の3回目の ai-review の指摘）
export function RunOutsideScan({ estimate, running }: { estimate: string; running: boolean }) {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const active = busy || running;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(async () => {
      const r = (await fetch("/api/outside-scan").then((x) => x.json()).catch(() => null)) as { running?: boolean } | null;
      if (r && r.running === false) {
        setBusy(false);
        // 結果があったかは分からない（失敗でも終わる）ので、断定しない（PR #379 の ai-review の指摘）
        setMsg("終わりました。一覧を読み直しました（入った提案は提案箱、失敗は動きの記録にあります）");
        refresh();
      }
    }, 5000);
    return () => clearInterval(t);
  }, [active, refresh]);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={active || sending}
        className="rounded-lg border border-line px-3 py-1.5 text-sm font-medium disabled:opacity-50"
        onClick={async () => {
          if (!confirm(`週の外の調べものを今動かしますか？（AIの費用 ${estimate}）`)) return;
          setSending(true);
          try {
            const res = await fetch("/api/outside-scan", { method: "POST" });
            const data = (await res.json().catch(() => ({}))) as { error?: string; running?: boolean };
            if (!res.ok) {
              // ほかの回（日曜の自動・別の画面）が動いている途中なら、その回が終わるのを待つ
              if (data.running) setBusy(true);
              return setMsg(data.error ?? "動かせませんでした");
            }
            setBusy(true);
            setMsg("始めました。数分かかります");
          } catch {
            // 送れたか分からない（回線の切り替えなど）。動いているかを聞き直し、動いていれば終わるのを待つ（PR #379 の3回目の ai-review の指摘）
            const r = (await fetch("/api/outside-scan").then((x) => x.json()).catch(() => null)) as { running?: boolean } | null;
            if (r?.running) {
              setBusy(true);
              setMsg("動いている途中です（数分かかります）");
            } else setMsg("通信が切れて、始まったかを確かめられませんでした。少し待ってから画面を読み直してください");
          } finally {
            setSending(false);
          }
        }}
      >
        今すぐ動かす
      </button>
      {(msg || running) && <span className="text-xs text-ink-2">{msg ?? "動いている途中です（数分かかります）"}</span>}
    </div>
  );
}
