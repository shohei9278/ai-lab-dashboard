"use client";

import Link from "next/link";
import { useState } from "react";
import { ActionButton, BusyNote, useLoopAction } from "./LoopAction";
import { ToolAssetsPanel, type PanelAsset, type PanelWant } from "./ToolAssetsPanel";
import { DecisionCard } from "./DecisionCard";
import { jstDateTime } from "@/lib/format";
import { plainIssue } from "@/lib/issueText";
import { fixInstruction, pageOnlyIssues } from "@/lib/fixText";
import { hasUnpublishedVersion, versionLabel } from "@/lib/versionLabel";
import { FUN_NOTE_MAX, INSTRUCTION_MAX } from "@/lib/limits";
import { SPREAD_CUTOFF_HOUR, SPREAD_PUBLISH_HOUR } from "@/lib/publishSchedule";
import type { MockView } from "@/lib/mockStage";

export type ApprovalView = {
  id: number;
  kind: "idea" | "publish" | "decision" | "data" | "dev" | "core" | "mock";
  proposal: string;
  reason: string;
  createdAt: string;
  project: { id: number; title: string; target: string; problem: string; solution: string; hypothesis: string; confidence: number | null; demo: boolean; kind: "lp" | "tool"; lpVersion: number; publicVersion: number | null; deep: boolean; problemLabel: string };
  // じっくり案件のデータの確認。sample（中身の例）は運営者にだけ入る
  // error: 下書きに失敗したとき（id は null）。owner: 運営者が見ているか（データを自分で入れられる）
  data?: { id: number | null; count: number; groups: number; note: string; fields: { key: string; label: string; kind: "fact" | "view" }[]; sample?: Record<string, unknown>[]; error?: string; owner: boolean;
    // goal: 要る件数と抜けてはいけないもの / from: 出どころと確かめたこと / sources・wait: まだデータがないときの、使えそうな公開の表と、待っている相手（dataRoutine.ts）
    goal?: string; from?: { sources: DataSource[]; checks: string; credit: string; explained?: Record<string, string>; gaps?: string[] }; sources?: DataSource[];
    wait?: { kind: "routine"; at: string | null; working: boolean; url: string | null } | { kind: "human"; failed?: string } };
  // アイデアの採用で、設計書を書くルーティンが、書く前の下調べで「作らない方がよい」と止めたもの（理由は reason）
  stop?: true;
  // アイデアの採用で、案を選ぶルーティンが、3社の点では選ばれなかった案を推したもの（理由は reason）
  oshi?: true;
  // じっくり案件の開発待ち（Claude Code で作る）。設計書と依頼文は運営者にだけ入る
  dev?: { owner: boolean; design: string; request: string; instruction: string | null; hasData: boolean; hasTool: boolean; assets: PanelAsset[]; wants?: PanelWant[]; routine: { configured: boolean; at: string | null; url: string | null; working: boolean; stopped?: string | null; retryable: boolean } };
  // 公開の承認で、ツールに添えた決まり（運営者にだけ入る）。承認すると、今のコードとこの決まりの組み合わせを承認する（toolAi.ts）
  // ai: その場で AI の指示。shared: みんなで共有する保存の選択肢・スコアの決まり
  // digest: カードに出したコードと決まりの組み合わせの印（承認のときに送り、今のものと合うときだけ承認する）
  gates?: {
    digest: string;
    ai?: { instruction: string; inputMax: number; outputMax: number; approved: boolean };
    shared?: { choices?: string[]; score?: { order: "desc" | "asc"; min: number; max: number }; polls?: { questions: number; choices: number }; approved: boolean };
  };
  // 窓口（window.labAi・window.labShared）を使っているのに、決まりが添えられていない仕組みの呼び名（運営者にだけ入る。toolAi.ts の gatesMissing）
  // ever: この案件で前に決まりを承認したことがある（作り直しで外れた）
  gateMissing?: { labels: string[]; ever: boolean };
  // 「広がる」の初めての公開: 人が遊んで面白いかを確かめる（funCheck.ts）。moment: 設計書の売りの瞬間（運営者にだけ入る）
  funCheck?: { moment: string | null };
  // AI が書いた当たりの芯の確認（loop.ts の askHitCore）。text: 芯の文 / lesson: 当たった理由の教訓
  core?: { text: string; lesson: string | null; max: number };
  // 作り込む前のモック（mockStage.ts）。design は運営者にだけ入る。rounds: 「直してもう一度」を送った回数（max まで）
  mock?: MockView;
  // 「広がる」の初めての公開: カードで動画を見て承認する（承認すると、この動画を公開に使う動画として確かめたことにする。12/29 に運営者が決めた。playVideo.ts）
  // video: その版の公開に使う動画（まだなければ null）。making: いま作っている。note: 案件に書いた動画の指示
  publishVideo?: { video: { id: number; file: string; hook: string; routine: boolean; confirmed: boolean } | null; making: boolean; note: string | null };
  // 当たりの次の作品の初めての公開なら、元の作品の番号（承認しても、元が落ち始めた夜まで待つ）
  nextWorkOf?: number;
  // シリーズの作品の公開のとき、その元の当たり（見送るときに、シリーズを打ち切れる）
  seriesOf?: number;
  conv: { noun: string; rate: string }; // 成果の呼び方（事前登録LPは登録、動くツールは利用）
  decision?: { confidence: number; nextAction: string };
  review?: { ok: boolean; issues: string[] };
  totals?: { visits: number; signups: number; rate: number; adSpendJpy: number; simulated: boolean };
  targetRate: number;
  // 判断の2段階用。others と debate は、最初の判断を記録したあとにだけ入る
  judge?: {
    adBudgetJpy: number;
    lpVersion: number;
    primaryModel: string;
    primaryDecision: string;
    initialChoice: string | null;
    others: { modelId: string; label: string; provider: string; decision: string | null; confidence: number | null; reason: string | null; error: string | null }[];
    othersPending: boolean;
    debate: { status: string; issue?: string; missingInfo?: string; positions?: { label: string; provider: string; first: string; final: string; argument: string; changed: boolean }[] } | null;
  };
};

const KIND = {
  idea: { label: "アイデアの採用", approve: "このアイデアで進める", after: "承認すると、AIがLP（動くツールの場合はツール本体も）を作ります。", busy: "AIが作っています…" },
  oshi: { label: "ルーティンの推し", approve: "作る", after: "承認すると作り始めます（今ない仕組みが要る案は、仕組み待ちにして提案箱に入れます）。修正を指示すると、その指示を設計書の材料に足して作り始めます。却下すると見送ります。", busy: "処理しています…" },
  stop: { label: "下調べで止めた案", approve: "このまま作る", after: "承認すると、止めずに設計書を書きます。修正を指示すると、指示に沿って設計書を書きます（アイデアも合わせて直します）。却下すると見送ります。", busy: "処理しています…" },
  data: { label: "データの確認", approve: "このデータで作る", after: "承認すると、AIがこのデータを使ってツールを作ります（そのあと、公開の承認があります）。修正を指示すると、データを作り直します。", busy: "AIがツールを作っています…" },
  dev: { label: "開発（Claude Code）", approve: "", after: "依頼文を Claude Code に貼って作り、できたツールのHTMLを入れると、チェック・動作の確かめ・紹介ページづくりをして、公開の判断待ちに出します。修正を指示すると、AIが設計書を直します（指示でツールの中身が変わるときは、案件の解決策・名前なども合わせて直します）。", busy: "処理しています…" },
  mock: { label: "作り込む前のモック", approve: "作り込む", after: "作り込むと、ツールを作るルーティンが本番のツールを作ります（モックは確かめ済みの部品として渡します）。直してもう一度を指示すると、設計書のルーティンが設計書とモックを書き直し、またここに出ます。却下すると見送ります。", busy: "処理しています…" },
  core: { label: "当たった芯の確認", approve: "この芯で進める", after: "承認すると、この芯でシリーズ・学んだ新作・大きめの更新の案を考えます。言い直すと、書いた文がそのまま芯になります。却下すると、芯なしで進めます。確かめるまで、この作品の次の作品と更新の案は考えません。", busy: "処理しています…" },
  publish: { label: "公開", approve: "公開して集客を始める", after: "承認すると公開されて「集客中」になります（広告の出稿は手動）。", busy: "処理しています…" },
  decision: {
    label: "AIの判断",
    approve: "この判断に従う",
    after: "承認すると判断が実行されます（改善ならAIがLPやツールを作り直し、続ける・撤退ならAIが教訓をメモします）。",
    busy: "AIが処理しています…",
  },
} as const;

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function ApprovalCard({ a }: { a: ApprovalView }) {
  if (a.kind === "decision" && a.judge) return <DecisionCard a={a} />;
  return <SimpleApprovalCard a={a} />;
}

function SimpleApprovalCard({ a }: { a: ApprovalView }) {
  const { run, busy, error } = useLoopAction();
  const [revising, setRevising] = useState(false);
  const [comment, setComment] = useState("");
  // 却下の理由（任意。12/12 に運営者が決めた。承認の記録と経過に残り、見送った案件はアイデア出しの「既にある案件」に理由を添えて渡す）
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  // シリーズの作品を見送るときに、元の当たりのシリーズ（題材替え）を打ち切る（12/20 に運営者が決めた）
  const [endSeries, setEndSeries] = useState(false);
  // 遊んでみた感想（任意。「広がる」の初めての公開だけ。承認と一緒に送り、教訓として AI に渡す。12/16 に運営者が決めた）
  const [feel, setFeel] = useState("");
  // 公開の時刻（予約公開。初めて公開するときだけ。空ならすぐ公開。publishSchedule.ts。12/2 に運営者が決めた）
  const canSchedule = a.kind === "publish" && a.project.publicVersion === null && !a.project.demo;
  // 公開の時: now = 今すぐ / ai = 時刻を AI に任せる（全自動と同じ決め方。12/5 に運営者が決めた）/ time = 運営者が時刻を決める
  // 「広がる」の初めての公開（当たりの次の作品を除く）は、毎日19時に予約するのを初めの選択にする（12/23 に運営者が決めた。サーバーは "ai" を19時の予約にする）
  const spreadFirst = canSchedule && a.funCheck !== undefined && a.nextWorkOf === undefined;
  const [when, setWhen] = useState<"now" | "ai" | "time">(spreadFirst ? "ai" : "now");
  const scheduling = when === "time";
  const [publishAt, setPublishAt] = useState("");
  const publishAtJst = scheduling && publishAt ? toJst(publishAt) : undefined;
  const k = a.stop ? KIND.stop : a.oshi ? KIND.oshi : KIND[a.kind];

  // 時刻を決めて公開するのに、時刻が日本時間に直せないときは、承認を送らない（時刻なしで送ると、すぐ公開になるため。PR #285 の ai-review の指摘）
  const badTime = scheduling && !publishAtJst;
  // 「広がる」の初めての公開は、動画ができてカードで見るまで承認しない（サーバーも断る。playVideo.ts）
  const videoMissing = a.kind === "publish" && !!a.publishVideo && !a.publishVideo.video;
  const send = (decision: "approve" | "reject" | "revise", label: string) =>
    decision === "approve" && badTime ? undefined :
    // その場で AI を呼ぶツールの公開は、カードに出したコードと指示の印も送る（承認を押すまでに変わっていたら、サーバーが承認しない）
    run(label, { action: "decide", approvalId: a.id, decision, comment: decision === "revise" ? comment : decision === "reject" ? reason.trim() || undefined : undefined, funNote: a.funCheck ? feel.trim() || undefined : undefined, videoId: decision === "approve" ? a.publishVideo?.video?.id : undefined, endSeries: decision === "reject" && a.seriesOf !== undefined && endSeries ? true : undefined, aiDigest: decision === "approve" ? a.gates?.digest : undefined, publishAt: decision === "approve" ? (when === "ai" && canSchedule ? "ai" : publishAtJst) : undefined });

  return (
    <article className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span className="rounded border border-line px-1.5 py-0.5 text-ink-2">{k.label}</span>
        <span className="rounded bg-surface-2 px-1.5 py-0.5 text-ink-2">{a.project.kind === "tool" ? "動くツール" : "事前登録LP"}</span>
        <Link href={`/projects/${a.project.id}`} className="text-accent underline"><span className="num">#{a.project.id}</span> {a.project.title}</Link>
        {a.project.demo && <span className="rounded border border-line bg-surface-2 px-1.5 py-0.5">デモ</span>}
        <span className="num">{jstDateTime(a.createdAt)}</span>
      </div>

      <div>
        <div className="text-xs text-muted">AIの提案</div>
        <h3 className="font-bold">{a.proposal}</h3>
        <p className={`mt-1 text-sm text-ink-2${a.stop || a.oshi ? " whitespace-pre-wrap" : ""}`}>{shortReason(a)}</p>
      </div>

      {a.kind === "idea" && (
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <Item label="誰向け">{a.project.target}</Item>
          <Item label={a.project.problemLabel}>{a.project.problem}</Item>
          <Item label="解決策">{a.project.solution}</Item>
          <Item label="検証する仮説">{a.project.hypothesis}</Item>
          {a.project.confidence !== null && <Item label="AIの自信度">{Math.round(a.project.confidence * 100)}%</Item>}
        </dl>
      )}

      {a.kind === "core" && a.core && (
        <dl className="grid gap-2 text-sm">
          <Item label="AI が書いた芯">{a.core.text}</Item>
          {a.core.lesson && <Item label="当たった理由（教訓）">{a.core.lesson}</Item>}
        </dl>
      )}
      {a.kind === "data" && a.data && <DataCheck d={a.data} approvalId={a.id} />}
      {a.kind === "mock" && a.mock && <MockBox m={a.mock} approvalId={a.id} />}
      {a.kind === "dev" && a.dev && <DevBox d={a.dev} approvalId={a.id} projectId={a.project.id} />}

      {a.kind === "publish" && (
        <div className="space-y-2">
          {a.publishVideo && <PublishVideoBox v={a.publishVideo} projectId={a.project.id} />}
          {a.review && (
            <div className="text-sm">
              {a.review.ok ? (
                <span style={{ color: "var(--good)" }}>✓ AIのチェック: 誇大表現・架空の実績などの問題なし</span>
              ) : (
                <div style={{ color: "var(--critical)" }}>
                  ! AIのチェックで問題が残っています
                  <ul className="ml-5 list-disc text-ink-2">{a.review.issues.map((x) => <li key={x}>{plainIssue(x)}</li>)}</ul>
                </div>
              )}
            </div>
          )}
          <span className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href={`/lp/${a.project.id}?v=${a.project.lpVersion}`} target="_blank" className="text-accent underline">
              {versionLabel({ lp_version: a.project.lpVersion, public_version: a.project.publicVersion }, a.project.lpVersion)}を{a.project.kind === "tool" ? "触って確かめる" : "見る"} ↗
            </Link>
            {hasUnpublishedVersion({ lp_version: a.project.lpVersion, public_version: a.project.publicVersion }) && (
              <Link href={`/lp/${a.project.id}/compare`} target="_blank" className="text-accent underline">公開中の第{a.project.publicVersion}版と見比べる ↗</Link>
            )}
          </span>
          {a.gates?.ai && (
            <div className="rounded-lg border border-line p-3 text-sm">
              <p className="font-bold">その場で AI を呼ぶツールです</p>
              <p className="mt-1 text-xs text-ink-2">
                {a.gates.ai.approved
                  ? "このツールのコードとAIへの指示は、承認済みです。"
                  : "公開を承認すると、このツールのコードと下のAIへの指示の組み合わせも承認します（コードか指示が変わったら、もう一度承認が要ります）。"}
              </p>
              <p className="mt-2 text-xs text-muted">AIへの指示（訪問者の入力に、どう答えるか）</p>
              <p className="mt-1 whitespace-pre-wrap break-words rounded bg-surface-2 p-2 text-ink">{a.gates.ai.instruction}</p>
              <p className="mt-2 text-xs text-ink-2">訪問者の入力は{a.gates.ai.inputMax}文字まで・答えは{a.gates.ai.outputMax}文字まで</p>
            </div>
          )}
          {a.gates?.shared && (
            <div className="rounded-lg border border-line p-3 text-sm">
              <p className="font-bold">みんなで共有する保存を使うツールです</p>
              <p className="mt-1 text-xs text-ink-2">
                {a.gates.shared.approved
                  ? "このツールのコードと共有の保存の決まりは、承認済みです。"
                  : "公開を承認すると、このツールのコードと下の決まりの組み合わせも承認します（訪問者が選んだもの・スコアの数だけを保存し、ほかの人に人数や順位として見せます。自由な文は保存しません）。"}
              </p>
              {a.gates.shared.choices && (
                <>
                  <p className="mt-2 text-xs text-muted">選べるもの（選んだ人数をみんなに見せる）</p>
                  <ul className="mt-1 flex flex-wrap gap-1.5">
                    {a.gates.shared.choices.map((c) => <li key={c} className="break-words rounded bg-surface-2 px-2 py-0.5 text-ink">{c}</li>)}
                  </ul>
                </>
              )}
              {a.gates.shared.score && (
                <p className="mt-2 text-xs text-ink-2">
                  スコアの順位をみんなに見せる（{a.gates.shared.score.order === "desc" ? "大きいほどよい" : "小さいほどよい"}・{a.gates.shared.score.min}〜{a.gates.shared.score.max}）
                </p>
              )}
              {a.gates.shared.polls && (
                <p className="mt-2 text-xs text-ink-2">
                  設問ごとの答えの人数をみんなに見せる（{a.gates.shared.polls.questions}問・それぞれ{a.gates.shared.polls.choices}択。選んだ番号だけを保存します）
                </p>
              )}
            </div>
          )}
          {a.gateMissing && (
            <div role="alert" className="rounded-lg border border-warning p-3 text-sm">
              <p className="font-bold text-warning">{a.gateMissing.labels.join("・")}の決まりが付いていません</p>
              <p className="mt-1 text-xs text-ink-2">
                このツールは{a.gateMissing.labels.join("・")}を使っていますが、決まりが添えられていないため、公開してもその仕組みは動きません（順位・人数・その場の AI の答えなどが出ません）。
                {a.gateMissing.ever ? "前の版では決まりを承認していたので、作り直したときに外れています。" : ""}
                作り直すときに決まりを添えるよう指示するか、このまま公開するかを決めてください。
              </p>
            </div>
          )}
          {a.funCheck && (
            <div className="rounded-lg border border-line p-3 text-sm">
              <p className="font-bold">遊んで面白いかを確かめてください</p>
              <p className="mt-1 text-xs text-ink-2">「広がる」の遊びは、初めての公開の前に、人が触って確かめます（AI のチェックは、壊れていないか・設計書どおりかまでで、面白いかは見ていません）。承認・却下・修正の指示のどれでも、感想は教訓として AI に渡します。修正の指示のときは、直す側にも、直す理由として渡します。</p>
              {a.funCheck.moment && (
                <>
                  <p className="mt-2 text-xs text-muted">設計書の「売りの瞬間」（ここが面白いかを見る）</p>
                  <p className="mt-1 whitespace-pre-wrap break-words rounded bg-surface-2 p-2 text-ink">{a.funCheck.moment}</p>
                </>
              )}
            </div>
          )}
          {a.review && !a.review.ok && a.review.issues.length > 0 && (
            <AutoFix approvalId={a.id} issues={a.review.issues} isTool={a.project.kind === "tool"} deep={a.project.deep} />
          )}
        </div>
      )}

      {a.kind === "decision" && a.totals && (
        <dl className="grid gap-2 text-sm sm:grid-cols-4">
          <Item label="訪問">{a.totals.visits}人</Item>
          <Item label={a.conv.noun}>{a.totals.signups}人</Item>
          <Item label={`${a.conv.rate}（目標）`}>{pct(a.totals.rate)}（{pct(a.targetRate)}）</Item>
          <Item label="AIの自信度">{a.decision ? `${Math.round(a.decision.confidence * 100)}%` : "—"}</Item>
          {a.decision && <div className="sm:col-span-4"><Item label="次にやること">{a.decision.nextAction}</Item></div>}
          {a.totals.simulated && <p className="text-xs text-muted sm:col-span-4">※ 集客データにシミュレーションが含まれます</p>}
        </dl>
      )}

      <p className="text-xs text-muted">{a.kind === "data" && !a.data?.id ? "修正を指示すると、データを作り直します。データを自分で入れると、承認できるようになります。" : a.nextWorkOf !== undefined ? `当たり #${a.nextWorkOf} の次の作品なので、承認しても、#${a.nextWorkOf} の訪問が${a.funCheck !== undefined ? `落ち始めた日の${SPREAD_PUBLISH_HOUR}時（落ち始めたと分かったのが${SPREAD_CUTOFF_HOUR}時以降なら次の日の${SPREAD_PUBLISH_HOUR}時）` : "落ち始めた夜（18〜22時。時刻は AI が選ぶ）"}まで公開を待ちます（落ち始めなくても7日目の${a.funCheck !== undefined ? `${SPREAD_PUBLISH_HOUR}時` : "夜"}に公開。すぐ出すときは、承認のあと案件の画面の「今すぐ公開」）。` : spreadFirst && when === "ai" ? `承認すると、${SPREAD_PUBLISH_HOUR}時まで「作成」のまま待ち、${SPREAD_PUBLISH_HOUR}時に公開されて「集客中」になります。` : k.after}</p>

      {revising && (
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          rows={4}
          maxLength={a.core ? a.core.max : INSTRUCTION_MAX}
          aria-label={a.core ? "芯の文" : undefined}
          placeholder={a.core ? `芯の文（${a.core.max}文字まで。この文がそのまま芯になります）` : a.mock ? "例: 傾ける操作を足して、傾けるほど重いのを巻けるが、こぼしやすくする" : "例: ターゲットを個人ではなく小さな会社に変えて"}
          className="w-full rounded-lg border border-line bg-surface p-2 text-sm"
        />
      )}

      {rejecting && (
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={2}
          maxLength={500}
          aria-label={a.kind === "decision" ? "採用しない理由" : "却下の理由"}
          placeholder={a.kind === "decision" ? "採用しない理由（なくてもよい）" : "却下の理由（なくてもよい）。例: 選んだものを言い換えるだけで、驚きと、もう1回遊ぶ理由がない"}
          className="w-full rounded-lg border border-line bg-surface p-2 text-sm"
        />
      )}
      {rejecting && a.seriesOf !== undefined && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={endSeries} onChange={(e) => setEndSeries(e.target.checked)} className="mt-1" />
          <span>
            #{a.seriesOf} のシリーズはここで打ち切る
            <span className="block text-xs text-muted">題材を変えたシリーズはもう作らず、なぜ当たったかを使い、遊び方を変えた新作を1件作ります。打ち切らないときは今までどおりで、同じ当たりのシリーズの見送りが2件に届いていなければ、また題材を変えたシリーズが作られます。</span>
          </span>
        </label>
      )}

      {/* 感想は、承認・却下・修正の指示のどれでも送る（却下の理由・修正の指示とは別。PR #450 の ai-review の指摘） */}
      {a.funCheck && (
        <textarea
          value={feel}
          onChange={(e) => setFeel(e.target.value)}
          rows={2}
          maxLength={FUN_NOTE_MAX}
          aria-label="遊んでみた感想"
          placeholder={revising ? "遊んでみた感想（なくてもよい。修正の指示と一緒に、直す理由として渡す）。例: 送球のゲージが三塁手と同じで、捕手らしい緊張がない" : "遊んでみた感想（なくてもよい）。例: 送球のゲージが三塁手と同じで、捕手らしい緊張がない"}
          className="w-full rounded-lg border border-line bg-surface p-2 text-sm"
        />
      )}

      {canSchedule && !revising && !rejecting && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-1">
            <input type="radio" name={`when-${a.id}`} checked={when === "now"} onChange={() => setWhen("now")} />
            {a.nextWorkOf !== undefined ? "元が落ち始めた夜に公開" : "今すぐ公開"}
          </label>
          {/* 当たりの次の作品は、時刻を AI に任せない（元が落ち始めた夜に、AI が時刻を選ぶ。PR #450 の ai-review の指摘） */}
          {a.nextWorkOf === undefined && (
            <label className="flex items-center gap-1">
              <input type="radio" name={`when-${a.id}`} checked={when === "ai"} onChange={() => setWhen("ai")} />
              {spreadFirst ? `${SPREAD_PUBLISH_HOUR}時に公開` : "時刻を AI に任せる"}
            </label>
          )}
          <label className="flex items-center gap-1">
            <input type="radio" name={`when-${a.id}`} checked={scheduling} onChange={() => setWhen("time")} />
            時刻を決めて公開
          </label>
          {scheduling && (
            <input
              type="datetime-local"
              value={publishAt}
              onChange={(e) => setPublishAt(e.target.value)}
              aria-label="公開の時刻"
              className="rounded-lg border border-line bg-surface px-2 py-1 text-sm"
            />
          )}
          {scheduling && publishAt && !publishAtJst && <span className="w-full text-xs" style={{ color: "var(--critical)" }} role="alert">時刻が読めません。選び直してください</span>}
          {scheduling && <span className="w-full text-xs text-muted">時刻まで「作成」のまま待ち、時刻になったら公開して、Threads・Bluesky に宣伝を1件ずつ出します。14日以内で選べます。</span>}
          {when === "ai" && (spreadFirst
            ? <span className="w-full text-xs text-muted">「広がる」の初めての公開は、毎日{SPREAD_PUBLISH_HOUR}時にそろえます。{SPREAD_CUTOFF_HOUR}時より前に承認すると今日の{SPREAD_PUBLISH_HOUR}時、{SPREAD_CUTOFF_HOUR}時以降は明日の{SPREAD_PUBLISH_HOUR}時に予約します（1日1件なので、先に待っている作品があれば、その次の日の{SPREAD_PUBLISH_HOUR}時）。</span>
            : <span className="w-full text-xs text-muted">承認すると、全自動の公開と同じように、AI が投稿の成績などを見て公開の時刻を決め（日本時間の18〜22時・今から48時間以内）、その時刻に予約します。今が良い時間なら、すぐ公開します。決めた時刻と理由は、案件の画面に出ます。</span>)}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {rejecting ? (
          <>
            <ActionButton variant="danger" disabled={!!busy} onClick={() => send("reject", "処理しています…")}>
              {a.kind === "decision" ? "採用せず集客を続ける" : "却下する"}
            </ActionButton>
            <ActionButton disabled={!!busy} onClick={() => setRejecting(false)}>やめる</ActionButton>
          </>
        ) : revising ? (
          <>
            <ActionButton variant="primary" disabled={!!busy || !comment.trim()} onClick={() => send("revise", a.core ? "芯を書き換えています…" : "AIが指示を反映しています…")}>
              {a.core ? "この文を芯にする" : a.mock ? "指示を送って、設計書とモックを書き直させる" : "指示を送ってAIに作り直させる"}
            </ActionButton>
            <ActionButton disabled={!!busy} onClick={() => setRevising(false)}>やめる</ActionButton>
          </>
        ) : (
          <>
            {!(a.kind === "data" && !a.data?.id) && a.kind !== "dev" && (
              <ActionButton variant="primary" disabled={!!busy || badTime || videoMissing} onClick={() => send("approve", publishAtJst ? "公開を予約しています…" : when === "ai" && spreadFirst ? "公開を予約しています…" : when === "ai" && canSchedule ? "AI が公開の時刻を決めています…" : k.busy)}>
                ✓ {publishAtJst ? `${publishAtJst.replace(/^\d{4}-0?(\d+)-0?(\d+)/, "$1/$2")}に公開する` : when === "ai" && spreadFirst ? `承認して、${SPREAD_PUBLISH_HOUR}時に公開する` : when === "ai" && canSchedule ? "承認して、時刻は AI に任せる" : a.nextWorkOf !== undefined ? "承認して、落ち始めた夜に公開する" : k.approve}
              </ActionButton>
            )}
            {!(a.mock && a.mock.rounds >= a.mock.max) && (
              <ActionButton disabled={!!busy} onClick={() => { if (a.core && !comment) setComment(a.core.text); setRevising(true); }}>{a.core ? "芯を言い直す" : a.mock ? `直してもう一度（あと${a.mock.max - a.mock.rounds}回）` : "修正を指示"}</ActionButton>
            )}
            <ActionButton variant="danger" disabled={!!busy} onClick={() => setRejecting(true)}>
              {a.kind === "decision" ? "採用せず集客を続ける" : a.kind === "mock" ? "見送る" : "却下"}
            </ActionButton>
          </>
        )}
      </div>
      <BusyNote busy={busy} error={error} />
    </article>
  );
}

// 作り込む前のモック: 遊ぶ枠・確かめてほしいこと・似たゲーム・見た目で当たる型の注意書き・設計書（運営者だけ）
// モックは作る側が書いた HTML なので、ダッシュボードと別の場所として動かす（/api/mock/[id] が CSP の sandbox を付けて返す。iframe も sandbox）
function MockBox({ m, approvalId }: { m: NonNullable<ApprovalView["mock"]>; approvalId: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3">
      {m.look && (
        <p className="rounded-lg border border-line bg-surface-2 p-2 text-xs" role="note">
          見た目で当たる型です（{m.look}）。モックでは操作と芯だけを見てください。見た目は、作り込んだあとの確かめで見ます。
        </p>
      )}
      {m.hasMock ? (
        m.design !== null ? (
          <iframe src={`/api/mock/${approvalId}`} sandbox="allow-scripts" title="モック" className="h-[640px] w-full max-w-[400px] rounded-lg border border-line bg-white" />
        ) : (
          <p className="text-xs text-muted">モックは運営者だけが遊べます。</p>
        )
      ) : (
        <p className="text-xs" style={{ color: "var(--warning)" }}>モックはありません（クラウドの Claude Code で書けず、設計書だけを API の AI が書きました）。</p>
      )}
      {m.checks.length > 0 && (
        <div>
          <div className="text-xs text-muted">このモックで確かめてほしいこと</div>
          <ul className="list-disc pl-5 text-sm">{m.checks.map((c, i) => <li key={i}>{c}</li>)}</ul>
        </div>
      )}
      {m.similar && (
        <div>
          <div className="text-xs text-muted">似たゲーム（設計書のルーティンが調べた結果）</div>
          <p className="whitespace-pre-wrap text-sm text-ink-2">{m.similar}</p>
        </div>
      )}
      {m.design !== null && (
        <div>
          <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="text-xs text-accent underline">{open ? "設計書を閉じる" : "設計書を読む"}</button>
          {open && <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-2 text-xs">{m.design}</pre>}
        </div>
      )}
      {m.rounds >= m.max && <p className="text-xs text-muted">直しは{m.max}回使いました。作り込むか見送るかを選んでください。</p>}
    </div>
  );
}

// じっくり案件のデータ: 項目（事実か見立てか）と、全体から等間隔に取った例。全部は JSON で保存して確かめられる
// 下書きに失敗したときは理由を出す。運営者は、公式の表などのデータを自分で入れて差し替えられる
type DataSource = { name: string; url: string; license: string; use: string };
function Sources({ title, list }: { title: string; list: DataSource[] }) {
  if (!list.length) return null;
  return (
    <div className="space-y-1 text-xs">
      <p className="font-medium">{title}</p>
      <ul className="list-disc space-y-1 pl-4 text-ink-2">
        {list.map((s, i) => (
          <li key={i} className="break-words">
            {s.url ? <a href={s.url} target="_blank" rel="noreferrer" className="text-accent underline">{s.name} ↗</a> : s.name}
            {s.use && `（${s.use}）`}
            <span className="block text-muted">使ってよい条件: {s.license || "分からない（使う前に確かめてください）"}{s.url ? "" : "・場所は分からないので、名前で探してください"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DataCheck({ d, approvalId }: { d: NonNullable<ApprovalView["data"]>; approvalId: number }) {
  if (d.wait) {
    return (
      <div className="space-y-2 text-sm">
        {d.wait.kind === "routine" ? (
          <p className="text-ink-2">
            {d.wait.working ? "クラウドの Claude Code が、データを作っています。" : "クラウドの Claude Code に頼む順番を待っています。"}
            {d.wait.url && <a href={d.wait.url} target="_blank" rel="noreferrer" className="ml-1 text-accent underline">作業の様子 ↗</a>}
          </p>
        ) : d.wait.failed && <p style={{ color: "var(--critical)" }}>{d.wait.failed}</p>}
        {d.goal && <p className="text-xs text-ink-2">要るもの: {d.goal}</p>}
        <Sources title="使えそうな公開の表（AI が挙げた候補）" list={d.sources ?? []} />
        {d.owner && <UploadData approvalId={approvalId} fields={d.fields} />}
      </div>
    );
  }
  if (!d.id) {
    return (
      <div className="space-y-2 text-sm">
        <p style={{ color: "var(--critical)" }}>データを作れませんでした: {d.error}</p>
        {d.owner && <UploadData approvalId={approvalId} fields={d.fields} />}
      </div>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="text-ink-2">{d.count.toLocaleString("ja-JP")}件{d.groups > 0 ? `（${d.groups}グループに分けて作成）` : ""}</p>
      {d.note && <p className="text-xs text-ink-2">{d.note}</p>}
      {d.goal && <p className="text-xs text-ink-2">要るもの: {d.goal}</p>}
      {d.from && (
        <div className="space-y-2 rounded-lg bg-surface-2 p-3">
          <Sources title="データの出どころ" list={d.from.sources} />
          {d.from.checks && <p className="text-xs text-ink-2"><span className="font-medium text-ink">確かめたこと: </span>{d.from.checks}</p>}
          {d.from.credit && <p className="text-xs text-ink-2"><span className="font-medium text-ink">ツールの画面に出す出典: </span>{d.from.credit}</p>}
          {d.from.gaps && d.from.gaps.length > 0 && (
            <div className="text-xs text-ink-2">
              <span className="font-medium text-ink">残った抜け（{d.from.gaps.length}件。これがあるので自動では承認していません）</span>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {d.from.gaps.map((g, i) => <li key={i}>{g}</li>)}
              </ul>
            </div>
          )}
          {d.from.explained && Object.keys(d.from.explained).length > 0 && (
            <details className="text-xs text-ink-2">
              <summary className="cursor-pointer" data-demo-ok><span className="font-medium text-ink">理由を付けて通したもの（{Object.keys(d.from.explained).length}件）</span>: 値の跳ね・件数の少なさ・前の版から消したものなど</summary>
              <ul className="mt-1 space-y-0.5">
                {Object.entries(d.from.explained).map(([k, v]) => <li key={k}><span className="font-mono text-ink">{k}</span>: {v}</li>)}
              </ul>
            </details>
          )}
        </div>
      )}
      <ul className="flex flex-wrap gap-1.5 text-xs">
        {d.fields.map((f) => (
          <li key={f.key} className="rounded border border-line px-1.5 py-0.5">
            {f.label}<span className="ml-1 text-muted">{f.kind === "fact" ? "事実" : "見立て"}</span>
          </li>
        ))}
      </ul>
      {d.sample ? (
        <>
          <div className="max-h-72 overflow-auto rounded-lg border border-line">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-surface-2 text-left text-muted">
                <tr>{d.fields.map((f) => <th key={f.key} className="whitespace-nowrap px-2 py-1 font-normal">{f.label}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-line">
                {d.sample.map((r, i) => (
                  <tr key={i}>{d.fields.map((f) => <td key={f.key} className="px-2 py-1 align-top">{String(r[f.key] ?? "")}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-muted">
            全体から等間隔に{d.sample.length}件を出しています。
            <a href={`/api/deep-data/${d.id}`} className="ml-1 text-accent underline">全部を JSON で保存して確かめる</a>
          </p>
        </>
      ) : (
        <p className="text-xs text-muted">データの中身は、運営者だけが見られます。</p>
      )}
      {d.owner && <UploadData approvalId={approvalId} fields={d.fields} />}
    </div>
  );
}

// 運営者がデータを自分で入れる（CSV か JSON）。ファイルを選ぶか、貼り付ける。入れたあとも、承認するまではツールを作らない
function UploadData({ approvalId, fields }: { approvalId: number; fields: NonNullable<ApprovalView["data"]>["fields"] }) {
  const { run, busy, error } = useLoopAction();
  const [text, setText] = useState("");
  const [credit, setCredit] = useState("");
  return (
    <details className="rounded-lg border border-line p-3">
      <summary className="cursor-pointer text-xs text-accent">データを自分で入れて差し替える（CSV か JSON）</summary>
      <div className="mt-2 space-y-2">
        <p className="text-xs text-ink-2">
          公式の表など、AIの下書きより正確なデータがあるときに使います。CSV は1行目を見出しにしてください。
          {fields.length > 0 ? <> 見出しは次の名前か key にします: {fields.map((f) => `${f.label}（${f.key}）`).join("・")}。ない列は空欄になります。</> : " 見出しが、そのままデータの項目になります。"}
        </p>
        <input
          type="file"
          accept=".csv,.json,text/csv,application/json"
          onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }}
          className="block text-xs"
        />
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="ここに貼り付けることもできます" className="w-full rounded-lg border border-line bg-surface p-2 font-mono text-xs" />
        <label className="block text-xs text-ink-2">
          ツールの画面に出す出典（データを使う条件で要るときだけ。書いた文が、そのまま画面に出ます）
          <input value={credit} onChange={(e) => setCredit(e.target.value)} maxLength={200} placeholder="例: 星のデータ: ○○（CC BY-SA 4.0）を加工" className="mt-1 block w-full rounded-lg border border-line bg-surface p-2 text-sm" />
        </label>
        <ActionButton disabled={!!busy || !text.trim()} onClick={() => run("データを取り込んでいます…", { action: "deep-upload", approvalId, text, credit })}>このデータに差し替える</ActionButton>
        <BusyNote busy={busy} error={error} />
      </div>
    </details>
  );
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

// チェックの指摘に沿って、AIに直させる（そのまま直させるか、直す内容を確認・書き足してから送る）
// じっくり案件のツールは Claude Code で作るので、ツールの指摘があれば開発待ち（設計書と依頼文）になる。紹介ページの指摘だけなら、ツールは今のままで紹介ページだけをAIが直す
function AutoFix({ approvalId, issues, isTool, deep }: { approvalId: number; issues: string[]; isTool: boolean; deep: boolean }) {
  const { run, busy, error } = useLoopAction();
  const draft = fixInstruction(issues, isTool);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft);
  const pageOnly = isTool && deep && pageOnlyIssues(issues);
  const toDev = isTool && deep && !pageOnly;
  const label = pageOnly ? "AIが紹介ページを直しています（ツールは今のまま。数分かかります）…"
    : toDev ? "直す依頼（設計書）を作っています…"
    : isTool ? "AIがツールと紹介ページを直しています（数分かかります）…" : "AIがLPを直しています（数分かかります）…";
  return (
    <div className="space-y-2 rounded-lg bg-surface-2 p-3">
      <div className="text-sm font-medium">指摘に沿って直させる</div>
      {pageOnly && <p className="text-xs text-muted">指摘はどれも紹介ページのものなので、ツールは今のまま使い、紹介ページだけをAIが直します。</p>}
      {toDev && <p className="text-xs text-muted">ツールの指摘があるので、開発待ちにして Claude Code で直します（依頼文を Claude Code に貼ります）。「紹介ページ:」の指摘は、直したツールを入れたあとにAIが直します。</p>}
      {/* 開発待ちにするときは、AIがすぐ直すわけではないので出さない（直したツールを入れたあとに、いつものチェックに進む） */}
      {!toDev && <p className="text-xs text-muted">チェックで出た問題だけを直させます。直した版はもう一度チェックし、通れば全自動の案件はそのまま公開されます。通らなければ、またここに戻ってきます（1回 約50〜200円）。</p>}
      {editing && (
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} maxLength={2000} className="block w-full rounded-lg border border-line bg-surface p-2 text-sm" />
      )}
      <div className="flex flex-wrap gap-2">
        {editing ? (
          <>
            <ActionButton variant="primary" disabled={!!busy || !text.trim()} onClick={() => run(label, { action: "auto-fix", approvalId, instruction: text })}>この指示で直させる</ActionButton>
            <ActionButton disabled={!!busy} onClick={() => { setEditing(false); setText(draft); }}>やめる</ActionButton>
          </>
        ) : (
          <>
            <ActionButton variant="primary" disabled={!!busy} onClick={() => run(label, { action: "auto-fix", approvalId })}>指摘どおりに直させる</ActionButton>
            <ActionButton disabled={!!busy} onClick={() => setEditing(true)}>直す内容を確認してから</ActionButton>
          </>
        )}
      </div>
      <BusyNote busy={busy} error={error} />
    </div>
  );
}

// チェックで止めた公開の理由は「…自動公開を止めました: 指摘1 / 指摘2」の形で、指摘は下の箇条書きと同じ中身。
// 同じ文が2回並ばないように、箇条書きを出すときは「: 」より後ろを切る（保存してある理由は変えないので、過去の分にも効く）
function shortReason(a: ApprovalView): string {
  const issues = a.review && !a.review.ok ? a.review.issues : [];
  const i = a.reason.indexOf(": ");
  if (!issues.length || i < 0 || !a.reason.includes(issues[0])) return a.reason;
  return `${a.reason.slice(0, i)}。指摘は下のとおりです。`;
}

// じっくり案件の開発待ち: 設計書・Claude Code に貼る依頼文・データと今のツールの保存・できたツールのHTMLを入れる
function DevBox({ d, approvalId, projectId }: { d: NonNullable<ApprovalView["dev"]>; approvalId: number; projectId: number }) {
  const { run, busy, error } = useLoopAction();
  const [copied, setCopied] = useState(false);
  const [done, setDone] = useState(false);
  if (!d.owner) return <p className="text-sm text-ink-2">開発担当（Claude Code）が、AIの設計書をもとにツールを作っています。</p>;
  const r = d.routine;
  return (
    <div className="space-y-2 text-sm">
      {r.configured && (
        <div className="rounded-lg border border-line p-2">
          <p>
            {r.stopped
              ? <>ルーティンの作業を中断しました（{jstDateTime(r.stopped)}）。ルーティンは作業の区切りで止まり、結果は入れられません。続けるなら「ルーティンにもう一度頼む」、方向を変えるなら下の「修正を指示」、やめるなら「却下」を押してください。</>
              : r.at
              ? <>クラウドの Claude Code（ルーティン）に頼みました（{jstDateTime(r.at)}）。{r.working ? "作業中です。できると、ここに入れて、チェック・紹介ページづくりに進みます。" : "3時間たっても入っていません。作業の様子を見て、頼み直すか、手で作って入れてください。"}</>
              : "クラウドの Claude Code（ルーティン）が作ります。設定の数の範囲で、順に自動で頼みます。"}
            {r.url && <> <a href={r.url} target="_blank" rel="noreferrer" className="underline">作業の様子</a></>}
          </p>
          {r.retryable && (
            <button type="button" disabled={!!busy} onClick={() => run("頼んでいます…", { action: "tool-routine", approvalId })} className="mt-1 rounded-lg border border-line px-3 py-1">
              {r.at ? "ルーティンにもう一度頼む" : "いまルーティンに頼む"}
            </button>
          )}
          {/* 作業中のルーティンを止める（方向を変えたいとき。12/30 に運営者が決めた。ルーティンは作業の区切りで止まり、結果は入れられない） */}
          {r.working && !r.stopped && (
            <button type="button" disabled={!!busy} onClick={() => run("中断しています…", { action: "tool-routine-stop", approvalId })} className="ml-2 mt-1 rounded-lg border border-line px-3 py-1" style={{ color: "var(--critical)" }}>
              ルーティンの作業を中断
            </button>
          )}
        </div>
      )}
      {d.instruction && <p><span className="text-muted">直す指示:</span> {d.instruction}</p>}
      <details>
        <summary className="cursor-pointer">AIの設計書を読む</summary>
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 text-xs">{d.design}</pre>
      </details>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-demo-ok onClick={() => navigator.clipboard.writeText(d.request).then(() => setCopied(true)).catch(() => {})} className="rounded-lg border border-line px-3 py-1.5">
          {copied ? "コピーしました" : "Claude Code への依頼文をコピー"}
        </button>
        {d.hasData && <a href={`/api/dev/${projectId}?file=data`} download={`p${projectId}-data.json`} data-demo-ok className="rounded-lg border border-line px-3 py-1.5">データを保存</a>}
        {d.hasTool && <a href={`/api/dev/${projectId}?file=tool`} download={`p${projectId}-tool.html`} data-demo-ok className="rounded-lg border border-line px-3 py-1.5">今のツールを保存</a>}
        <label className="cursor-pointer rounded-lg bg-accent px-3 py-1.5 font-medium text-accent-ink">
          ツールのHTMLを入れる
          <input
            type="file"
            accept=".html,.htm,text/html"
            className="hidden"
            disabled={!!busy}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              setDone(false);
              if (await run("入れています…", { action: "dev-upload", approvalId, html: await f.text() })) setDone(true);
            }}
          />
        </label>
      </div>
      {done && !busy && <p className="text-ink-2" role="status">入れました。裏でチェック・動作の確かめ・紹介ページづくりをして、終わると公開の判断待ちに出します（数分かかります）。</p>}
      <BusyNote busy={busy} error={error} />
      <ToolAssetsPanel projectId={projectId} assets={d.assets} wants={d.wants} />
    </div>
  );
}

// 入力欄の時刻（このブラウザの時刻）を、日本時間の "YYYY-MM-DD HH:MM" にする（サーバーは日本時間として読む。publishSchedule.ts の parseJstTime）
function toJst(local: string): string | undefined {
  const ms = new Date(local).getTime();
  if (!Number.isFinite(ms)) return undefined;
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms).replace(",", "");
}

// 「広がる」の初めての公開に付ける動画（12/29 に運営者が決めた）。承認すると、この動画を公開に使う動画として確かめたことにする
function PublishVideoBox({ v, projectId }: { v: NonNullable<ApprovalView["publishVideo"]>; projectId: number }) {
  return (
    <div className="rounded-lg border border-line p-3 text-sm">
      <p className="font-bold">初投稿に付ける動画</p>
      {v.video ? (
        <>
          <p className="mt-1 text-xs text-ink-2">公開を承認すると、この動画を公開に使う動画として確かめたことにします（初投稿に付けます）。直したいときは、<Link href={`/projects/${projectId}`} className="text-accent underline">案件の画面</Link>の動画で、指示を書いて作り直してください。</p>
          <video src={`/api/videos/${v.video.file}`} controls playsInline muted preload="metadata" className="mt-2 w-full max-w-[240px] rounded-lg border border-line bg-black" />
          <p className="mt-1 text-xs text-muted">上の一言: {v.video.hook}（{v.video.routine ? "ツールを作ったルーティンが撮って編集" : "サーバーが自動で撮影"}{v.video.confirmed ? "・確かめ済み" : ""}）</p>
        </>
      ) : (
        <p className="mt-1 text-xs text-ink-2" role="status">
          {v.making ? "動画を作っています。" : "動画はまだありません。ツールを作ったルーティンが撮るのを待ち、届かなければ自動で作ります。"}
          できるとここに出るので、見てから承認してください（それまでは承認できません）。<Link href={`/projects/${projectId}`} className="text-accent underline">案件の画面</Link>で、動画の指示を書いたり、自分で作ったりできます。
        </p>
      )}
      {v.note && <p className="mt-2 whitespace-pre-wrap text-xs text-muted">動画の指示: {v.note}</p>}
    </div>
  );
}
