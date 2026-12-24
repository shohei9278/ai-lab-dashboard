"use client";

import { ActionButton, BusyNote, useLoopAction } from "@/components/LoopAction";
import { jstDateTime } from "@/lib/format";

type Test = { ok: boolean; skipped?: string; errors: string[]; clicked: number; changed: boolean; overflow: boolean; used?: boolean; keyIssues?: string[]; fps?: { value: number | null; ok: boolean; error?: string }; noWebgl?: { errors: string[]; ok: boolean }; screenshot?: string; firstShotError?: string; at: string };

// 動くツールの、ブラウザでの自動テストの結果（スマホ幅で開いて、ボタンなどを押してみる）
export function ToolTestCard({ id, version, test, author }: { id: number; version: number; test: Test | null; author: { label: string; rewrites: number | null } | null }) {
  const { run, busy, error } = useLoopAction();
  const issues = test && !test.skipped
    ? [...test.errors, ...(test.clicked > 0 && !test.changed ? ["押しても画面が変わらない"] : []), ...(test.clicked === 0 ? ["押せる所が見つからない"] : []), ...(test.overflow ? ["スマホ幅で横にはみ出している"] : []), ...(test.clicked > 0 && test.used === false ? ["操作しても「使った」と数えられない（計測に届かない）"] : []), ...(test.keyIssues ?? []), ...(test.noWebgl && !test.noWebgl.ok ? [`WebGL を使えない端末で開くと止まる（${test.noWebgl.errors.join(" / ")}）`] : [])]
    : [];
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-bold">ブラウザでの自動テスト（第{version}版）</h2>
          <p className="text-xs text-muted">スマホの画面幅でツールを開き、入力欄に値を入れて、ボタンなどを順に押します。エラー・結果が出ない・横へのはみ出しがないか、操作が「使った」と数えられるか、キーでも遊べるツールはページに埋め込んだPCの画面でキーが効くか、3D のツールは描く速さ（記録だけ）、WebGL を使えない端末で開いても止まらないかを確かめます。</p>
          <p className="mt-1 text-sm">
            コードを書いたAI: <b>{author?.label ?? "記録なし"}</b>
            {author && <span className="ml-1 text-xs text-ink-2">（チェックやテストで書き直した回数 {author.rewrites ?? 0}回）</span>}
          </p>
        </div>
        <ActionButton disabled={!!busy} onClick={() => run("ブラウザで動かしています…", { action: "test-tool", projectId: id })}>もう一度テストする</ActionButton>
      </div>
      {!test ? (
        <p className="text-sm text-ink-2">まだテストしていません。</p>
      ) : test.skipped ? (
        <p className="text-sm text-ink-2">{test.skipped}</p>
      ) : (
        <div className="flex flex-wrap gap-4">
          <div className="min-w-0 flex-1 space-y-1 text-sm">
            <div style={{ color: issues.length ? "var(--critical)" : "var(--good)" }}>
              {issues.length ? `! 問題が${issues.length}件あります` : "✓ 問題なし"}
              <span className="ml-2 text-xs text-muted">{test.clicked}か所を操作・{jstDateTime(test.at)}</span>
            </div>
            {issues.length > 0 && <ul className="list-disc space-y-0.5 pl-5 text-xs text-ink-2">{issues.map((x) => <li key={x}>{x}</li>)}</ul>}
            {/* 3D の描く速さは記録だけ（問題には数えず、直す AI にも渡さない。toolTest.ts の TOOL_MIN_FPS。12/24 に運営者が決めた） */}
            {test.fps && <p className="text-xs text-muted">記録: 3D の描く速さ {test.fps.error !== undefined ? `測れなかった（${test.fps.error}）` : `1秒に${test.fps.value}コマ`}（GPU のないテストのブラウザ。スマホでは速くなるので、直しには使いません）</p>}
            {test.firstShotError && <p className="text-xs text-ink-2">何も押す前の1画面を撮れませんでした（一覧のカードとシェア画像はイラストのままになります）: {test.firstShotError}</p>}
          </div>
          {test.screenshot && (
            <a href={`/api/screenshots/${test.screenshot}`} target="_blank" rel="noreferrer" className="block">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/api/screenshots/${test.screenshot}?t=${encodeURIComponent(test.at)}`} alt="テスト後のスマホ画面" className="max-h-72 w-auto rounded-lg border border-line" />
            </a>
          )}
        </div>
      )}
      <BusyNote busy={busy} error={error} />
    </section>
  );
}
