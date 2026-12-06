"use client";

import { useState } from "react";
import { useRouterRefresh } from "@/components/RefreshProvider";
import type { ApiNeedView } from "@/lib/toolApiApproval";
import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";

// 外部の API を使う案件の、API の決まりの承認と却下（docs/design-tool-limits.md の ②。toolApiApproval.ts）
// 鍵が要る API は、運営者が Vercel に鍵の変数を入れてから承認する。鍵の値はここには出さず、入れる変数の名前だけを出す
// digest: 画面に出した決まり一式と鍵の登録の印。承認のときに送り、サーバーの今のものと違えば止まる（apiNeedsDigest）
// approvedAll: 承認の一式が、今の要るものの一式とぴったり同じか（サーバーの apiNeedsApproved。消した API の承認が残っていれば false）
export function ToolApiApproval({ id, apis, digest, approvedAll }: { id: number; apis: ApiNeedView[]; digest: string; approvedAll: boolean }) {
  const { refresh } = useRouterRefresh();
  const { run, busy, error } = useLoopAction();
  const [present, setPresent] = useState<Record<string, boolean> | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const invalid = apis.some((a) => !a.spec || !!a.shownProblem);
  const needKey = apis.some((a) => a.spec?.key);
  const allApproved = approvedAll;

  async function checkKeys() {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await fetch("/api/loop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "api-keys", projectId: id }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) setCheckError(d.error ?? "確かめられませんでした");
      else { setPresent(d.present ?? {}); refresh(); }
    } catch {
      setCheckError("通信に失敗しました");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-line p-3">
      <div>
        <h3 className="font-bold">外部の API の承認</h3>
        <p className="text-xs text-ink-2">
          AIが書いた API の決まりを読んで、承認か却下を決めます。承認したあと、下の「用意した（済み）」で作り始めます。却下すると、この案件は終わります。
        </p>
      </div>
      {apis.map((a, i) => (
        <div key={i} className="space-y-1 border-t border-line pt-2 text-sm">
          <p>
            <span className="font-medium">{a.spec ? a.spec.name : a.what}</span>
            {a.approved ? <span className="ml-2 text-xs" style={{ color: "var(--good)" }}>✓ 承認済み（版{a.approved.rev}）</span> : null}
          </p>
          {a.spec && a.shownProblem && !a.approved ? <p className="text-xs" style={{ color: "var(--critical)" }}><span aria-hidden>! </span>承認できません: {a.shownProblem}</p> : null}
          {a.spec ? <SpecDetail a={a} present={present} /> : <p className="text-xs" style={{ color: "var(--critical)" }}><span aria-hidden>! </span>決まりが正しくないため承認できません: {a.error}</p>}
        </div>
      ))}
      {needKey && (
        <div className="space-y-1 border-t border-line pt-2">
          <p className="text-xs text-ink-2">鍵が要る API は、提供元で鍵を取り、上の変数の名前で Vercel（公開サイト）に入れて、公開サイトを出し直してから承認します。鍵の値は、ここや会話には貼りません。</p>
          <ActionButton disabled={checking || !!busy} onClick={checkKeys}>{checking ? "確かめています…" : "鍵が入っているか確かめる"}</ActionButton>
          {checkError && <p className="text-xs" style={{ color: "var(--critical)" }} role="alert"><span aria-hidden>! </span>{checkError}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2 border-t border-line pt-2">
        {!allApproved && (
          <ActionButton variant="primary" disabled={!!busy || invalid || checking} onClick={() => run("承認しています…", { action: "api-approve", projectId: id, digest })}>
            API を承認する
          </ActionButton>
        )}
        {!rejecting && <ActionButton variant="danger" disabled={!!busy || checking} onClick={() => setRejecting(true)}>API を却下する（案件を終える）</ActionButton>}
      </div>
      {rejecting && (
        <div className="space-y-2 rounded-lg border border-line p-3">
          <label className="block text-xs text-ink-2">
            却下の理由（任意。経過に残ります）
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="例: 料金が高い・送る情報が多い" className="mt-1 block w-full rounded-lg border border-line bg-surface px-2 py-1.5 text-sm" />
          </label>
          <div className="flex flex-wrap gap-2">
            <ActionButton variant="danger" disabled={!!busy} onClick={() => run("却下しています…", { action: "api-reject", projectId: id, reason })}>却下を決める</ActionButton>
            <ActionButton disabled={!!busy} onClick={() => setRejecting(false)}>やめる</ActionButton>
          </div>
        </div>
      )}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

function SpecDetail({ a, present }: { a: ApiNeedView; present: Record<string, boolean> | null }) {
  const s = a.spec!;
  const host = (() => { try { const u = new URL(s.url); return u.hostname + u.pathname; } catch { return s.url; } })();
  const keyState = a.keyVar && present ? (present[a.keyVar] ? "入っています" : "まだ入っていません（鍵待ち）") : null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
      <dt className="text-muted">何に使うか</dt><dd className="break-words">{s.purpose}</dd>
      <dt className="text-muted">提供元</dt><dd className="break-words">{s.provider}（<a href={s.docs_url} target="_blank" rel="noreferrer" className="text-accent underline" data-demo-ok>使い方・規約 ↗</a>{s.pricing_url ? <>・<a href={s.pricing_url} target="_blank" rel="noreferrer" className="text-accent underline" data-demo-ok>料金 ↗</a></> : null}）</dd>
      <dt className="text-muted">呼ぶ先</dt><dd className="break-all">{host}（GET）</dd>
      <dt className="text-muted">ツールが渡す</dt><dd className="break-words">{s.params.length ? s.params.map((p) => `${p.name}（${p.type === "string" ? `文字列・${p.max_len}文字まで` : p.type === "number" ? `数・${p.min}〜${p.max}` : `${p.choices.join("・")} から`}${p.required ? "・必須" : ""}）`).join(" / ") : "なし"}</dd>
      {Object.keys(s.fixed).length ? <><dt className="text-muted">決まった値</dt><dd className="break-words">{Object.entries(s.fixed).map(([k, v]) => `${k}=${v}`).join(" / ")}</dd></> : null}
      <dt className="text-muted">送る情報</dt><dd className="break-words">{s.sends}</dd>
      <dt className="text-muted">返す項目</dt><dd className="break-words">{s.returns.map((r) => `${r.path}（${r.type}）`).join(" / ")}</dd>
      <dt className="text-muted">1日の回数</dt><dd>全体で{s.daily_max.toLocaleString("ja-JP")}回まで</dd>
      <dt className="text-muted">料金</dt><dd className="break-words">{s.price_jpy > 0 ? `1回 ${s.price_jpy}円まで（${s.price_basis}）` : "無料"}</dd>
      <dt className="text-muted">ためておく時間</dt><dd>{s.cache_sec ? `${s.cache_sec.toLocaleString("ja-JP")}秒` : "ためない"}</dd>
      <dt className="text-muted">鍵</dt>
      <dd className="break-all">
        {s.key ? <>要る（{s.key.in === "header" ? "ヘッダー" : "クエリ"} {s.key.name}）・変数の名前 <code>{a.keyVar ?? "（「鍵が入っているか確かめる」を押すと決まります）"}</code>{keyState ? `・${keyState}` : ""}</> : "要らない"}
      </dd>
    </dl>
  );
}
