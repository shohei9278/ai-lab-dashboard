"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { AIMS, AIM_KEYS, problemLabel, type Aim } from "@/lib/aims";

// 運営者の企画から案件を作る（11/30 に運営者が決めた。loop.ts の draftFromBrief・createFromBrief）
// 1. 企画を書いて「整える」（AI を1回呼ぶ）→ 2. 整えた案を確かめて「この内容で案件にする」
// アイデア出し（3社が考え直して採点する）は通さないので、企画の中身は変わらない。原文は案件に残し、作るときにも渡す
const MAX = 3000;
// brief・aim: この案を整えたときの原文とねらい（案件にするときは、これを送る。整えたあとに書き換えた原文と取り違えないように。PR #270 の ai-review の指摘）
type Draft = { idea: Record<string, unknown> & { title: string; target: string; problem: string; solution: string; hypothesis: string }; concerns: string[]; brief: string; aim: Aim };
const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/loop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const data = (await res?.json().catch(() => ({}))) as Record<string, unknown> | undefined;
  if (!res?.ok || !data || typeof data.error === "string") throw new Error(typeof data?.error === "string" ? data.error : "うまくいきませんでした");
  return data;
}

export function BriefForm() {
  const router = useRouter();
  const [brief, setBrief] = useState("");
  const [aim, setAim] = useState<Aim>("spread");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shaped = async () => {
    // 送ったときの原文とねらいを控える（整えている間は書き換えられないが、念のため、返ってきた案にひも付ける）
    const sent = { brief, aim };
    setBusy("AIが企画を案件の形に整えています…（1分ほど）");
    setError(null);
    try {
      const out = (await post({ action: "brief-draft", ...sent })) as unknown as Omit<Draft, "brief" | "aim">;
      setDraft({ ...out, ...sent });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const create = async () => {
    if (!draft || !confirm("この内容で案件を作りますか？（ふだんの作り方で作ります。1件 約100〜300円）")) return;
    setBusy("案件を作っています…");
    setError(null);
    try {
      const out = await post({ action: "brief-create", brief: draft.brief, aim: draft.aim, draft: draft.idea });
      router.push(`/projects/${out.projectId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };
  const idea = draft?.idea;
  return (
    <div className="card space-y-3 p-4">
      <div>
        <h2 className="font-bold">企画から案件を作る</h2>
        <p className="text-xs text-ink-2">
          ルール・出したい結果・画面の流れなど、細かく決めた企画を書くと、AI が案件の形に整えます。アイデア出しのように3社が考え直さないので、企画の中身は変わりません。原文は案件に残し、作るときにもそのまま渡します。運営者の企画の案件は、AI の成績には入れず、別に数えます。
        </p>
      </div>
      <label className="block space-y-1 text-sm">
        <span>企画（{brief.length.toLocaleString("ja-JP")} / {MAX.toLocaleString("ja-JP")}文字）</span>
        <textarea
          value={brief}
          maxLength={MAX}
          rows={8}
          disabled={!!busy}
          onChange={(e) => { setBrief(e.target.value); setDraft(null); }}
          placeholder="例: 名前は「〇〇」。入力は△△の3つ。ルールは…。結果は…の5種類で、それぞれ…と出す。画面は…の順"
          className="w-full rounded-lg border border-line bg-surface p-2"
        />
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span>ねらい</span>
        <select value={aim} disabled={!!busy} onChange={(e) => { setAim(e.target.value as Aim); setDraft(null); }} className="rounded-lg border border-line bg-surface px-2 py-1">
          {AIM_KEYS.map((a) => <option key={a} value={a}>{AIMS[a].label}（{AIMS[a].kind === "tool" ? "動くツール" : "事前登録LP"}）</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={!!busy || !brief.trim()} onClick={shaped} className="rounded-lg border border-line px-3 py-1.5 text-sm disabled:opacity-50">
          {draft ? "整え直す" : "整える（AI を1回呼びます）"}
        </button>
      </div>
      {idea && (
        <div className="space-y-2 rounded-lg border border-line p-3 text-sm">
          <p className="text-xs text-ink-2">整えた案（企画の原文は、このほかにそのまま残します）</p>
          <dl className="space-y-1">
            {([["サービス名", idea.title], ["誰向け", idea.target], [problemLabel(draft!.aim), idea.problem], ["何ができるか", idea.solution], ["仮説", idea.hypothesis], ["届け方", str(idea.channel)], ["最初の1週間", str(idea.first_test)], ["作り込む所", str(idea.deep)]] as [string, string][])
              .filter(([, v]) => v)
              .map(([k, v]) => <div key={k}><dt className="inline text-ink-2">{k}: </dt><dd className="inline whitespace-pre-wrap">{v}</dd></div>)}
          </dl>
          {list(idea.needs).length > 0 && <p className="text-xs">要るもの（人が許す仕組みなど）: {list(idea.needs).map((n) => str(n.what)).join("・")}</p>}
          {list(idea.missing).length > 0 && <p className="text-xs" style={{ color: "var(--warning)" }}>今ない仕組みが要る（仕組み待ちになります）: {list(idea.missing).map((m) => str(m.what)).join("・")}</p>}
          {draft!.concerns.length > 0 && (
            <div className="text-xs" style={{ color: "var(--warning)" }}>
              気になる所: {draft!.concerns.join(" / ")}
            </div>
          )}
          <button type="button" disabled={!!busy} onClick={create} className="rounded-lg bg-accent px-3 py-1.5 text-sm text-accent-ink disabled:opacity-50">この内容で案件にする</button>
        </div>
      )}
      {busy && <p className="text-sm text-ink-2" role="status">{busy}</p>}
      {error && <p className="text-sm" style={{ color: "var(--danger, #c0392b)" }}>{error}</p>}
    </div>
  );
}
