import { db, getSettings } from "./db";
import { headline } from "./experiment";
import { listInterventions, operationCounts } from "./interventions";
import { autoPublishStats } from "./loop";
import { isOwnerIdea } from "./models";
import { memberProfiles, showcaseProjectRows, showcaseRoutineStats } from "./showcase";
import { STALE_NOTE } from "./voices";

// 実験の概要ページと同じ数え方の、外に出してよい数字だけ（ポートフォリオが読みに来る。/api/showcase/numbers）
// 来訪者が概要ページで見られる数字の合計だけにする。題・中身・AIの入出力・個人の情報は入れない
// totals は「AIの案」の数字（運営者の企画から作った案件は入れず、owner に別に数える。experiment.ts の headline と同じ分け方。11/30 に運営者が決めた）
export type ShowcaseNumbers = {
  at: string; // 数えた時刻（UTC の ISO）
  totals: { ideas: number; projects: number; published: number; visits: number; conversions: number; aiCostJpy: number; perConversionJpy: number | null };
  owner: { projects: number; published: number; visits: number; conversions: number };
  autoPublish: { published: number; reviewed: number; bad: number };
  staff: { id: string; candidates: number; selected: number; lean: "self" | "strict" | "even" | null }[];
  improvements: { human: number; aiDone: number };
  operations: { label: string; n: number }[];
  routines: ReturnType<typeof showcaseRoutineStats>;
};

export function showcaseNumbers(): ShowcaseNumbers {
  const s = getSettings();
  const h = headline();
  const ideas = (db().prepare("SELECT COUNT(*) AS n FROM idea_candidates").get() as { n: number }).n;
  // 公開した案件の数は、概要ページの案件のカードと同じ数え方（公開した版がある実案件）
  const published = showcaseProjectRows().filter((p) => p.public_version !== null);
  const aiCostJpy = (db().prepare("SELECT COALESCE(SUM(cost_usd), 0) AS s FROM ai_calls").get() as { s: number }).s * s.usdJpy;
  // 改善の記録の件数（/interventions の月ごとの数と同じ数え方。返事がないまま30日で見送ったものは入れない）
  const human = listInterventions().length;
  const aiDone = (db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE target = 'system' AND source != 'human' AND status = 'done' AND COALESCE(note, '') != ?").get(STALE_NOTE) as { n: number }).n;
  return {
    at: new Date().toISOString(),
    totals: {
      ideas, projects: h.projects,
      published: published.filter((p) => !isOwnerIdea(p.idea_model)).length,
      visits: h.visits, conversions: h.conversions,
      aiCostJpy: Math.round(aiCostJpy), // AI の費用は、全部の呼び出し（実際に使った額）
      perConversionJpy: h.perConversionJpy === null ? null : Math.round(h.perConversionJpy),
    },
    owner: {
      projects: h.owner.projects,
      published: published.filter((p) => isOwnerIdea(p.idea_model)).length,
      visits: h.owner.visits, conversions: h.owner.conversions,
    },
    autoPublish: autoPublishStats(),
    staff: memberProfiles().map((m) => ({ id: m.id, candidates: m.candidates, selected: m.selected, lean: m.lean })),
    improvements: { human, aiDone },
    operations: operationCounts(),
    routines: showcaseRoutineStats(),
  };
}

// 概要ページの上の数字の欄（12/15 に運営者が決めた）
// 前は totals（AIの案だけ）を出していたので、運営者の企画から作った #101 の訪問1,800人超が入らず、数字が動かないように見え、
// 同じページの「分かったこと」（全部の訪問）とも食い違っていた。欄は全部の数字にし、運営者の企画の分を内訳に添える
// 数字の API（totals・owner）は、ポートフォリオが読むので変えない
export type ShowcaseTile = { label: string; value: string; sub?: string };
export function showcaseTiles(n: Pick<ShowcaseNumbers, "totals" | "owner">): ShowcaseTile[] {
  const t = n.totals;
  const o = n.owner;
  const num = (x: number) => x.toLocaleString("ja-JP");
  const yen = (x: number) => `${Math.round(x).toLocaleString("ja-JP")}円`;
  const withOwner = (label: string, ai: number, owner: number, unit: string): ShowcaseTile =>
    ({ label, value: `${num(ai + owner)}${unit}`, ...(owner > 0 ? { sub: `うち運営者の企画 ${num(owner)}${unit}` } : {}) });
  const conversions = t.conversions + o.conversions;
  return [
    { label: "AIが出したアイデア", value: `${num(t.ideas)}件` },
    withOwner("進めた案件", t.projects, o.projects, "件"),
    withOwner("公開した案件", t.published, o.published, "件"),
    withOwner("訪問（累計）", t.visits, o.visits, "人"),
    withOwner("登録・利用（累計）", t.conversions, o.conversions, "件"),
    // AI の費用は、全部の呼び出し（運営者の企画の作品を作った分も入る）なので、成果1件も全部の登録・利用で割る
    { label: "AI費用（累計）", value: yen(t.aiCostJpy), ...(conversions > 0 ? { sub: `成果1件 ${yen(t.aiCostJpy / conversions)}` } : {}) },
  ];
}
