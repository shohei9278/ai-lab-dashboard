import { HIT_CORE_MAX, holdParentOf, seriesParentOf } from "./hitSeries";
import { mockView } from "./mockStage";
import { needsVideoConfirm, playVideoPending, publishVideo } from "./playVideo";
import { needsFunCheck, sellingMoment } from "./funCheck";
import type { ApprovalView } from "@/components/ApprovalCard";
import { db, getSettings, type ApprovalRow, type ProjectRow } from "./db";
import { getProject } from "./loop";
import { CONV, approvedDeepData, debateFor, devRequestText, projectTotals, shadowModels, targetRate, type Decision, type Lp, type Review, type ShadowRow } from "./loop";
import { modelInfo } from "./models";
import { problemLabel } from "./aims";
import { panelAssets } from "./toolAssets";
import { wantViews } from "./assetImages";
import { sampleRows, type DeepSpec } from "./deep";
import { dataAutoWork, dataWait, dataWorking, specOf } from "./dataRoutine";
import { autoWork, toolRoutineView } from "./toolRoutine";
import { gateEverApproved, gatesMissing, gatesSnapshot } from "./toolAi";
import { GATE_LABEL } from "./loop";

// 公開の承認に出す、ツールに添えた決まり（その場で AI の指示・共有の保存の選択肢など。toolAi.ts）。AIが書いたものなので、運営者にだけ渡す
// 承認すると、今のツールのコードとこの決まりの組み合わせを承認する（承認済みなら approved）。digest は、そのときに送る組み合わせの印
function gatesView(projectId: number): ApprovalView["gates"] {
  const g = gatesSnapshot(projectId);
  if (!g) return undefined;
  return {
    digest: g.digest,
    ...(g.ai ? { ai: { ...g.ai.spec, approved: g.ai.approved } } : {}),
    ...(g.shared ? { shared: { ...g.shared.spec, approved: g.shared.approved } } : {}),
  };
}

// 公開の承認に出す、窓口を使っているのに決まりが添えられていない仕組み（toolAi.ts の gatesMissing）。運営者にだけ渡す
// ever: この案件で、前に決まりを承認したことがある（作り直しで外れた）
function gateMissingView(projectId: number): ApprovalView["gateMissing"] {
  const p = db().prepare("SELECT id, lp, needs, needs_done FROM projects WHERE id = ?").get(projectId) as Pick<ProjectRow, "id" | "lp" | "needs" | "needs_done"> | undefined;
  const missing = p ? gatesMissing(p) : [];
  return missing.length ? { labels: missing.map((k) => GATE_LABEL[k]), ever: gateEverApproved(projectId) } : undefined;
}

// じっくり案件の開発待ちに出すもの。設計書と依頼文はAIの出力なので、運営者にだけ渡す
function devView(projectId: number, payload: string | null, owner: boolean, a: Pick<ApprovalRow, "status" | "routine_at" | "routine_url">): ApprovalView["dev"] {
  // ルーティンに頼んだか・作業中か（来訪者には、作業の画面の URL を渡さない）
  const rv = toolRoutineView(a);
  const routine = { ...rv, url: owner ? rv.url : null };
  if (!owner) return { owner: false, design: "", request: "", instruction: null, hasData: false, hasTool: false, assets: [], routine };
  const p = payload ? (JSON.parse(payload) as { design?: string; instruction?: string | null }) : {};
  const design = p.design ?? "";
  const proj = db().prepare("SELECT lp FROM projects WHERE id = ?").get(projectId) as { lp: string | null } | undefined;
  return {
    owner: true, design, instruction: p.instruction ?? null, request: devRequestText(projectId, design, p.instruction ?? null),
    hasData: !!approvedDeepData(projectId), hasTool: !!proj?.lp && !!(JSON.parse(proj.lp) as Lp).tool,
    assets: panelAssets(projectId),
    wants: wantViews(projectId),
    routine,
  };
}

// じっくり案件のデータの確認に出すもの。下書きはAIの出力なので、中身の例は運営者にだけ渡す
// 下書きに失敗したとき（error）は、データの代わりに失敗の理由を出す
// まだデータがなく、項目だけ決まっているとき（specId）は、待っている相手（wait）と、使えそうな公開の表を出す
function dataView(a: ApprovalRow, owner: boolean): ApprovalView["data"] {
  const p = dataWait(a.payload);
  const plan = p.dataId ? null : specOf(p.specId);
  if (plan) {
    return {
      id: null, count: 0, fields: plan.fields, groups: 0, note: plan.note, goal: plan.goal, owner, sources: owner ? plan.sources ?? [] : [],
      wait: p.waiting === "routine" && dataAutoWork(a) ? { kind: "routine", at: a.routine_at, working: dataWorking(a), url: owner ? a.routine_url : null } : { kind: "human", failed: owner ? p.failed : undefined },
    };
  }
  const row = p.dataId ? (db().prepare("SELECT id, spec, rows FROM deep_data WHERE id = ?").get(p.dataId) as { id: number; spec: string; rows: string } | undefined) : undefined;
  if (!row) return { id: null, count: 0, fields: [], groups: 0, note: "", error: p.error ?? "データがありません", owner };
  const spec = JSON.parse(row.spec) as DeepSpec;
  const rows = JSON.parse(row.rows) as Record<string, unknown>[];
  return { id: row.id, count: rows.length, fields: spec.fields, groups: spec.from ? 0 : spec.groups.length, note: spec.note, goal: spec.goal, from: owner ? spec.from : undefined, sample: owner ? sampleRows(rows, 30) : undefined, owner };
}

// 承認待ちを、カードに表示できる形にまとめる
// 公開の判断待ちのカードに出す動画（「広がる」の初めての公開のときだけ。ほかは undefined）
function publishVideoView(projectId: number): ApprovalView["publishVideo"] {
  const p = getProject(projectId);
  if (!p || !needsVideoConfirm(p)) return undefined;
  return { video: publishVideo(p.id, p.lp_version), making: playVideoPending(p.id), note: p.video_note?.trim() || null };
}

// owner: 運営者が見ているか（じっくり案件のデータの中身の例は、運営者にだけ出す）
// which: human = 人の判断が要るものだけ（判断待ち）・auto = AIが自動で進めている作業だけ（AIの作業待ち。toolRoutine.ts の autoWork）・all = 両方（案件のページ）
// 当たった芯の確認の判断待ちに出す、芯と当たった理由（loop.ts の askHitCore の payload）
function coreView(payload: string): { text: string; lesson: string | null; max: number } | undefined {
  const o = JSON.parse(payload) as { core?: unknown; lesson?: unknown };
  return typeof o.core === "string" ? { text: o.core, lesson: typeof o.lesson === "string" ? o.lesson : null, max: HIT_CORE_MAX } : undefined;
}

export function pendingApprovals(projectId?: number, owner = false, which: "all" | "human" | "auto" = "all"): ApprovalView[] {
  const rows = db()
    .prepare(
      `SELECT a.*, p.title, p.target, p.problem, p.solution, p.hypothesis, p.ai_confidence, p.demo, p.kind AS product_kind, p.lp_version, p.public_version, p.deep, p.aim, p.guest_hidden, p.ai_reason, p.core_own_at
       FROM approvals a JOIN projects p ON p.id = a.project_id
       WHERE a.status = 'pending' ${projectId ? "AND a.project_id = ?" : ""}
       ORDER BY a.id`,
    )
    .all(...(projectId ? [projectId] : []))
    // 来訪者に見せない案件の判断待ちは、来訪者には出さない（guestHidden.ts）
    .filter((r) => owner || (r as { guest_hidden: number }).guest_hidden !== 1)
    .filter((r) => which === "all" || autoWork(r as ApprovalRow) === (which === "auto")) as (ApprovalRow & Pick<ProjectRow, "title" | "target" | "problem" | "solution" | "hypothesis" | "ai_confidence" | "demo" | "lp_version" | "public_version" | "deep" | "aim"> & { product_kind: ProjectRow["kind"] })[];
  const s = getSettings();
  return rows.map((r) => {
    const d = r.kind === "decision" && r.payload ? (JSON.parse(r.payload) as Decision) : null;
    const review = r.kind === "publish" && r.payload ? (JSON.parse(r.payload) as { review?: Review }).review : undefined;
    const t = r.kind === "decision" ? projectTotals(r.project_id) : null;
    return {
      id: r.id,
      kind: r.kind,
      proposal: r.proposal,
      reason: r.reason,
      createdAt: r.created_at,
      project: {
        id: r.project_id, title: r.title, target: r.target, problem: r.problem, solution: r.solution,
        hypothesis: r.hypothesis, confidence: r.ai_confidence, demo: !!r.demo, kind: r.product_kind, lpVersion: r.lp_version, publicVersion: r.public_version, deep: !!r.deep, problemLabel: problemLabel(r.aim),
      },
      data: r.kind === "data" ? dataView(r, owner) : undefined,
      dev: r.kind === "dev" ? devView(r.project_id, r.payload, owner, r) : undefined,
      core: r.kind === "core" && r.payload ? coreView(r.payload) : undefined,
      // 作り込む前のモック（mockStage.ts。設計書は運営者にだけ入れる。モックそのものは /api/mock/[id] から運営者にだけ返す）
      mock: r.kind === "mock" ? mockView(r, owner) : undefined,
      // 設計書を書くルーティンが、書く前の下調べで止めた案（designRoutine.ts）
      stop: r.kind === "idea" && !!r.payload && (JSON.parse(r.payload) as { stop?: boolean }).stop === true ? true : undefined,
      // 案を選ぶルーティンの推し（selectRoutine.ts）
      oshi: r.kind === "idea" && !!r.payload && (JSON.parse(r.payload) as { oshi?: boolean }).oshi === true ? true : undefined,
      gates: r.kind === "publish" && owner ? gatesView(r.project_id) : undefined,
      gateMissing: r.kind === "publish" && owner ? gateMissingView(r.project_id) : undefined,
      // 「広がる」の初めての公開: 人が遊んで面白いかを確かめる（funCheck.ts。設計書の売りの瞬間は運営者にだけ出す）
      // 「広がる」の初めての公開: カードで動画を見て承認する（12/29 に運営者が決めた。playVideo.ts。運営者にだけ）
      publishVideo: r.kind === "publish" && owner ? publishVideoView(r.project_id) : undefined,
      funCheck: r.kind === "publish" && needsFunCheck({ aim: r.aim, public_version: r.public_version }) ? { moment: owner ? sellingMoment(r.project_id) : null } : undefined,
      // 当たりの次の作品の初めての公開: 承認しても、元の作品が落ち始めた夜まで待つ（loop.ts の decide）。芯を分けた作品は待たない（holdParentOf）
      nextWorkOf: r.kind === "publish" && r.public_version === null ? holdParentOf(r as { ai_reason?: string | null; core_own_at?: string | null }) ?? undefined : undefined,
      // シリーズの作品の公開: 見送るときに、元の当たりのシリーズを打ち切れる（12/20 に運営者が決めた。hitSeries.ts の endSeries）
      // 芯を分けた作品は、元の当たりとは別の遊びなので、見送っても元のシリーズは打ち切らせない（PR #574 の ai-review の指摘）
      seriesOf: r.kind === "publish" && !(r as { core_own_at?: string | null }).core_own_at ? seriesParentOf((r as { ai_reason?: string | null }).ai_reason) ?? undefined : undefined,
      decision: d ? { confidence: d.confidence, nextAction: d.next_action } : undefined,
      review,
      totals: t ? { visits: t.visits, signups: t.signups, rate: t.rate, adSpendJpy: t.adSpendJpy, simulated: t.simulated } : undefined,
      targetRate: targetRate(r.product_kind, s),
      conv: CONV[r.product_kind],
      judge: d ? judgeView(r, d) : undefined,
    };
  });
}

// 判断カードの2段階目に出す情報。最初の判断を記録するまでは、他のAIの意見も議論も渡さない
function judgeView(a: ApprovalRow, d: Decision): ApprovalView["judge"] {
  const s = getSettings();
  const revealed = !!a.initial_choice;
  const rows = revealed
    ? (db().prepare("SELECT * FROM shadow_judgments WHERE approval_id = ? AND is_primary = 0").all(a.id) as ShadowRow[])
    : [];
  const debate = revealed ? debateFor(a.id) : null;
  const label = (id: string) => modelInfo(id).label;
  const provider = (id: string) => modelInfo(id).provider;
  const primary = db().prepare("SELECT model_id FROM shadow_judgments WHERE approval_id = ? AND is_primary = 1").get(a.id) as { model_id: string } | undefined;
  return {
    adBudgetJpy: s.adBudgetPerProjectJpy,
    lpVersion: a.lp_version,
    primaryModel: label(primary?.model_id ?? s.loopModel),
    primaryDecision: d.decision,
    initialChoice: a.initial_choice,
    others: rows.map((r) => ({ modelId: r.model_id, label: label(r.model_id), provider: provider(r.model_id), decision: r.decision, confidence: r.confidence, reason: r.reason, error: r.error })),
    // 裏比較が有効なのに、まだ他のAIの答えが揃っていない
    // （裏比較を始める前の古い承認待ちやデモは、待っても揃わないので待たない）
    othersPending: revealed && s.shadowJudge && !!primary && rows.length < shadowModels().length,
    debate: debate
      ? {
          status: debate.status,
          issue: debate.result?.issue,
          missingInfo: debate.result?.missing_info,
          positions: debate.result?.positions.map((p) => ({ label: label(p.modelId), provider: provider(p.modelId), first: p.first, final: p.final, argument: p.argument, changed: p.changed })),
        }
      : null,
  };
}

// 人がまだ最初の判断を選んでいない案件では、AIの判断内容や議論が記録から見えないように伏せる
const REVEALING_KINDS = new Set(["judge", "debate", "auto-blocked"]);

export function maskEvents<T extends { project_id: number | null; kind: string; message: string }>(events: T[]): T[] {
  const hidden = new Set(
    (db()
      .prepare("SELECT DISTINCT project_id FROM approvals WHERE kind = 'decision' AND status = 'pending' AND initial_choice IS NULL")
      .all() as { project_id: number }[]).map((r) => r.project_id),
  );
  return events.map((e) =>
    e.project_id !== null && hidden.has(e.project_id) && REVEALING_KINDS.has(e.kind)
      ? { ...e, message: "AIが判断しました（内容は、あなたが最初の判断を選んだあとに表示されます）" }
      : e,
  );
}

// 人の判断が要る承認待ちの数（AIが自動で進めている作業は数えない。運営者が決めた）
export function pendingCount(): number {
  const rows = db().prepare("SELECT kind, status, routine_at, routine_tries, payload FROM approvals WHERE status = 'pending'").all() as Pick<ApprovalRow, "kind" | "status" | "routine_at" | "routine_tries" | "payload">[];
  return rows.filter((r) => !autoWork(r)).length;
}
