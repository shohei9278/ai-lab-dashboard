import { isOwner } from "@/lib/viewer";
import { PageIntro } from "@/components/PageIntro";
import { FUN_PLACES } from "@/lib/funTraits";
import { LOOK_SCORES } from "@/lib/lookScores";
import { gameRefShots, listGameRefs, refLookLabel, type GameRefScores, type GameRefSource, type GameRefTags } from "@/lib/gameRefs";
import { AddGameRefs, DeleteGameRef, ReadItchNow, ReadPlay, SavePlayByHand } from "./GameRefActions";
import { PLAY_READ_LABELS, playReadOf, type PlayRead } from "@/lib/playReadText";
import { playReadable, playView } from "@/lib/playReads";
import { getSettings } from "@/lib/db";
import { jstDateTime } from "@/lib/format";
import { ITCH_EVERY_DAYS, ITCH_PER_FEED } from "@/lib/itchGames";

export const dynamic = "force-dynamic";

const SOURCE_LABEL: Record<GameRefSource, string> = { manual: "運営者が送った", viral: "伸びた投稿", own: "自分たちの当たり", itch: "itch.io の人気" };
const SCORE_LABEL: Record<keyof typeof LOOK_SCORES, string> = { texture: "質感", response: "動きの応え", scenes: "場面の変化", climax: "結果の瞬間", world: "世界観", full: "画面の使い方", quiet: "余計なものの少なさ" };
const parse = <T,>(s: string | null): T | null => { try { return s ? (JSON.parse(s) as T) : null; } catch { return null; } };

// ゲームの見本の棚（gameRefs.ts）
export default async function GameRefsPage() {
  const owner = await isOwner();
  // 来た人には、取り込めた見本の AI のタグとメモだけを出す（題名・失敗の理由・取り込み中の見本は、運営者にだけ。PR #515 の ai-review の指摘）
  const refs = listGameRefs().filter((r) => owner || r.status === "ok");
  const ok = refs.filter((r) => r.status === "ok");
  const waiting = refs.filter((r) => r.status === "queued").length;
  const count = (s: GameRefSource) => ok.filter((r) => r.source === s).length;
  return (
    <div className="space-y-6">
      <PageIntro title="ゲームの見本">
        ゲーム（ねらいが「広がる」）の見た目を作り込むときに、AIに見せる「目指す見た目の見本」です。{owner ? "あなた" : "運営者"}が送ったもの・話題の投稿のうちゲームの公開の投稿・自分たちの当たりを入れ、AIが構図・光と質感・文字の出し方などのタグと、まねしたい良い点と、見た目の点を付けます。
        見本は雰囲気と質の目安にだけ使い、題材・キャラクター・画面の配置はまねさせません。公開サイトには載りません。
        <br />
        <b>今の使い方:</b>「広がる」の案件ごとに、棚から外の見本2件と自分たちの当たり1件を選んで案件に残し（案件の画面の「見せた見本」）、設計書を書くAIと公開前の見た目の確かめに見せます。動画の見本は、動きの連続8コマでも比べます。クラウドのルーティンには画像でなく、タグと良い点を文で渡します。ルーティンに画像を渡すことと、見本ごとの成績は、このあと足します。
      </PageIntro>

      {owner && (
        <section className="card space-y-3 p-4">
          <h2 className="font-bold">見本を送る</h2>
          <AddGameRefs />
          <div className="space-y-1 border-t border-line pt-3">
            <h3 className="text-sm font-bold">itch.io の人気のブラウザゲーム</h3>
            <p className="text-xs text-muted">itch.io の「新着で人気」と「高評価」のブラウザゲームの一覧（公式の RSS）を、{getSettings().itchRead ? `${ITCH_EVERY_DAYS}日に1回、朝6時に` : "（今は自動では読まない設定です）"}読み、それぞれ上から{ITCH_PER_FEED}件まで、まだ棚にないものを入れます。一覧のサムネイルに AI がタグを付け、アイデア出しの材料にも渡します（1件数円）。{getSettings().lastItchRead ? `前回: ${jstDateTime(getSettings().lastItchRead)}` : "まだ読んでいません。"}</p>
            <ReadItchNow />
          </div>
        </section>
      )}

      <section className="space-y-2">
        <h2 className="font-bold">棚（{ok.length}件{waiting ? `・取り込み中 ${waiting}件` : ""}）</h2>
        <p className="text-xs text-muted">送った {count("manual")}件・伸びた投稿 {count("viral")}件・自分たちの当たり {count("own")}件・itch.io の人気 {count("itch")}件</p>
        {!owner && refs.length > 0 && <p className="text-xs text-muted">（デモ表示）他人の作品の画面は伏せています。AIが付けたタグとメモだけを出しています。</p>}
        {refs.length === 0 ? (
          <div className="card p-6 text-sm text-ink-2">まだありません。上から送るか、見回りで伸びた投稿と自分たちの当たりが入るのを待ってください。</div>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {refs.map((r) => {
              const t = parse<GameRefTags>(r.tags);
              const sc = parse<GameRefScores>(r.scores);
              const shots = gameRefShots(r);
              return (
                <li key={r.id} className="card space-y-2 p-3 text-sm">
                  {owner && shots.length > 0 && (
                    <div className="grid grid-cols-4 gap-1">
                      {/* eslint-disable-next-line @next/next/no-img-element -- ダッシュボードの中だけで見る画像 */}
                      {shots.map((f) => <img key={f} src={`/api/game-refs/${f}`} alt={`${r.title ?? "見本"}の画面`} loading="lazy" className="aspect-[9/16] w-full rounded object-cover" />)}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="rounded border border-line px-1 text-[10px] text-ink-2">{SOURCE_LABEL[r.source]}</span>
                    {t?.fun && <span className="rounded border border-line px-1 text-[10px] text-ink-2">{FUN_PLACES[t.fun].split("（")[0]}</span>}
                    {/* 表現と作風（12/27。前に入った見本は、見回りで少しずつ付け足す） */}
                    {refLookLabel(t) && <span className="rounded border border-line px-1 text-[10px] text-ink-2">{refLookLabel(t)}</span>}
                    {r.status === "queued" && <span className="text-[10px] text-muted">取り込み中</span>}
                    {r.used > 0 && <span className="num text-[10px] text-muted">見せた回数 {r.used}</span>}
                  </div>
                  <div className="font-medium"><span className="num mr-1 text-xs font-normal text-muted">#{r.id}</span>{owner || r.source === "own" ? r.title ?? (r.project_id ? `#${r.project_id}` : "（名前なし）") : "見本"}</div>
                  {owner && r.status === "error" && <p className="text-xs" style={{ color: "var(--critical)" }}>取り込めませんでした: {r.error}</p>}
                  {t && (
                    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs">
                      {([["題材", t.subject], ["構図", t.camera], ["光と質感", t.light], ["色", t.color], ["文字", t.text], ["演出", t.effect]] as const).filter(([, v]) => v).map(([k, v]) => (
                        <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="text-ink-2">{v}</dd></div>
                      ))}
                    </dl>
                  )}
                  {r.note && <p className="text-xs">{r.note}</p>}
                  {(() => {
                    // 遊びの作り（ルーティン「案を選ぶ」が読んだもの。playReads.ts）。今の依頼の様子と、前に読めた作りを分けて出す
                    const play = playReadOf(r.play);
                    const view = playView(r);
                    return (
                      <>
                        {owner && view.state && <p className="text-[11px] text-muted [overflow-wrap:anywhere]">{view.state}</p>}
                        {play && (
                          <details className="text-xs">
                            <summary className="cursor-pointer text-ink-2">{view.old ? "前に読んだ遊びの作り" : "遊びの作り"}</summary>
                            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                              {(Object.keys(PLAY_READ_LABELS) as (keyof PlayRead)[]).map((k) => <div key={k} className="contents"><dt className="text-muted">{PLAY_READ_LABELS[k]}</dt><dd className="text-ink-2">{play[k]}</dd></div>)}
                            </dl>
                            {owner && r.play_url && <a href={r.play_url} target="_blank" rel="noreferrer" className="mt-1 inline-block underline">読んだページ ↗</a>}
                          </details>
                        )}
                      </>
                    );
                  })()}
                  {sc && Object.keys(sc).length > 0 && (
                    <p className="num text-[11px] text-muted">{(Object.keys(SCORE_LABEL) as (keyof typeof SCORE_LABEL)[]).filter((k) => sc[k] !== undefined).map((k) => `${SCORE_LABEL[k]} ${sc[k]}`).join("・")}</p>
                  )}
                  <div className="flex flex-wrap gap-3 text-xs text-ink-2">
                    {owner && r.url && <a href={r.url} target="_blank" rel="noreferrer" className="underline">元を開く ↗</a>}
                    {owner && playView(r).canRead && <ReadPlay id={r.id} again={playView(r).again} />}
                    {owner && <DeleteGameRef id={r.id} />}
                  </div>
                  {owner && playReadable(r) && <SavePlayByHand id={r.id} keys={Object.keys(PLAY_READ_LABELS)} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
