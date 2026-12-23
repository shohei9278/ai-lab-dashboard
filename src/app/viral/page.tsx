import { HIDDEN, isOwner } from "@/lib/viewer";
import { ShowMore } from "@/components/ShowMore";
import { PageIntro } from "@/components/PageIntro";
import { GrowthTabs } from "@/components/LabTabs";
import { getSettings } from "@/lib/db";
import { jstDateTime } from "@/lib/format";
import { microlinkPerDay } from "@/lib/microlinkShot";
import { VIRAL_GAME_QUERIES, VIRAL_GAME_QUERIES_EN, VIRAL_MANUAL_FIRST, VIRAL_MIN_LIKES, VIRAL_SEARCH_HOUR, VIRAL_SHOT_DAYS, VIRAL_PICKS, VIRAL_QUERIES, VIRAL_QUERIES_EN, listViral } from "@/lib/viralPosts";
import { searchConfigured, searchReadCostUsd, searchVia } from "@/lib/xPost";
import { WANT_QUERIES, listWants } from "@/lib/userWants";
import Link from "next/link";
import { AddViral, DeleteViral, DeleteWant, SearchControls, ViralBookmarklet } from "./ViralActions";
import { FormCard } from "./FormCard";
import { TrendCard } from "./TrendCard";

export const dynamic = "force-dynamic";

const num = (n: number | null) => (n === null ? "—" : n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : n.toLocaleString("ja-JP"));

// 話題の個人開発の投稿
export default async function ViralPage() {
  const s = getSettings();
  const ready = searchConfigured();
  // 読み取り先（外の読み取りサービス TwitterAPIs の鍵があればそれ、なければ X の公式。12/7 に運営者が決めた。12/21 に twitterapi.io から乗り換えた）
  const via = searchVia();
  const owner = await isOwner();
  // 来た人には、他人の投稿の本文と「欲しい」の声の元の投稿を伏せる（AIのまとめと数字は出す）
  const rows = listViral().map((r) => (owner ? r : { ...r, text: r.text ? HIDDEN : r.text, author: r.author ? HIDDEN : r.author, url: "" }));
  const ok = rows.filter((r) => r.status === "ok");
  const waiting = rows.filter((r) => r.status === "queued").length;
  // 遊んでいる画面を、反応の画像・動画から読めた投稿（12/8）。これか、リンク先の画面を撮った投稿だけが、アイデア出しに渡る
  const played = (r: (typeof ok)[number]) => !!r.a?.play && !("none" in r.a.play);
  const playN = ok.filter(played).length;
  // リンク先の画面を撮った投稿の数
  const shotN = ok.filter((r) => r.page_shot === 1).length;
  // まだ撮っていない投稿のうち、撮り直しの対象（直近60日で、運営者が入れた投稿か、外のサービスで撮るようにしてから取り込んだ自動の検索の投稿）だけを、待ちとして数える
  const shotWait = ok.filter((r) => r.page_shot == null && r.shot_window).length;
  // アイデア出しに渡したことがある投稿・声の数（12/4 に運営者が決めた）
  const usedN = ok.filter((r) => r.idea_used_at).length;
  const wants = listWants().map((w) => (owner ? w : { ...w, text: HIDDEN, url: "" }));
  const wantsUsedN = wants.filter((w) => w.idea_used_at).length;
  return (
    <div className="space-y-6">
      <PageIntro title="話題の投稿">
        Xでよく伸びた個人開発の投稿と、「こういうの欲しい」という声を集めます。伸びた投稿は、AIが「なぜ伸びたか」をまとめ、SNSの投稿の書き方・LPの見せ方・アイデア出しの参考に使います（何が受けたかは別の題材に応用しますが、同じアプリは作らせません）。
        「欲しい」の声は、ねらいが「役に立つ」「需要を確かめる」の案を出すときに、まだ渡していない声から先にアイデア出しに渡し、声から生まれた案件には元の声を残します。どちらも拾うだけで、投稿者への返信やメンションはしません。画像と、リンク先の画面は保存しません。
      </PageIntro>
      <GrowthTabs current="/viral" />

      <div className="grid gap-4 md:grid-cols-2">
        <section className="card space-y-3 p-4">
          <h2 className="font-bold">見つけた投稿を入れる</h2>
          <p className="text-xs text-muted">Xで「これは」と思った投稿を開いて、ブックマークバーのボタンを押します。読み取りは無料で、まとめのAIに1件数円かかります。本文のリンク先のページの題名と説明・最初の画面も読みます。ここで入れた投稿は、リンク先の画面を撮れたものなら、いいねの数に関係なく、まだ渡していないものから先にアイデア出しに渡します（60日まで）。SNSの投稿やページの参考にも、新しい{VIRAL_MANUAL_FIRST}件までを先に使います。</p>
          <ViralBookmarklet />
          <AddViral />
        </section>
        <section className="card space-y-3 p-4">
          <h2 className="font-bold">定期の自動検索</h2>
          <p className="text-xs text-muted">
            前回の検索の日から決めた日数ごとに、朝{VIRAL_SEARCH_HOUR}時（日本時間）に検索します。取り込んだ投稿は、本文のリンク先の最初の画面を外の画面撮影サービス（Microlink）で撮り、AIが本文・画像・リンク先の題名と説明・実際の画面を見てまとめます（知らない人のリンクを、このサーバーの中では開きません。Microlink に送るのはリンクの URL だけで、撮った画面は保存しません）。撮れるのは1日{microlinkPerDay()}件までで、上限や混み合いで見送った投稿は、翌日以降、枠が空いたときに順に撮ります（運営者が入れた投稿が先。取り込んでから{VIRAL_SHOT_DAYS}日まで。リンクがない・開けなかった投稿と、外のサービスで撮るようにする前（12/5 11:45 まで）に取り込んだ自動の検索の投稿は撮りません）。アイデア出しは検索を待たず、それまでにまとめ終えた投稿のうち、リンク先の画面を撮れたものを使います。
            話題の投稿は、伸びたあとに読めるよう、生まれてから{s.viralLagDays}日以上たった投稿を読みます。前回読み終えた所から読むので、同じ投稿を読み直さず、読み落としもしません（日数を増やしたときは、増やした日数ぶん、話題の投稿を読まない日が続きます）。
            日本語は、作った人の投稿（「個人開発」「リリースしました」など）・使った人のシェア（診断・メーカーなど）・便利なものの紹介（「神ツール」など）・遊び（「ゲーム作りました」「#unity1week」など）・毎日遊ぶもの（「日替わり」など）・収益化の話・個人が作ったものを置く場所（github.io・vercel.app など）へのリンク・占いや心理テスト・クイズ・AIで作ったもの・メーカーの {VIRAL_QUERIES.length}種類を読みます。
            アイデアの参考に、海外で伸びた英語の投稿（作って公開したツール・ブラウザゲーム・結果を見せ合う遊び）も {VIRAL_QUERIES_EN.length}種類読みます。
            いいね{VIRAL_MIN_LIKES}以上のものから、反応の大きい順に、日本語は最大{VIRAL_PICKS.ja}件・英語は最大{VIRAL_PICKS.en}件を取り込みます（日本語の投稿が埋もれないよう、分けて選びます）。
            続けて「〇〇できるアプリ欲しい」などの声と、「〇〇の管理が面倒」のような困りごと（{WANT_QUERIES.length}種類）を読み、いいね5以上のものからAIがプロダクトの需要だけを残します。{via === "twitterapis" ? "読み取りは、外の読み取りサービス TwitterAPIs（X の公式ではない）で、1回（約20件）$0.0008 です。" : "X の API は、読んだ投稿1件ごとに $0.005 かかります。"}
            {` 「ゲームの公開の投稿だけ読む」をオンにすると、ゲームの公開の言葉（「ゲーム作りました」「ブラウザゲーム」「#unity1week」・個人のゲームを置く場所へのリンクなど）の日本語${VIRAL_GAME_QUERIES.length}種類と英語${VIRAL_GAME_QUERIES_EN.length}種類だけを読み、「欲しい」の声は読みません（外の読み取りサービスがなくなり、X の公式で全部を読むと1回約1,000円かかるため。12/23 に運営者が決めた）。${s.viralGameOnly ? "今はオンです。" : "今はオフです。"}`}
            {s.lastViralSearch ? ` 前回: ${jstDateTime(s.lastViralSearch)}` : " まだ検索していません。"}
          </p>
          {!ready && <p className="text-xs" style={{ color: "var(--critical)" }}>X の APIキーも TwitterAPIs の鍵も設定されていないため、検索できません。</p>}
          <SearchControls enabled={s.viralSearch} everyDays={s.viralEveryDays} hour={VIRAL_SEARCH_HOUR} perQuery={s.viralPerQuery} lagDays={s.viralLagDays} wantsPerQuery={s.wantsPerQuery} viralQueries={VIRAL_QUERIES.length + VIRAL_QUERIES_EN.length} gameQueries={VIRAL_GAME_QUERIES.length + VIRAL_GAME_QUERIES_EN.length} gameOnly={s.viralGameOnly} wantQueries={WANT_QUERIES.length} ready={ready} readUsd={searchReadCostUsd()} />
        </section>
      </div>

      {/* 伸びるものの傾向は AI の出力（反応から作った文が入りうる）なので、運営者だけに見せる（CLAUDE.md の来訪者の決まり。PR #349 の ai-review の指摘） */}
      {owner && <TrendCard />}
      {/* 型の名前と説明も、他人の投稿から AI が書いた文なので、同じく運営者だけ */}
      {owner && <FormCard />}

      <section className="space-y-2">
        <h2 className="font-bold">「欲しい」の声（{wants.length}件）</h2>
        {wants.length > 0 && <p className="text-xs text-muted">アイデア出しに渡したことがある声 {wantsUsedN}件（ねらいが「役に立つ」「需要を確かめる」の案を出すときに、まだ渡していない声から先に渡します）</p>}
        {wants.length === 0 ? (
          <div className="card p-6 text-sm text-ink-2">まだありません。次にアイデアを出す日の検索か「今すぐ検索する」で集まります。</div>
        ) : (
          <div className="card overflow-x-auto">
            <ShowMore as="table" initial={10} className="w-full text-sm" head={<thead className="text-left text-xs text-muted">
                <tr><th className="px-3 py-2">困りごと・欲しいもの</th><th className="px-3 py-2">誰が</th><th className="px-3 py-2 text-right">いいね</th><th className="px-3 py-2">アイデア出し</th><th className="px-3 py-2">案件</th><th className="px-3 py-2" /></tr>
              </thead>}>
                {wants.map((w) => (
                  <tr key={w.id} className="border-t border-line align-top">
                    <td className="min-w-[14em] px-3 py-2">
                      {w.problem}
                      <details className="mt-1 text-xs text-muted"><summary className="cursor-pointer">元の投稿</summary><p className="mt-1 whitespace-pre-wrap">{w.text}</p></details>
                    </td>
                    <td className="min-w-[7em] px-3 py-2 text-xs text-ink-2">{w.who}</td>
                    <td className="num px-3 py-2 text-right">{num(w.likes)}</td>
                    <td className="min-w-[6em] px-3 py-2 text-xs">{w.idea_used_at ? <span title="最後にアイデア出しに渡した日時">💡 {jstDateTime(w.idea_used_at)}</span> : <span className="text-muted">まだ</span>}</td>
                    <td className="px-3 py-2 text-xs">{w.project_id ? <Link href={`/projects/${w.project_id}`} className="text-accent underline">#{w.project_id} {w.project_title}</Link> : <span className="text-muted">まだ</span>}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">
                      {w.url && <><a href={w.url} target="_blank" rel="noreferrer" className="text-accent underline">投稿 ↗</a>{" "}</>}
                      {!w.project_id && <DeleteWant id={w.id} />}
                    </td>
                  </tr>
                ))}
            </ShowMore>
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">集めた投稿（{ok.length}件{waiting ? `・まとめ中 ${waiting}件` : ""}）</h2>
        <p className="text-xs text-muted">リンク先の画面を撮った投稿 {shotN}件・反応の画像や動画で遊んでいる画面を見た投稿 {playN}件（アイデア出しに渡すのは、どちらかがある投稿と、あなたが入れた投稿）{shotWait ? `・まだ撮っていない ${shotWait}件（枠が空いたときに順に撮ります）` : ""}・アイデア出しに渡したことがある投稿 {usedN}件</p>
        {rows.length === 0 ? (
          <div className="card p-6 text-sm text-ink-2">まだありません。</div>
        ) : (
          <ShowMore as="ul" initial={10} className="grid gap-3 lg:grid-cols-2">
            {rows.map((r) => (
              <li key={r.id} className="card space-y-2 p-4 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted">
                  <span>{owner ? (r.author ?? "（読み込み中）") : "（デモ表示）投稿者と本文は伏せています"}・{r.source === "search" ? "自動検索" : "手動"}{r.posted_at ? `・${jstDateTime(r.posted_at)}` : ""}</span>
                  <span className="flex gap-3">
                    {r.url && <a href={r.url} target="_blank" rel="noreferrer" className="text-accent underline">投稿を見る ↗</a>}
                    <DeleteViral id={r.id} />
                  </span>
                </div>
                {owner && r.text && <p className="line-clamp-3 whitespace-pre-wrap">{r.text}</p>}
                <div className="num flex flex-wrap gap-x-4 text-xs text-ink-2">
                  <span>いいね {num(r.likes)}</span>
                  <span>リポスト {num(r.reposts)}</span>
                  <span>ブックマーク {num(r.bookmarks)}</span>
                  <span>表示 {num(r.views)}</span>
                  {r.images ? <span>画像 {r.images}枚</span> : null}
                </div>
                {r.status === "ok" && <ShotBadge shot={r.page_shot ?? null} old={!r.shot_window} autoBefore={!!r.auto_before} played={played(r)} manual={r.source === "manual"} />}
                {r.status === "ok" && <IdeaUsed at={r.idea_used_at ?? null} />}
                {r.status === "queued" && <p className="text-xs text-muted">AIがまとめています…</p>}
                {r.status === "error" && <p className="text-xs" style={{ color: "var(--critical)" }}>{r.error}</p>}
                {r.a && r.status === "ok" && (
                  <dl className="grid grid-cols-[5.5em_1fr] gap-x-2 gap-y-1 border-t border-line pt-2 text-xs">
                    <dt className="text-muted">種類</dt><dd>{r.a.type === "share" ? "使った人の結果のシェア" : "作った人の紹介"}</dd>
                    <dt className="text-muted">分野・形</dt><dd>{r.a.genre}・{r.a.format}</dd>
                    {r.a.app && <><dt className="text-muted">どんなアプリか</dt><dd>{r.a.app}</dd></>}
                    <dt className="text-muted">伸びた理由</dt><dd>{r.a.why}</dd>
                    <dt className="text-muted">言葉の型</dt><dd>{r.a.hook}</dd>
                    <dt className="text-muted">見せ方</dt><dd>{r.a.visual}</dd>
                    {/* 他人の投稿の画像・動画から書いた文なので、運営者だけに見せる */}
                    {owner && r.a.play && !("none" in r.a.play) && <><dt className="text-muted">遊んでいる画面</dt><dd className="space-y-1">{([["見せ方", r.a.play.eye], ["動き", r.a.play.motion], ["光と質感", r.a.play.surface], ["シェアされる瞬間", r.a.play.share], ["応用", r.a.play.apply]] as const).filter(([, v]) => v).map(([k, v]) => <p key={k}><span className="text-muted">{k}: </span>{v}</p>)}</dd></>}
                    <dt className="text-muted">活かせること</dt><dd>{r.a.takeaway}</dd>
                    <dt className="text-muted">切り口</dt><dd>{r.a.angle}</dd>
                  </dl>
                )}
              </li>
            ))}
          </ShowMore>
        )}
      </section>
    </div>
  );
}

// リンク先の画面を撮ったかの印（撮った投稿だけがアイデア出しに渡る。12/4 に運営者が決めた）
// old: 撮り直しの対象でない投稿（もう撮らないので、「枠が空いたときに撮る」と出さない）
// autoBefore: 外のサービスで撮るようにする前に取り込んだ、自動の検索の投稿（撮らない。12/5 に運営者が決めた）
function ShotBadge({ shot, old, autoBefore, played, manual }: { shot: number | null; old: boolean; autoBefore: boolean; played: boolean; manual: boolean }) {
  const [label, color] =
    played ? [`📷 反応の画像・動画で、遊んでいる画面を見た${shot === 1 ? "・リンク先の画面も撮った" : ""}（アイデア出しに渡す）`, "var(--good)"]
    : shot === 1 ? ["📷 リンク先の画面を撮った（アイデア出しに渡す）", "var(--good)"]
    : shot === 0 && manual ? ["画面は撮れなかった（反応の画像・動画を読む。読めなくても、あなたが入れた投稿なので、画面は見ていないと添えてアイデア出しに渡す）", "var(--muted)"]
    : shot === 0 ? ["画面は撮れなかった（リンクがない・開けなかった。アイデア出しには渡さない）", "var(--muted)"]
    : old && autoBefore ? ["画面は撮っていない（外のサービスで撮るようにする前に取り込んだ自動の検索の投稿なので、撮らない）", "var(--muted)"]
    : old ? [`画面は撮っていない（取り込んでから${VIRAL_SHOT_DAYS}日を過ぎたので、もう撮らない）`, "var(--muted)"]
    : ["画面はまだ撮っていない（枠が空いたときに順に撮る）", "var(--muted)"];
  return <p className="text-xs font-medium" style={{ color }} data-shot={shot ?? "none"}>{label}</p>;
}

// アイデア出しに渡したことがあるかの印（最後に渡した日時。12/4 に運営者が決めた）
function IdeaUsed({ at }: { at: string | null }) {
  return at
    ? <p className="text-xs text-ink-2" data-idea-used="yes">💡 アイデア出しに渡した（最後: {jstDateTime(at)}）</p>
    : <p className="text-xs text-muted" data-idea-used="no">アイデア出しにはまだ渡していない</p>;
}
