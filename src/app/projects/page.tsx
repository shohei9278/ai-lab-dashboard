import Link from "next/link";
import { PageIntro } from "@/components/PageIntro";
import { ShowMore } from "@/components/ShowMore";
import { db, getSettings, type ApprovalRow, type ProjectRow, type Stage } from "@/lib/db";
import { pct } from "@/lib/format";
import { CONV, MODE_LABEL, STAGE_LABEL, allToolsDeep, ideaAuthors, ideaPriorityNow, newProjectBlock, projectTotals, targetRate } from "@/lib/loop";
import { getModel } from "@/lib/models";
import { IdeaForm } from "@/components/IdeaForm";
import { BriefForm } from "@/components/BriefForm";
import { ApiWishes } from "@/components/ApiWishes";
import { LibWishes } from "@/components/LibWishes";
import { DailyCard } from "@/components/DailyCard";
import { isOwner } from "@/lib/viewer";
import { NEEDS_STALE_DAYS, needsGroups, needsProjects } from "@/lib/needs";
import { pendingByProject, resultNote, shownStage, waitStateOf } from "@/lib/projectStatus";
import { FILTER_MAX, matchProject, parseFilter } from "@/lib/projectFilter";

export const dynamic = "force-dynamic";

const COLUMNS: { stages: Stage[]; title: string; who: string; id?: string }[] = [
  { stages: ["idea"], title: "① アイデア", who: "3社のAIが出して採点し、上位を進める" },
  { stages: ["lp"], title: "② 作成", who: "AIがLPやツールを作ってチェック。通れば自動で公開" },
  { stages: ["live"], id: "marketing", title: "③ 集客中", who: "AIがSNSに投稿して人を呼ぶ。届いていなければ集客を見直し、「続ける」になった案件は育てる" },
  { stages: ["deciding"], title: "④ 判断", who: "AIが続ける・改善・集客の見直し・撤退を決める" },
  { stages: ["continued", "killed", "rejected"], title: "⑤ 結果", who: "終わった案件。AIが教訓を残す" },
];

// 案件の一覧: アイデアから結果まで、どの段階にいるかを並べる
export default async function ProjectsPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const owner = await isOwner();
  const s = getSettings();
  // 番号・名前での絞り込み（?q=。projectFilter.ts）
  const rawQ = (await searchParams).q;
  const q = (Array.isArray(rawQ) ? rawQ[0] : rawQ ?? "").trim().slice(0, FILTER_MAX);
  const filter = parseFilter(q);
  // 来訪者に見せない案件は、来訪者の一覧から外す（guestHidden.ts）
  const all = (db().prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as ProjectRow[]).filter((p) => owner || p.guest_hidden !== 1);
  const projects = all.filter((p) => matchProject(p, filter));
  // 承認待ち（人の判断待ちか、AIの作業中かを分けて出す。開発待ちがある案件は「作成」に並べる。projectStatus.ts）
  const pending = pendingByProject();
  const lastDaily = db().prepare("SELECT message FROM events WHERE kind = 'daily' ORDER BY id DESC LIMIT 1").get() as { message: string } | undefined;
  const modeSetting = s.approvalMode === "alternate"
    ? "2つのモードに交互に割り当て"
    : s.approvalMode === "confidence"
      ? `AIの自信が${Math.round(s.autoConfidence * 100)}%以上なら自動`
      : MODE_LABEL[s.approvalMode];
  return (
    <div className="space-y-4">
      <PageIntro title="案件の一覧">AIが進めている案件を、段階ごとに並べています。押すと、その案件で何を考えて何をしたかが見られます。</PageIntro>
      <section className="space-y-2">
        {all.length > 0 && (
          // 読むだけの操作なので、来訪者も使える（data-demo-ok。GET なので入口でも止めない）
          <form method="get" action="/projects" role="search" data-demo-ok className="flex flex-wrap items-center gap-2">
            <label htmlFor="project-q" className="sr-only">番号か名前で絞り込む</label>
            <input id="project-q" name="q" type="search" defaultValue={q} maxLength={FILTER_MAX} placeholder="番号か名前（例: 66・ガチャ）" className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 py-2 text-sm sm:max-w-sm" />
            <button type="submit" data-demo-ok className="rounded-lg border border-line px-3 py-2 text-sm hover:bg-surface-2">絞り込む</button>
            {filter && <span className="basis-full text-sm text-ink-2 sm:basis-auto"><span className="num">{projects.length}</span>件<Link href="/projects" className="ml-2 text-accent underline">絞り込みをやめる</Link></span>}
          </form>
        )}
        {filter && all.length > 0 && projects.length === 0 ? (
          <div className="card p-6 text-sm text-ink-2">「{q}」に当てはまる案件はありません。番号は「66」や「#66 69」、名前は題名の一部で探せます。</div>
        ) : projects.length === 0 ? (
          <div className="card p-6 text-sm text-ink-2">
            まだ案件がありません。下の「アイデアを出す」でAIに考えさせてください。
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {COLUMNS.map((col) => {
              const items = projects.filter((p) => col.stages.includes(shownStage(p, pending.get(p.id) ?? [])));
              return (
                <div key={col.title} id={col.id} className="scroll-mt-4 space-y-2 rounded-xl bg-surface-2 p-2">
                  <div className="px-1">
                    <div className="text-sm font-bold">{col.title} <span className="num font-normal text-muted">{items.length}</span></div>
                    <div className="text-xs text-muted">{col.who}</div>
                  </div>
                  <ShowMore key={q} initial={filter ? 50 : 5} className="space-y-2">{items.map((p) => <ProjectCard key={p.id} p={p} pending={pending.get(p.id) ?? []} target={targetRate(p.kind, s)} owner={owner} />)}</ShowMore>
                </div>
              );
            })}
          </div>
        )}
        {/* 集客お休み（hold）の案件は、集客中の列に混ぜず、ある時だけ別の欄に出す */}
        {projects.some((p) => p.stage === "hold") && (
          <div className="mt-3 rounded-xl bg-surface-2 p-2">
            <div className="px-1 text-sm font-bold">集客なし <span className="num font-normal text-muted">{projects.filter((p) => p.stage === "hold").length}</span></div>
            <div className="px-1 text-xs text-muted">公開と記録は続けたまま、宣伝・判断・改善を止めている案件。再開日に自動で集客へ戻る。再開日がなければ、7日たったら集客に戻すか撤退かを決める（利用が0か、利用率が目標の半分未満とはっきりしたら、日数を待たずに撤退）。戻すと決まっても集客中に空きがなければ空きを待ち（新しい案件より先に、利用率の高い順に戻す）、7日待っても空かなければ撤退</div>
            <ul className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              {projects.filter((p) => p.stage === "hold").sort((a, b) => (a.hold_until ?? "").localeCompare(b.hold_until ?? "")).map((p) => (
                <li key={p.id}>
                  <Link href={`/projects/${p.id}`} className="card block p-3 hover:border-accent">
                    <div className="line-clamp-2 text-sm font-medium"><span className="num mr-1 text-xs font-normal text-muted">#{p.id}</span>{p.title}</div>
                    <div className="num mt-1 text-xs text-ink-2">{p.hold_until ? `${p.hold_until} に再開` : "再開日なし（7日で見直す）"}</div>
                    {/* 休んでいる理由（「広がる」で当たらなかった・訪問が少なく判断できなかった など）。戻すかを、開かずに決められるように
                        運営者が手で書いた理由も入るので、運営者にだけ出す（案件の画面の来訪者向けの表示と同じ。PR #235 の ai-review の指摘） */}
                    {owner && p.hold_reason && <div className="mt-1 line-clamp-2 text-xs text-muted">{p.hold_reason}</div>}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {/* 新しいアイデア: 毎日の自動実行と、テーマを決めて今すぐ出させる操作（ホームから移した） */}
      <section id="ideas" className="scroll-mt-4 space-y-2">
        <h2 className="font-bold">アイデア出し</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <DailyCard
            enabled={s.dailyEnabled}
            hour={s.dailyHour}
            lastRun={s.lastDailyRun}
            lastMessage={lastDaily?.message ?? null}
            count={s.dailyIdeaCount}
            keep={s.dailyKeep}
            modeLabel={modeSetting}
          />
          <IdeaForm authors={ideaAuthors().map((id) => getModel(id).label)} blocked={newProjectBlock()} allDeep={allToolsDeep()} priority={ideaPriorityNow()} perModel={s.dailyIdeaCount} />
          {/* 運営者の企画から案件を作る（運営者だけ。11/30 に運営者が決めた） */}
          {owner && <BriefForm />}
        </div>
        <NeedsQueue />
        <ApiWishes />
        <LibWishes />
      </section>
    </div>
  );
}

function ProjectCard({ p, pending, target, owner }: { p: ProjectRow; pending: ApprovalRow[]; target: number; owner: boolean }) {
  const wait = waitStateOf(pending);
  const note = resultNote(p);
  const t = ["live", "deciding", "continued", "killed"].includes(p.stage) ? projectTotals(p.id) : null;
  const result = p.stage === "continued" ? { c: "var(--good)", i: "✓" } : p.stage === "killed" ? { c: "var(--critical)", i: "✕" } : p.stage === "rejected" ? { c: "var(--muted)", i: "–" } : null;
  return (
    <Link href={`/projects/${p.id}`} className="card block space-y-1 p-3 hover:border-accent">
      {/* タイトルは幅いっぱいに使い、タグはその下に並べる（タグが多くてもタイトルが潰れないように） */}
      <div className="line-clamp-2 text-sm font-medium"><span className="num mr-1 text-xs font-normal text-muted">#{p.id}</span>{p.title}</div>
      <div className="flex flex-wrap gap-1">
        {p.kind === "tool" && <span className="rounded border border-line px-1 text-[10px] text-ink-2">ツール</span>}
        {/* 印は進め方のモードだけにする（「AIだけで公開」は結果なので、下の行に出す。11/28 に運営者が、ステータスが分かりづらいと言った） */}
        <span className="rounded border border-line px-1 text-[10px] text-ink-2">{MODE_LABEL[p.mode]}</span>
        {/* 当たり（「広がる」の判定で当たった・継続）は、育てる段階とは分けて出す（12/15 に運営者が決めた。一覧で当たりが分からなかった） */}
        {(p.spread_hit === 1 || p.stage === "continued") && <span className="rounded px-1 text-[10px] font-bold" style={{ background: "var(--surface-2)", color: "var(--good)" }}>当たり</span>}
        {!!p.growth_phase && <span className="rounded border border-line px-1 text-[10px]" style={{ color: "var(--good)" }}>育成中</span>}
        {p.demo ? <span className="rounded border border-line px-1 text-[10px] text-muted">デモ</span> : null}
      </div>
      <div className="line-clamp-2 text-xs text-ink-2">{p.target}</div>
      {t && (
        <div className="num text-xs text-ink-2">
          訪問 {t.visits} / {CONV[p.kind].noun} {t.signups}（<span style={{ color: t.rate >= target ? "var(--good)" : "var(--text-2)" }}>{pct(t.rate, 1)}</span>）
        </div>
      )}
      {p.improve_count > 0 && <div className="text-xs text-ink-2">改善 {p.improve_count}回（第{p.lp_version}版）</div>}
      {/* 人の判断が要るものと、AIが自動で進めている作業（ルーティンが作る・直す開発待ち）を分ける */}
      {wait?.kind === "human" && <div className="text-xs font-medium text-accent">● {owner ? "あなたの判断待ち" : "運営者の判断待ち"}</div>}
      {wait?.kind === "ai" && <div className="text-xs text-ink-2">● AIが作業中（{wait.working ? "Claude Code が作っています" : "Claude Code が作る順番を待っています"}）</div>}
      {/* AI が公開を予約しただけの案件（まだ公開していない）は出さない（予約公開。PR #285 の ai-review の指摘） */}
      {!!p.auto_published && !(p.stage === "lp" && p.publish_at) && (p.human_review
        ? <div className="text-xs text-muted">AIだけで公開（確認済み）</div>
        : <div className="text-xs font-medium text-accent">● {owner ? "AIだけで公開（あとから確認してください）" : "AIだけで公開（運営者の確認待ち）"}</div>)}
      {result && <div className="text-xs font-medium" style={{ color: result.c }}>{result.i} {STAGE_LABEL[p.stage]}{note ? `（${note}）` : ""}</div>}
    </Link>
  );
}

// 人の作業待ち: 人が許す仕組み（保存の場所・API・AIなど）や、人が用意するものが要るじっくり案件を、要るものの種類ごとにまとめる（何を許せば・用意すれば、どの案件が動くか）
function NeedsQueue() {
  const list = needsProjects().filter((p) => !p.demo);
  if (!list.length) return null;
  const groups = needsGroups(list);
  return (
    <div className="card space-y-3 p-4">
      <div>
        <h3 className="font-bold">人の作業待ち（{list.length}件）</h3>
        <p className="text-xs text-muted">作るのに、人が許す仕組み（その場で AI・みんなで共有する保存・外部の API）や、人が用意するもの（素材など）が要るじっくり案件です。要るものの種類ごとに、どの案件が待っているかを出しています（多いものから作ると、たくさんの案件が動き出します）。用意できたら、案件の画面で「済み」にすると作り始めます。{NEEDS_STALE_DAYS}日以上手が付いていない案件は、見送りの候補です。</p>
      </div>
      {groups.map((g) => (
        <div key={g.kind}>
          <div className="text-sm font-medium">{g.label}（{g.projects.length}件）<span className="ml-1 text-xs font-normal text-muted">{g.hint}</span></div>
          <ul className="mt-1 space-y-1 text-sm">
            {g.projects.map((p) => (
              <li key={`${g.kind}-${p.id}`}>
                <span className="num mr-1 text-xs text-muted">#{p.id}</span>
                <Link href={`/projects/${p.id}`} className="text-accent underline">{p.title}</Link>
                <span className="text-ink-2">: {p.what}{p.days >= NEEDS_STALE_DAYS ? <span style={{ color: "var(--warning)" }}>（{p.days}日手が付いていない・見送りの候補）</span> : null}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
