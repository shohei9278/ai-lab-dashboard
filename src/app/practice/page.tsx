import Link from "next/link";
import { isOwner } from "@/lib/viewer";
import { PageIntro } from "@/components/PageIntro";
import { jstDateTime } from "@/lib/format";
import { toolRoutineConfigured } from "@/lib/toolRoutine";
import { PRACTICE_REFS_MAX, judgeView, practiceAutoState, practiceTopicViews, type PracticeResult } from "@/lib/practice";
import { AddRefs, CreateTopic, DecidePractice, PagePreview, ReadyToggle, Rejudge, RemoveRef, ReopenPractice, SeedTopics, StartPractice, StopTopic } from "./PracticeActions";

export const dynamic = "force-dynamic";

// 見た目の練習（practice.ts・docs/design-practice-routine.md）
const DECISION: Record<NonNullable<PracticeResult["decision"]>, string> = { pass: "合格", redo: "やり直し", stop: "やめた" };

export default async function PracticePage() {
  const owner = await isOwner();
  const topics = practiceTopicViews();
  const auto = practiceAutoState();
  return (
    <div className="space-y-6">
      <PageIntro title="見た目の練習">
        苦手な質感（動く水・ガラスなどの写真らしさ）を、本番の作品の外で練習させます。お題の物だけの小さな見本のページを、クラウドの Claude Code（ルーティン「案件のツールを作る」）が作り、見本の画像と見比べて直します。
        {owner ? "あなた" : "運営者"}が合格にした作り方だけが<Link href="/parts" className="underline">部品集</Link>に入り、本番の作る側と設計書を書く側が最初に読みます。見本の画像と見本のページは公開しません。
      </PageIntro>

      <section className="card space-y-1 p-4 text-sm">
        <h2 className="font-bold">自動で頼む様子</h2>
        <p className="text-ink-2">
          {auto.off ? `自動では頼みません（${auto.off}）。` : auto.devFirst ? "本番のツールの開発待ちがあるので、そちらを先に頼みます（練習は待っています）。" : "本番の開発待ちがなく、ほかの練習も作業中でないときに、1件ずつ頼みます。"}
          直近24時間に頼んだ数 <span className="num">{auto.fired}</span> / 1日 <span className="num">{auto.perDay}</span>（設定の「練習を1日に頼む数」）
        </p>
      </section>

      {owner && (
        <section className="card space-y-3 p-4">
          <h2 className="font-bold">お題を立てる</h2>
          {topics.length === 0 && (
            <div className="space-y-1 border-b border-line pb-3">
              <p className="text-xs text-ink-2">最初のお題（縁で盛り上がった水とガラスのコップ・水面に浮かぶ小さな物と水面のへこみ・透明なガラスの割れと破片）をまとめて入れられます。水とガラスのコップには、#116 の見本を写します。どれも準備中で入るので、見本を見てから「準備できた」を押してください。</p>
              <SeedTopics />
            </div>
          )}
          <CreateTopic />
        </section>
      )}

      <section className="space-y-3">
        <h2 className="font-bold">お題（{topics.length}件）</h2>
        {topics.length === 0 && <div className="card p-6 text-sm text-ink-2">まだありません。</div>}
        {topics.map((t) => {
          const { refs, results, working } = t;
          const last = results[0];
          // 判定の様子は、結果ごとに1回だけ決める（文字・理由・ボタンが、別の時刻で食い違わないように。PR #539 の ai-review の指摘）
          const lastJudge = last ? judgeView(last) : null;
          const canStart = owner && t.startable;
          return (
            <article key={t.id} className="card space-y-3 p-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="num text-xs text-muted">#{t.id}</span>
                <h3 className="font-bold">{t.name}</h3>
                <span className="rounded border border-line px-1.5 text-[11px] text-ink-2">{owner || t.status !== "judging" ? t.label : "判断待ち"}</span>
                <span className="font-mono text-[11px] text-muted">部品の名前: {t.part}</span>
              </div>
              <p className="whitespace-pre-wrap text-ink-2">{t.goal}</p>
              {t.comment && <p className="text-xs text-ink-2">やり直しの指示: {t.comment}</p>}
              {t.stop_reason && <p className="text-xs text-ink-2">やめた理由: {t.stop_reason}</p>}

              <div className="space-y-1">
                <p className="text-xs text-muted">見本の画像 {refs.length}/{PRACTICE_REFS_MAX}</p>
                {owner && refs.length > 0 && (
                  <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {refs.map((r) => (
                      <li key={r.name} className="space-y-0.5">
                        {/* eslint-disable-next-line @next/next/no-img-element -- ダッシュボードの中だけで見る、公開しない画像 */}
                        <img src={`/api/practice/${t.id}/${r.file}`} alt={`見本「${r.name}」`} loading="lazy" className="aspect-square w-full rounded border border-line object-cover" />
                        <p className="flex items-center justify-between gap-1 text-[11px] text-ink-2"><span className="truncate font-mono">{r.name}</span>{t.editable && <RemoveRef topicId={t.id} name={r.name} />}</p>
                        {r.note && <p className="text-[11px] text-muted">{r.note}</p>}
                      </li>
                    ))}
                  </ul>
                )}
                {owner && t.editable && <AddRefs topicId={t.id} count={refs.length} max={PRACTICE_REFS_MAX} names={refs.map((r) => r.name)} />}
                {owner && (t.status === "judging" || (t.status === "waiting" && t.routine_at)) && <p className="text-[11px] text-muted">頼んでから決めるまでは、見本を変えられません（作る側が見た見本と、AI が比べる見本をそろえるため）。</p>}
              </div>

              {t.status === "waiting" && (
                <div className="space-y-1 border-t border-line pt-3 text-xs text-ink-2">
                  {t.routine_at && <p>ルーティンに頼んだ日時: {jstDateTime(t.routine_at)}（{t.routine_tries}回目）{working ? "・作業中" : ""}{owner && t.routine_url ? <> ・<a href={t.routine_url} target="_blank" rel="noreferrer" className="underline">作業の様子 ↗</a></> : null}</p>}
                  {t.copying && <p>案件の見本を写しています。写し終わって、見本を見てから「準備できた」を押してください。</p>}
                  {owner && !t.routine_at && !t.copying && <ReadyToggle topicId={t.id} ready={t.ready} />}
                  {canStart && <StartPractice topicId={t.id} label={t.routine_at ? "もう一度頼む" : "いま頼む"} />}
                  {owner && !toolRoutineConfigured() && <p>ツールを作るルーティンにつながっていないので、頼めません。</p>}
                  {owner && <StopTopic topicId={t.id} />}
                </div>
              )}

              {last && (
                <div className="space-y-2 border-t border-line pt-3">
                  <p className="text-xs text-muted">
                    第{results.length}回の結果（{jstDateTime(last.at)}）・AI の判定 <span className="num">{lastJudge?.label}</span>{last.decision ? `・${DECISION[last.decision]}` : ""}
                  </p>
                  {last.judge_note && <p className="text-xs text-ink-2">AI の所見: {last.judge_note}</p>}
                  {lastJudge?.reason && <p className="text-xs text-ink-2">{lastJudge.reason}</p>}
                  {owner && lastJudge?.canRejudge && <Rejudge resultId={last.id} />}
                  {owner && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <p className="text-[11px] text-muted">見本（この練習で使ったもの）</p>
                        <div className="grid grid-cols-2 gap-1">
                          {/* eslint-disable-next-line @next/next/no-img-element -- ダッシュボードの中だけで見る、公開しない画像 */}
                          {last.refs.map((r) => <img key={r.name} src={`/api/practice/${t.id}/${r.file}`} alt={`見本「${r.name}」`} loading="lazy" className="w-full rounded border border-line object-contain" />)}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <p className="text-[11px] text-muted">撮った画面</p>
                        <div className="grid grid-cols-2 gap-1">
                          {/* eslint-disable-next-line @next/next/no-img-element -- ダッシュボードの中だけで見る画像 */}
                          {last.shots.map((f, i) => <img key={f} src={`/api/practice/${t.id}/${f}`} alt={`撮った画面 ${i + 1}`} loading="lazy" className="w-full rounded border border-line object-contain" />)}
                        </div>
                      </div>
                    </div>
                  )}
                  {owner && <PagePreview resultId={last.id} />}
                  <details className="text-xs">
                    <summary className="cursor-pointer text-ink-2">作り方の要点と、回ごとの気づき</summary>
                    <p className="mt-1 whitespace-pre-wrap text-ink-2">{last.recipe}</p>
                    <p className="mt-2 whitespace-pre-wrap text-muted">{last.rounds}</p>
                  </details>
                  {owner && t.status === "judging" && <DecidePractice resultId={last.id} defaultUse={t.goal.split(/[。\n]/)[0].slice(0, 120)} />}
                </div>
              )}
              {owner && (t.status === "passed" || t.status === "stopped") && <ReopenPractice topicId={t.id} />}
              {results.length > 1 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-ink-2">前の結果（{results.length - 1}件）</summary>
                  <ul className="mt-1 space-y-0.5 text-ink-2">
                    {results.slice(1).map((r, i) => {
                      const jv = judgeView(r);
                      return (
                        <li key={r.id} className="space-y-1">
                          <span>第{results.length - 1 - i}回（{jstDateTime(r.at)}）: AI <span className="num">{jv.label}</span>・{r.decision ? DECISION[r.decision] : "—"}{r.comment ? `（${r.comment}）` : ""}</span>
                          {/* 前の結果でも、判定に失敗していれば判定し直せる（PR #539 の ai-review の指摘） */}
                          {owner && jv.canRejudge && <Rejudge resultId={r.id} />}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </section>
    </div>
  );
}
