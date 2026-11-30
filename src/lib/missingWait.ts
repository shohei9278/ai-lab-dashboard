import { db, type ProjectRow } from "./db";
import { missingOf, type MissingNeed } from "./explore";
import { logEvent } from "./loop";
import { addProposal } from "./voices";
import { markProposalHumanMerge } from "./codeReview";

// 仕組み待ち（docs/design-idea-free.md の第3段。11/29 に運営者が決めた）
// - アイデアの実験枠から、今ない仕組み（missing）が要る案が選ばれたら、案件にして「仕組み待ち」で止める（作り始めない）
// - 足りない仕組みを1つずつ提案箱の「仕組みの改善」に入れ（出どころ missing）、その提案から作られた PR は、いつも人に回す（印 human_merge）
// - 同じ仕組みの提案が、まだ開いている（出どころ missing）ときは、新しく入れずに、待っている案件をその提案につなぐ。ほかの出どころの提案にはまとめない
//   （ほかの出どころの提案は、印を付ける前に自動でマージされうるため。PR #256 の ai-review の指摘）
// - 人の作業（契約・鍵・審査・お金）が要るものは、自動では頼まず、運営者への頼み（target human）にする
// - 仕組みができたら案件を進めるのと、14日での見送りは、第4段で入れる（この段では止めるだけ）

export const MISSING_WAIT_MAX = 3;
const NO_HUMAN = /^(なし|無し|特になし|不要|ない)[。.]?$/;
export const needsHumanWork = (m: MissingNeed) => !NO_HUMAN.test(m.human.trim());
export const missingTitle = (m: MissingNeed) => `足りない仕組み: ${m.what}`.slice(0, 80);

// 案件の足りない仕組み（なければ空）
export function projectMissing(p: Pick<ProjectRow, "missing">): MissingNeed[] {
  if (!p.missing) return [];
  try { return missingOf(JSON.parse(p.missing)); } catch { return []; }
}

// 仕組み待ちで止めるか: 足りない仕組みがあり、まだできていないものが残っている（第3段では、できた印を付ける処理がないので、ずっと待ち）
// 提案箱とのつながり（missing_links）が1件もないときも止める（案件を保存したあと、つながりを書く前に止まっても、作り始めないように。PR #259 の ai-review の指摘）
const HOLD_SQL = "(NOT EXISTS (SELECT 1 FROM missing_links l WHERE l.project_id = p.id) OR EXISTS (SELECT 1 FROM missing_links l WHERE l.project_id = p.id AND l.done_at IS NULL))";
export function missingHolds(p: Pick<ProjectRow, "id" | "missing">): boolean {
  return !!p.missing && !!db().prepare(`SELECT 1 FROM projects p WHERE p.id = ? AND ${HOLD_SQL}`).get(p.id);
}

// 仕組み待ちの案件の条件（SQL）。案件の表を p として使う（止まった案件の一覧から外す。overview.ts）
export const MISSING_WAIT_SQL = `p.missing IS NOT NULL AND p.stage = 'idea' AND ${HOLD_SQL}`;

// 仕組み待ちの案件の数（作り始める前で、足りない仕組みが残っているもの）
export function missingWaiting(): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM projects p WHERE p.demo = 0 AND ${MISSING_WAIT_SQL}`).get() as { n: number }).n;
}

// 案件を仕組み待ちにする: 足りない仕組みごとに、提案箱の提案を作るか、開いている同じ提案につなぐ。どちらも、人の承認が要る印を付ける
export function startMissingWait(projectId: number): { linked: number; created: number; failed: number } {
  const p = db().prepare("SELECT id, title, missing FROM projects WHERE id = ?").get(projectId) as Pick<ProjectRow, "id" | "title" | "missing"> | undefined;
  if (!p) return { linked: 0, created: 0, failed: 0 };
  const items = projectMissing(p);
  let linked = 0, created = 0, failed = 0;
  // 提案の登録・印・つながりを1つの書き込みにまとめる（印を付けられないまま、提案だけが残って自動で頼まれないように。PR #259 の ai-review の指摘）
  db().transaction(() => items.forEach((m, idx) => {
    if (db().prepare("SELECT 1 FROM missing_links WHERE project_id = ? AND idx = ?").get(p.id, idx)) return;
    const title = missingTitle(m);
    const human = needsHumanWork(m);
    const target = human ? "human" : "system";
    // 開いている同じ提案（出どころ missing）があれば、つなぐ
    const open = db().prepare("SELECT id FROM plan_requests WHERE source = 'missing' AND status = 'open' AND title = ? AND target = ? ORDER BY id DESC LIMIT 1").get(title, target) as { id: number } | undefined;
    let proposalId = open?.id ?? null;
    let createdNow = false;
    if (proposalId) linked++;
    else {
      proposalId = addProposal({
        title, target, source: "missing", projectId: p.id, scene: "アイデアの実験枠", exact: true,
        how: `${m.how}（待っている案件: #${p.id}「${p.title.slice(0, 40)}」。${human ? `人の作業: ${m.human}。運営者が用意してから、仕組みの改善として頼む` : "作り方は docs/design-tool-limits.md・docs/design-idea-free.md に沿う（要るものの種類を足し、作るときの決まり・機械のチェック・人の許可も一緒に足す）"}）`,
        why: m.why,
      });
      if (proposalId) { created++; createdNow = true; }
    }
    if (proposalId && !markProposalHumanMerge(proposalId, `アイデアの実験枠の足りない仕組み（案件 #${p.id}）`)) {
      // 印を付けられなければ、つながない（人を通らずにマージされうる提案に、案件を待たせない）
      // ここで入れたばかりの提案は消す（印のない提案を提案箱に残さない。運営者が手で頼んでも人に回らなくなるため。PR #259 の ai-review の指摘）
      if (createdNow) { db().prepare("DELETE FROM plan_requests WHERE id = ?").run(proposalId); created--; }
      else linked--;
      proposalId = null;
    }
    if (!proposalId) failed++;
    db().prepare("INSERT INTO missing_links (project_id, idx, what, proposal_id, human) VALUES (?, ?, ?, ?, ?)").run(p.id, idx, m.what, proposalId, human ? 1 : 0);
  }))();
  logEvent(p.id, "system", "missing-wait", `今ない仕組み（${items.map((m) => m.what).join("・")}）が要るため、仕組み待ちにしました（提案箱に新しく${created}件・開いている提案につないだのが${linked}件${failed ? `・提案を作れなかったのが${failed}件（同じ題の提案が最近見送られたなど。運営者が提案箱で確かめる）` : ""}）。足りない仕組みが全部できるまで作り始めません`);
  return { linked, created, failed };
}

// 案件の画面に出すもの
export type MissingLinkView = { what: string; human: boolean; proposalId: number | null; proposalStatus: string | null; done: boolean };
export function missingLinksView(projectId: number): MissingLinkView[] {
  return (db().prepare(`SELECT l.what, l.human, l.proposal_id, l.done_at, r.status FROM missing_links l LEFT JOIN plan_requests r ON r.id = l.proposal_id WHERE l.project_id = ? ORDER BY l.idx`).all(projectId) as { what: string; human: number; proposal_id: number | null; done_at: string | null; status: string | null }[])
    .map((r) => ({ what: r.what, human: r.human === 1, proposalId: r.proposal_id, proposalStatus: r.status, done: !!r.done_at }));
}
