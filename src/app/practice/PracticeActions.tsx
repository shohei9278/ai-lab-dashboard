"use client";

import { useState } from "react";
import { BusyNote, useLoopAction } from "@/components/LoopAction";
import { useRouterRefresh } from "@/components/RefreshProvider";

// 見た目の練習の画面の操作（practice.ts。どれも /api/loop に送る）
const input = "block w-full rounded-lg border border-line bg-surface px-2 py-1 text-sm";
const button = "rounded-lg border border-line px-3 py-1.5 text-sm font-medium hover:bg-surface-2 disabled:opacity-50";

// お題を立てる
export function CreateTopic() {
  const { run, busy, error } = useLoopAction();
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [part, setPart] = useState("");
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-xs text-muted">お題の名前（例: 縁で盛り上がった水とガラスのコップ）
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} className={input} />
      </label>
      <label className="block space-y-1 text-xs text-muted">目標（何がどう見えればよいか。2〜3行）
        <textarea value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={600} rows={3} className={input} />
      </label>
      <label className="block space-y-1 text-xs text-muted">合格したときの部品の名前（英小文字・数字・_。例: water_dome_glass）
        <input value={part} onChange={(e) => setPart(e.target.value)} maxLength={40} className={`${input} font-mono`} />
      </label>
      <button type="button" className={button} disabled={!name.trim() || !goal.trim() || !part.trim() || !!busy}
        onClick={async () => { if (await run("立てています…", { action: "practice-create", name, goal, part })) { setName(""); setGoal(""); setPart(""); } }}>
        お題を立てる
      </button>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 最初のお題（3つ）を入れる（お題がまだないときだけ出す）
export function SeedTopics() {
  const { refresh } = useRouterRefresh();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <button type="button" className={button} disabled={busy}
        onClick={async () => {
          setBusy(true);
          const res = await fetch("/api/loop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "practice-seed" }) });
          const d = (await res.json().catch(() => ({}))) as { copied?: string[]; skipped?: string[]; error?: string };
          setBusy(false);
          // 写せなかった見本があれば、そのお題は準備中のまま（見本を入れてから「準備できた」を押す）
          // 写した結果を読んでから、運営者が画面を読み直す（すぐ読み直すと、この欄ごと消えて知らせが読めない。PR #537 の ai-review の指摘。写せなかったものは経過にも残る）
          setMsg(res.ok ? `入れました（どれも準備中です。見本を見てから「準備できた」を押してください）。#116 から写した見本: ${d.copied?.join("・") || "なし"}${d.skipped?.length ? `。写せなかったもの: ${d.skipped.join(" / ")}` : ""}` : d.error ?? "入れられませんでした");
        }}>
        {busy ? "入れています…" : "最初のお題（3つ）を入れる"}
      </button>
      {msg && <p className="text-xs text-ink-2" role="status">{msg}</p>}
      {msg?.startsWith("入れました") && <button type="button" className={button} onClick={() => refresh()}>お題を見る</button>}
    </div>
  );
}

// 見本の画像を入れる・案件の見本を写す
export function AddRefs({ topicId, count, max, names = [] }: { topicId: number; count: number; max: number; names?: string[] }) {
  const { run, busy, error } = useLoopAction();
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [project, setProject] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const { refresh } = useRouterRefresh();
  const valid = /^[a-z][a-z0-9_]{0,23}$/.test(name);
  // 今ある見本と同じ名前なら差し替え（枚数に数えない。4枚そろっていても差し替えられる）
  const full = count >= max && !names.includes(name);
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:flex sm:items-end">
        <label className="block space-y-1 text-xs text-muted sm:w-36">名前（英小文字）
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} className={`${input} font-mono`} />
        </label>
        <label className="block min-w-0 flex-1 space-y-1 text-xs text-muted">見どころ（任意・1行）
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} className={input} />
        </label>
        <label className={`${button} w-fit shrink-0 ${valid && !full && !busy ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
          {names.includes(name) ? "差し替える" : "画像を入れる"}
          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" disabled={!valid || full || !!busy}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              const data = await new Promise<string>((ok, ng) => { const r = new FileReader(); r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, "")); r.onerror = () => ng(r.error); r.readAsDataURL(f); }).catch(() => "");
              if (!data) { setMsg("画像を読めませんでした"); return; }
              if (await run("入れています…", { action: "practice-ref", topicId, name, data, note })) { setName(""); setNote(""); setMsg(null); }
            }} />
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-xs text-muted">案件の見本を写す（案件の番号）
          <input value={project} onChange={(e) => setProject(e.target.value.replace(/\D/g, ""))} inputMode="numeric" className={`${input} w-24`} />
        </label>
        <button type="button" className={button} disabled={!project || !!busy || copying}
          onClick={async () => {
            setCopying(true);
            const res = await fetch("/api/loop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "practice-copy-refs", topicId, projectId: Number(project) }) });
            const d = (await res.json().catch(() => ({}))) as { copied?: string[]; skipped?: string[]; error?: string };
            setMsg(res.ok ? `写しました: ${d.copied?.join("・") || "なし"}${d.skipped?.length ? `（写せなかったもの: ${d.skipped.join(" / ")}）` : ""}` : d.error ?? "写せませんでした");
            setCopying(false);
            if (res.ok) refresh();
          }}>
          写す
        </button>
      </div>
      {name && !valid && <p className="text-xs text-ink-2">名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください</p>}
      {full && <p className="text-xs text-ink-2">見本は{max}枚までです。今ある見本と同じ名前で入れると差し替えます（外さずに差し替えられます）。</p>}
      {msg && <p className="text-xs text-ink-2" role="status">{msg}</p>}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

export function RemoveRef({ topicId, name }: { topicId: number; name: string }) {
  const { run, busy } = useLoopAction();
  return (
    <button type="button" className="text-[11px] text-muted underline disabled:opacity-50" disabled={!!busy}
      onClick={() => { if (confirm(`見本「${name}」を外しますか？`)) void run("外しています…", { action: "practice-ref-remove", topicId, name }); }}>
      外す
    </button>
  );
}

// いま頼む（練習待ちのお題。頼んで1時間たてば頼み直せる）
export function StartPractice({ topicId, label }: { topicId: number; label: string }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="space-y-1">
      <button type="button" className={button} disabled={!!busy} onClick={() => run("頼んでいます…", { action: "practice-start", topicId })}>{label}</button>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 合格・やり直し・やめた
export function DecidePractice({ resultId, defaultUse }: { resultId: number; defaultUse: string }) {
  const { run, busy, error } = useLoopAction();
  const [mode, setMode] = useState<"pass" | "redo" | "stop" | null>(null);
  const [use, setUse] = useState(defaultUse);
  const [comment, setComment] = useState("");
  const tab = (m: "pass" | "redo" | "stop", label: string) => (
    <button type="button" aria-pressed={mode === m} onClick={() => setMode(m)}
      className={`rounded-lg border px-3 py-1.5 text-sm font-medium ${mode === m ? "border-accent bg-accent text-accent-ink" : "border-line hover:bg-surface-2"}`}>{label}</button>
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">{tab("pass", "合格")}{tab("redo", "やり直し")}{tab("stop", "やめた")}</div>
      {mode === "pass" && (
        <label className="block space-y-1 text-xs text-muted">部品の使いどころ（1行。本番の作る側が一覧で読みます）
          <input value={use} onChange={(e) => setUse(e.target.value)} maxLength={120} className={input} />
        </label>
      )}
      {mode && (
        <label className="block space-y-1 text-xs text-muted">{mode === "pass" ? "ひとこと（任意）" : mode === "redo" ? "どこをどう直すか（作る側に渡します）" : "やめる理由（今の道具では何が届かないか）"}
          <textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={1000} rows={2} className={input} />
        </label>
      )}
      {mode && (
        <button type="button" className={button} disabled={!!busy || (mode === "pass" ? !use.trim() : !comment.trim())}
          onClick={() => run("決めています…", { action: "practice-decide", resultId, decision: mode, comment, use })}>
          {mode === "pass" ? "合格にして部品集に入れる" : mode === "redo" ? "やり直しを頼む" : "やめる"}
        </button>
      )}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 見本をそろえ終えた印（自動で頼むのは、そろえ終えたお題だけ）
export function ReadyToggle({ topicId, ready }: { topicId: number; ready: boolean }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="space-y-1">
      {ready
        ? <p>準備できています（自動で頼む順に入っています）。<button type="button" className="underline disabled:opacity-50" disabled={!!busy} onClick={() => run("戻しています…", { action: "practice-ready", topicId, ready: false })}>準備中に戻す</button></p>
        : <div className="space-y-1"><p>準備中です（自動では頼みません）。見本をそろえ終えたら押してください。</p><button type="button" className={button} disabled={!!busy} onClick={() => run("変えています…", { action: "practice-ready", topicId, ready: true })}>準備できた</button></div>}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 判定に失敗した結果を、判定し直す（AI を呼ぶ）
// 頼んだあとの様子は、画面を読み直したときのサーバーの様子（判定し直している途中ならボタンが消える）で出す。
// このボタンの中に「頼んだ」を持たない（同じ理由でまた失敗しても、押せないまま残らないように。2回押しはサーバーが断る。PR #539 の ai-review の指摘）
export function Rejudge({ resultId }: { resultId: number }) {
  const { run, busy, error } = useLoopAction();
  return (
    <div className="space-y-1">
      <button type="button" className={button} disabled={!!busy}
        onClick={() => run("頼んでいます…", { action: "practice-rejudge", resultId })}>
        AI の判定をやり直す
      </button>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 結果のないお題をやめる（頼み直しても入らなかったときなど）
export function StopTopic({ topicId }: { topicId: number }) {
  const { run, busy, error } = useLoopAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) return <button type="button" className="text-xs text-ink-2 underline" onClick={() => setOpen(true)}>やめる</button>;
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-xs text-muted">やめる理由
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} rows={2} className={input} />
      </label>
      <button type="button" className={button} disabled={!reason.trim() || !!busy} onClick={() => run("やめています…", { action: "practice-stop", topicId, reason })}>やめる</button>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 合格・やめたお題を、もう一度練習する
export function ReopenPractice({ topicId }: { topicId: number }) {
  const { run, busy, error } = useLoopAction();
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState("");
  if (!open) return <button type="button" className="text-xs text-ink-2 underline" onClick={() => setOpen(true)}>もう一度練習する</button>;
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-xs text-muted">今度は何を良くするか（作る側に渡します）
        <textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={1000} rows={2} className={input} />
      </label>
      <button type="button" className={button} disabled={!comment.trim() || !!busy} onClick={() => run("戻しています…", { action: "practice-reopen", topicId, comment })}>練習待ちに戻す</button>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// 見本のページを、ツールと同じ枠に入れて動かす（押したときだけ読み込む。作る側が書いた HTML なので、別の場所として動かす）
export function PagePreview({ resultId }: { resultId: number }) {
  const [on, setOn] = useState(false);
  if (!on) return <button type="button" className="text-xs text-ink-2 underline" onClick={() => setOn(true)}>見本のページを動かす</button>;
  return (
    <div className="space-y-1">
      <iframe src={`/api/practice/page/${resultId}`} sandbox="allow-scripts" title="練習の見本のページ" className="aspect-[9/16] w-full max-w-[360px] rounded-lg border border-line bg-black" />
      <button type="button" className="text-xs text-ink-2 underline" onClick={() => setOn(false)}>止める</button>
    </div>
  );
}
