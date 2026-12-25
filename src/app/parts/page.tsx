import Link from "next/link";
import { isOwner } from "@/lib/viewer";
import { PageIntro } from "@/components/PageIntro";
import { db } from "@/lib/db";
import { jstDate } from "@/lib/format";
import { listParts, partVersions } from "@/lib/parts";
import { getTopic } from "@/lib/practice";
import { PagePreview } from "../practice/PracticeActions";

export const dynamic = "force-dynamic";

// 部品の名前が設計書の「作り方（how）」に出た案件（作り方で選ばれた作品。作る側が実際に使ったかまでは分からない）
// 設計書の先頭の「- 作り方:」の行だけを見て、名前を1つの語として照らし合わせる（ほかの名前の一部や、設計書の別の所に出たものは数えない。PR #537 の ai-review の指摘）
function usedIn(name: string): number[] {
  const rows = db().prepare("SELECT project_id, json_extract(payload, '$.design') AS design FROM approvals WHERE kind = 'dev' AND json_valid(payload) AND instr(json_extract(payload, '$.design'), ?) > 0 ORDER BY project_id DESC").all(name) as { project_id: number; design: string | null }[];
  const word = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
  const how = (d: string) => /^- 作り方: (.*)$/m.exec(d)?.[1] ?? "";
  return [...new Set(rows.filter((r) => r.design && word.test(how(r.design))).map((r) => r.project_id))].slice(0, 20);
}

// 部品集（parts.ts・docs/design-practice-routine.md）
export default async function PartsPage() {
  const owner = await isOwner();
  const parts = listParts();
  return (
    <div className="space-y-6">
      <PageIntro title="部品集">
        <Link href="/practice" className="underline">見た目の練習</Link>で、{owner ? "あなた" : "運営者"}が合格にした作り方です。本番の作る側（ツールのルーティン）と設計書を書く側が、最初に一覧（名前と使いどころ）を読み、近い部品の中身を取って、作品の作りに合わせて書き直して使います。
        同じ名前の部品は、もう一度練習して合格にすると新しい版になります（前の版も残ります）。
      </PageIntro>
      {parts.length === 0 ? (
        <div className="card p-6 text-sm text-ink-2">まだありません。見た目の練習で合格にすると、ここに入ります。</div>
      ) : (
        <ul className="space-y-3">
          {parts.map((p) => {
            const topic = getTopic(p.topic_id);
            const used = usedIn(p.name);
            return (
              <li key={p.name} className="card space-y-2 p-4 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-mono font-bold">{p.name}</h2>
                  <span className="num text-[11px] text-muted">第{p.version}版{partVersions(p.name) > 1 ? `（前の版 ${partVersions(p.name) - 1}つ）` : ""}・{jstDate(p.at)}</span>
                </div>
                <p>{p.use}</p>
                <p className="text-xs text-muted">もとのお題: {topic ? `#${topic.id}「${topic.name}」` : `#${p.topic_id}`}</p>
                {owner && p.shots.length > 0 && (
                  <div className="grid max-w-xl grid-cols-3 gap-1">
                    {/* eslint-disable-next-line @next/next/no-img-element -- ダッシュボードの中だけで見る画像 */}
                    {p.shots.map((f, i) => <img key={f} src={`/api/practice/${p.topic_id}/${f}`} alt={`${p.name} の画面 ${i + 1}`} loading="lazy" className="w-full rounded border border-line object-contain" />)}
                  </div>
                )}
                {owner && <PagePreview resultId={p.result_id} />}
                <details className="text-xs">
                  <summary className="cursor-pointer text-ink-2">作り方の要点</summary>
                  <p className="mt-1 whitespace-pre-wrap text-ink-2">{p.recipe}</p>
                </details>
                {/* 手元の Claude Code で作るときに、中身（HTML）を写して使えるように（PR #537 の ai-review の指摘） */}
                {owner && (
                  <details className="text-xs">
                    <summary className="cursor-pointer text-ink-2">見本のページの HTML（{p.html.length.toLocaleString("en-US")}文字）</summary>
                    <textarea readOnly value={p.html} rows={12} aria-label={`${p.name} の HTML`} className="mt-1 block w-full rounded-lg border border-line bg-surface p-2 font-mono text-[11px]" />
                  </details>
                )}
                <p className="text-xs text-muted">設計書の作り方で選ばれた案件: {used.length ? used.map((id, i) => <span key={id}>{i ? "・" : ""}<Link href={`/projects/${id}`} className="underline">#{id}</Link></span>) : "まだない"}</p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
