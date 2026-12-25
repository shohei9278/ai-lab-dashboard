"use client";

import { useRouterRefresh } from "@/components/RefreshProvider";
import { useEffect, useState } from "react";

const post = (body: unknown) => fetch("/api/viral", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function DeleteViral({ id }: { id: number }) {
  const { refresh } = useRouterRefresh();
  return (
    <button
      type="button"
      className="underline"
      onClick={async () => {
        if (!confirm("この投稿を消しますか？")) return;
        await post({ deleteId: id });
        refresh();
      }}
    >
      消す
    </button>
  );
}

// ブックマークバーに置くボタン（React は javascript: のリンクを書けないので、HTMLとして入れる）
export function ViralBookmarklet() {
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  if (!origin) return null;
  const code = `javascript:(()=>{window.open('${origin}/viral/add?url='+encodeURIComponent(location.href),'ailabviral','width=440,height=280')})()`;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span
        dangerouslySetInnerHTML={{ __html: `<a href="${code.replace(/"/g, "&quot;")}" class="inline-block rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-accent-ink" onclick="alert('ブックマークバーにドラッグして置いてください');return false;">話題の投稿に追加</a>` }}
      />
      <span className="text-xs text-muted">← これをブックマークバーへドラッグ</span>
    </div>
  );
}

// URLを貼る（1行に1つ）
export function AddViral() {
  const { refresh } = useRouterRefresh();
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="space-y-1 border-t border-line pt-3">
      <div className="text-xs text-muted">または、Xの投稿のURLを貼る（1行に1つ）</div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} className="block w-full rounded-lg border border-line bg-surface px-2 py-1 text-sm" placeholder="https://x.com/.../status/..." />
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          disabled={!text.trim()}
          className="rounded-lg border border-line px-3 py-1 disabled:opacity-50"
          onClick={async () => {
            const res = await post({ urls: text.split(/\s+/) });
            const data = await res.json().catch(() => ({}));
            setMsg(res.ok ? (data.added ? `${data.added}件を受け付けました` : "新しく追加できる投稿はありませんでした（Xの投稿のURLか、もう入っていないか確かめてください）") : data.error ?? "受け付けられませんでした");
            if (res.ok) { setText(""); refresh(); }
          }}
        >
          取り込む
        </button>
        {msg && <span className="text-ink-2">{msg}</span>}
      </div>
    </div>
  );
}

// 定期の検索の設定と、今すぐ検索するボタン（件数は検索1つあたり。1回の費用は 検索の数 × 件数 で決まる）
// readUsd: 1件読むごとの費用の目安（読み取り先で変わる。xPost.ts の searchReadCostUsd）
// gameOnly: ゲームの公開の投稿だけを読む（gameQueries 種類。「欲しい」の声は読まない。12/23 に運営者が決めた）
export function SearchControls({ enabled, everyDays, hour, perQuery, lagDays, wantsPerQuery, viralQueries, gameQueries, gameOnly, wantQueries, ready, readUsd }: {
  enabled: boolean; everyDays: number; hour: number; perQuery: number; lagDays: number; wantsPerQuery: number; viralQueries: number; gameQueries: number; gameOnly: boolean; wantQueries: number; ready: boolean; readUsd: number;
}) {
  const { refresh } = useRouterRefresh();
  const [on, setOn] = useState(enabled);
  const [every, setEvery] = useState(everyDays);
  const [n, setN] = useState(perQuery);
  const [w, setW] = useState(wantsPerQuery);
  const [lag, setLag] = useState(lagDays);
  const [go, setGo] = useState(gameOnly);
  const queries = go ? gameQueries : viralQueries;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // 保存している間は、ほかの設定と「今すぐ検索」を押せないようにする（保存より先に検索が届くと、前の設定で読んで費用がかかる。保存が並ぶと、画面とサーバーの設定が食い違う）。
  // 保存に失敗したら、画面の値を前の値に戻す（見積もりも、サーバーに残っている値に合わせる。PR #522 の ai-review の指摘）
  const [saving, setSaving] = useState(0);
  // 通信が途中で切れて、保存されたか分からないときは、画面を読み直すまで検索を押せないままにする（PR #522 の ai-review の指摘）
  const [unsure, setUnsure] = useState(false);
  const save = async (patch: Record<string, unknown>): Promise<boolean> => {
    setSaving((x) => x + 1);
    try {
      const res = await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      // 応答がエラーでも、サーバーで保存されたか分からない（途中の中継が 504 を返した など）ので、読み直すまで検索を押せないままにする（PR #522 の ai-review の指摘）
      if (!res.ok) {
        setUnsure(true);
        setMsg("設定が保存されたか分かりません。画面を読み直してから検索してください");
      }
      refresh();
      return res.ok;
    } catch {
      setUnsure(true);
      setMsg("設定が保存されたか分かりません。画面を読み直してから検索してください");
      return false;
    } finally {
      setSaving((x) => x - 1);
    }
  };
  const yenOf = (posts: number) => Math.max(1, Math.round(posts * readUsd * 150));
  const yen = yenOf(queries * n + (!go && w > 0 ? wantQueries * w : 0));
  return (
    <div className="space-y-2 text-sm">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={on} disabled={!ready || saving > 0} onChange={(e) => { const v = e.target.checked, was = on; setOn(v); void save({ viralSearch: v }).then((ok) => { if (!ok) setOn(was); }); }} />
        決まった日の朝{hour}時に、自動で検索する（1回 約{yen}円・月に約{Math.round((yen * 30) / every)}円）
      </label>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        <input type="checkbox" checked={go} disabled={!ready || saving > 0} onChange={(e) => { const v = e.target.checked, was = go; setGo(v); void save({ viralGameOnly: v }).then((ok) => { if (!ok) setGo(was); }); }} />
        ゲームの公開の投稿だけ読む（{gameQueries}種類。「欲しい」の声は読まない）
      </label>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        検索する間隔
        <select value={every} disabled={!ready || saving > 0} onChange={(e) => { const v = Number(e.target.value), was = every; setEvery(v); void save({ viralEveryDays: v }).then((ok) => { if (!ok) setEvery(was); }); }} className="rounded-lg border border-line bg-surface px-2 py-1">
          {[1, 2, 3, 4, 5, 6, 7].map((x) => <option key={x} value={x}>{x === 1 ? "毎日" : `${x}日に1回`}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        話題の投稿を、検索1つ（{queries}種類）あたり
        <select value={n} disabled={!ready || saving > 0} onChange={(e) => { const v = Number(e.target.value), was = n; setN(v); void save({ viralPerQuery: v }).then((ok) => { if (!ok) setN(was); }); }} className="rounded-lg border border-line bg-surface px-2 py-1">
          {[10, 20, 30, 50, 100].map((x) => <option key={x} value={x}>{x}件（{queries * x}件・約{yenOf(queries * x)}円）</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        話題の投稿は、生まれてから
        <select value={lag} disabled={!ready || saving > 0} onChange={(e) => { const v = Number(e.target.value), was = lag; setLag(v); void save({ viralLagDays: v }).then((ok) => { if (!ok) setLag(was); }); }} className="rounded-lg border border-line bg-surface px-2 py-1">
          {[0, 1, 2, 3, 4, 5].map((x) => <option key={x} value={x}>{x ? `${x}日以上` : "すぐ（遅らせない）"}</option>)}
        </select>
        たったものを読む（費用は変わりません）
      </label>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        「欲しい」の声を、検索1つ（{wantQueries}種類）あたり
        <select value={w} disabled={!ready || go || saving > 0} onChange={(e) => { const v = Number(e.target.value), was = w; setW(v); void save({ wantsPerQuery: v }).then((ok) => { if (!ok) setW(was); }); }} className="rounded-lg border border-line bg-surface px-2 py-1">
          {[0, 10, 20, 30, 50].map((x) => <option key={x} value={x}>{x ? `${x}件（${wantQueries * x}件・約${yenOf(wantQueries * x)}円）` : "探さない"}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          disabled={!ready || busy || saving > 0 || unsure}
          className="rounded-lg border border-line px-3 py-1 disabled:opacity-50"
          onClick={async () => {
            setBusy(true);
            setMsg(null);
            const res = await post({ action: "search", expect: { viralGameOnly: go, viralPerQuery: n, wantsPerQuery: w } });
            const data = await res.json().catch(() => ({}));
            setBusy(false);
            setMsg(res.ok ? `${data.read}件を読み、話題の投稿を${data.added}件・「欲しい」の声を${data.wants}件取り込みました${data.wantsError ? `（声の検索は失敗: ${data.wantsError}）` : ""}` : data.error ?? "検索できませんでした");
            refresh();
          }}
        >
          {busy ? "検索しています…" : `今すぐ検索する（約${yen}円）`}
        </button>
        {msg && <span className="text-ink-2">{msg}</span>}
      </div>
    </div>
  );
}

export function DeleteWant({ id }: { id: number }) {
  const { refresh } = useRouterRefresh();
  return (
    <button
      type="button"
      className="underline"
      onClick={async () => {
        if (!confirm("この声をアイデア出しに使わないようにしますか？")) return;
        await post({ deleteWantId: id });
        refresh();
      }}
    >
      外す
    </button>
  );
}
