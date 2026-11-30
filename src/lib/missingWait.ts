import { db, type ProjectRow } from "./db";
import { missingOf, type MissingNeed } from "./explore";
import { logEvent } from "./loop";
import { addProposal } from "./voices";
import { markProposalHumanMerge } from "./codeReview";
import { isNeedKind, needsOf, NEED_KINDS, type Need } from "./needs";
import { REPO_URL } from "./aiFix";
import type { Fetch } from "./routine";

// 仕組み待ち（docs/design-idea-free.md の第3段。11/29 に運営者が決めた）
// - アイデアの実験枠から、今ない仕組み（missing）が要る案が選ばれたら、案件にして「仕組み待ち」で止める（作り始めない）
// - 足りない仕組みを1つずつ提案箱の「仕組みの改善」に入れ（出どころ missing）、その提案から作られた PR は、いつも人に回す（印 human_merge）
// - 同じ仕組みの提案が、まだ開いている（出どころ missing）ときは、新しく入れずに、待っている案件をその提案につなぐ。ほかの出どころの提案にはまとめない
//   （ほかの出どころの提案は、印を付ける前に自動でマージされうるため。PR #256 の ai-review の指摘）
// - 人の作業（契約・鍵・審査・お金）が要るものは、自動では頼まず、運営者への頼み（target human）にする
// 第4段（advanceMissing。1時間に1回）:
// - 運営者への頼み（人の作業が要るもの）が「やった」になったら、作る提案（仕組みの改善）を入れ直してつなぐ
// - 足りない仕組みの提案の PR がマージされたら、PR の説明文から、足した要るものの種類（「要るものの種類: 〜」）と、
//   マージのあとの運営者の作業（「## マージのあとに運営者の作業が要ること」）を読む。作業が要るものは、運営者が案件の画面で「作業を終えた」にするまで、できたにしない
// - 足りない仕組みが全部できた案件は、その仕組みを要るもの（needs）に置き換えて、人の作業待ちに移す（運営者が「済み」で作り始める）
// - 仕組みが全部できないまま14日たった案件は、見送る（数え始めるのは、第4段が入ってから）

export const MISSING_WAIT_MAX = 3;
// 人の作業が要るか。「なし」だけでなく、「なし（サーバーの窓口を作る作業だけ）」のように、なしのあとに説明が続く書き方も、なしと読む
// （案件 #81 で、AI がこう書いた提案が運営者への頼みに回り、ルーティンに頼まれなかった。11/30 に運営者が直すと決めた）
// ただし、説明に人の作業らしい言葉（契約・鍵・審査・お金など）や、「ただし」・運営者の手の作業（管理画面・変数・SQL など）が書いてあれば、
// 人の作業が要るとみなす（頼み忘れより、運営者に回るほうを選ぶ。PR #265 の ai-review の指摘）
const NONE_HEAD = /^(?:なし|無し|特になし|特に無し|不要|ない)(?=$|[。．.、，,\s（(：:「『\-－—―])/;
const HUMAN_HINT = /契約|鍵|キー|審査|申請|申込|申し込|購入|支払|費用|お金|料金|課金|アカウント|署名|ただし|但し|運営者|人が|人の手|手で|手作業|管理画面|設定を変|変数|環境変数|SQL|Supabase|Vercel|Railway|GitHub/i;
export function needsHumanWork(m: Pick<MissingNeed, "human">): boolean {
  const h = m.human.trim();
  const head = NONE_HEAD.exec(h);
  if (!head) return true;
  return HUMAN_HINT.test(h.slice(head[0].length));
}
export const missingTitle = (m: Pick<MissingNeed, "what">) => `足りない仕組み: ${m.what}`.slice(0, 80);
// 人の作業が要るものの、運営者への頼みの題（作る提案と題を分ける。同じ題だと、やったあと7日は作る提案を入れられないため）
export const missingPrepTitle = (m: Pick<MissingNeed, "what">) => `足りない仕組みの用意: ${m.what}`.slice(0, 80);
// 第3段で作った運営者への頼みは、作る提案と同じ題（missingTitle）だった。その用意のあとに入れる作る提案は、この題にする（同じ題だと、やったあと7日は入れられないため。PR #261 の ai-review の指摘）
export const missingBuildTitle = (m: Pick<MissingNeed, "what">) => `足りない仕組みを作る: ${m.what}`.slice(0, 80);
export const MISSING_EXPIRE_DAYS = 14;
// 期限の内で、まだ仕組みを待っている案件（案件の表を p として使う）。見送った・期限を過ぎた・もう移した案件のつながりは、進めない（PR #261 の ai-review の指摘）
const ACTIVE_SQL = `p.stage = 'idea' AND p.missing_done_at IS NULL AND (p.missing_since IS NULL OR p.missing_since > datetime('now', '-${MISSING_EXPIRE_DAYS} days'))`;
// 開いている作る提案を探すときの題（第3段の頼みからの「足りない仕組みを作る:」と、ふつうの「足りない仕組み:」の両方。同じ仕組みを二重に頼まない。PR #261 の ai-review の指摘）
const BUILD_TITLES_SQL = "title IN (?, ?)";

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
    const human = needsHumanWork(m);
    const title = human ? missingPrepTitle(m) : missingTitle(m);
    const target = human ? "human" : "system";
    // 開いている同じ提案（出どころ missing）があれば、つなぐ
    const open = (human
      ? db().prepare("SELECT id FROM plan_requests WHERE source = 'missing' AND status = 'open' AND title = ? AND target = 'human' ORDER BY id DESC LIMIT 1").get(title)
      : db().prepare(`SELECT id FROM plan_requests WHERE source = 'missing' AND status = 'open' AND ${BUILD_TITLES_SQL} AND target = 'system' ORDER BY id DESC LIMIT 1`).get(missingTitle(m), missingBuildTitle(m))) as { id: number } | undefined;
    let proposalId = open?.id ?? null;
    let createdNow = false;
    if (proposalId) linked++;
    else {
      proposalId = addProposal({
        title, target, source: "missing", projectId: p.id, scene: "アイデアの実験枠", exact: true,
        how: `${m.how}（待っている案件: #${p.id}「${p.title.slice(0, 40)}」。${human ? `人の作業: ${m.human}。運営者が用意して「やった」にすると、作る提案（仕組みの改善）が提案箱に入る` : "作り方は docs/design-tool-limits.md・docs/design-idea-free.md に沿う（要るものの種類を足し、作るときの決まり・機械のチェック・人の許可も一緒に足す）"}）`,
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
  // 14日の見送りは、ここから数える（第4段）
  db().prepare("UPDATE projects SET missing_since = COALESCE(missing_since, datetime('now')) WHERE id = ?").run(p.id);
  logEvent(p.id, "system", "missing-wait", `今ない仕組み（${items.map((m) => m.what).join("・")}）が要るため、仕組み待ちにしました（提案箱に新しく${created}件・開いている提案につないだのが${linked}件${failed ? `・提案を作れなかったのが${failed}件（同じ題の提案が最近見送られたなど。運営者が提案箱で確かめる）` : ""}）。足りない仕組みが全部できるまで作り始めません`);
  return { linked, created, failed };
}

// 案件の画面に出すもの
export type MissingLinkView = { idx: number; what: string; human: boolean; prepared: boolean; prepareError: boolean; proposalId: number | null; proposalStatus: string | null; proposalTarget: string | null; pr: number | null; work: boolean; done: boolean };
export function missingLinksView(projectId: number): MissingLinkView[] {
  return (db().prepare(`SELECT l.idx, l.what, l.human, l.prepared_at, l.prepare_error_at, l.proposal_id, l.done_at, l.pr, l.work, r.status, r.target FROM missing_links l LEFT JOIN plan_requests r ON r.id = l.proposal_id WHERE l.project_id = ? ORDER BY l.idx`).all(projectId) as { idx: number; what: string; human: number; prepared_at: string | null; prepare_error_at: string | null; proposal_id: number | null; done_at: string | null; pr: number | null; work: number; status: string | null; target: string | null }[])
    .map((r) => ({ idx: r.idx, what: r.what, human: r.human === 1, prepared: !!r.prepared_at, prepareError: !!r.prepare_error_at && !r.prepared_at, proposalId: r.proposal_id, proposalStatus: r.status, proposalTarget: r.target, pr: r.pr, work: r.work === 1, done: !!r.done_at }));
}

// 14日の見送りまでの残りの日数（数え始めていなければ null）
export function missingDaysLeft(p: Pick<ProjectRow, "missing_since">): number | null {
  if (!p.missing_since) return null;
  const since = Date.parse(`${p.missing_since.replace(" ", "T")}Z`);
  if (!Number.isFinite(since)) return null;
  return Math.max(0, Math.ceil(MISSING_EXPIRE_DAYS - (Date.now() - since) / 86_400_000));
}

// 提案箱の画面に出す: その提案を待っている案件（提案の番号ごと）
export function missingWaitersByProposal(): Map<number, { id: number; title: string }[]> {
  const rows = db().prepare("SELECT l.proposal_id, p.id, p.title FROM missing_links l JOIN projects p ON p.id = l.project_id WHERE l.proposal_id IS NOT NULL AND l.done_at IS NULL AND p.stage = 'idea' ORDER BY p.id").all() as { proposal_id: number; id: number; title: string }[];
  const out = new Map<number, { id: number; title: string }[]>();
  for (const r of rows) out.set(r.proposal_id, [...(out.get(r.proposal_id) ?? []), { id: r.id, title: r.title }]);
  return out;
}

// ---- 第4段: 仕組みができたら、待っている案件を進める（docs/design-idea-free.md）----

// PR の説明文から読むもの。要るものの種類は「要るものの種類: store」のように1行で書く（docs/routine-proposal-fix.md）。「なし」や書いていなければ空
export function readMissingPr(body: string | null | undefined): { kind: string; work: boolean } {
  const text = body ?? "";
  const k = /^\s*要るものの種類\s*[:：]\s*`?([A-Za-z_][A-Za-z0-9_]*|なし)`?\s*$/m.exec(text);
  const kind = k && k[1] !== "なし" ? k[1] : "";
  // 「## マージのあとに運営者の作業が要ること」の節に、「なし」以外の中身があるか
  const sec = /^##\s*マージのあとに運営者の作業が要ること\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(text);
  // 種類の行は、作業の中身から外す（「なし」のすぐあとに種類の行を書いても、作業ありとしない。PR #261 の ai-review の指摘）
  const content = (sec?.[1] ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/^\s*要るものの種類\s*[:：].*$/gm, "").replace(/^[\s\-*・]*(なし|無し|特になし|ない)[。.]?\s*$/gm, "").trim();
  return { kind, work: !!content };
}

type LinkRow = { project_id: number; idx: number; what: string; proposal_id: number | null; human: number; done_at: string | null; pr: number | null; need_kind: string | null; work: number; merged_seen_at: string | null; prepared_at: string | null; prepare_error_at: string | null };

// 運営者への頼みが「やった」になったものに、作る提案（仕組みの改善）を入れ直してつなぐ。開いている同じ提案があれば、それにつなぐ
// 入れられなかったら、つながずに、次の回にもう一度試す（記録は最初の1回だけ。PR #261 の ai-review の指摘）
function promotePrepared(): number {
  const rows = db().prepare(`SELECT l.*, r.status FROM missing_links l JOIN plan_requests r ON r.id = l.proposal_id JOIN projects p ON p.id = l.project_id WHERE l.done_at IS NULL AND l.prepared_at IS NULL AND r.target = 'human' AND r.status = 'done' AND ${ACTIVE_SQL}`).all() as (LinkRow & { status: string })[];
  let n = 0;
  for (const l of rows) {
    db().transaction(() => {
      const prep = db().prepare("SELECT title, how, why FROM plan_requests WHERE id = ?").get(l.proposal_id) as { title: string; how: string; why: string };
      const title = prep.title === missingTitle(l) ? missingBuildTitle(l) : missingTitle(l);
      const open = db().prepare(`SELECT id FROM plan_requests WHERE source = 'missing' AND status = 'open' AND target = 'system' AND ${BUILD_TITLES_SQL} ORDER BY id DESC LIMIT 1`).get(missingTitle(l), missingBuildTitle(l)) as { id: number } | undefined;
      let id = open?.id ?? addProposal({ title, target: "system", source: "missing", projectId: l.project_id, scene: "アイデアの実験枠", exact: true, how: `${prep.how}（運営者が用意した: 提案箱 #${l.proposal_id}）`.slice(0, 600), why: prep.why });
      const createdNow = !open && !!id;
      if (id && !markProposalHumanMerge(id, `アイデアの実験枠の足りない仕組み（案件 #${l.project_id}・運営者が用意した）`)) {
        if (createdNow) db().prepare("DELETE FROM plan_requests WHERE id = ?").run(id);
        id = null;
      }
      if (!id) {
        if (!l.prepare_error_at) {
          logEvent(l.project_id, "system", "missing-prepared-error", `運営者が「${l.what}」を用意しましたが、作る提案を提案箱に入れられませんでした（同じ題の提案が最近見送られたなど）。1時間ごとに入れ直します。提案箱で確かめてください`);
          db().prepare("UPDATE missing_links SET prepare_error_at = datetime('now') WHERE project_id = ? AND idx = ?").run(l.project_id, l.idx);
        }
        return;
      }
      db().prepare("UPDATE missing_links SET prepared_at = datetime('now'), proposal_id = ? WHERE project_id = ? AND idx = ?").run(id, l.project_id, l.idx);
      logEvent(l.project_id, "system", "missing-prepared", `運営者が「${l.what}」を用意したので、作る提案（提案箱 #${id}）につなぎました`);
      n++;
    })();
  }
  return n;
}

// マージされた PR を読み、できた（または、運営者の作業待ち）にする
async function readMerged(fetchImpl: Fetch): Promise<number> {
  const rows = db().prepare(`SELECT l.*, r.ai_fix_pr FROM missing_links l JOIN plan_requests r ON r.id = l.proposal_id JOIN projects p ON p.id = l.project_id WHERE l.done_at IS NULL AND l.pr IS NULL AND r.target = 'system' AND r.ai_fix_pr_state = 'merged' AND r.ai_fix_pr IS NOT NULL AND ${ACTIVE_SQL}`).all() as (LinkRow & { ai_fix_pr: number })[];
  const repo = REPO_URL.replace("https://github.com/", "");
  const bodies = new Map<number, { kind: string; work: boolean }>();
  // 読めなかった PR は、その回は飛ばして、ほかの PR を読む（1件の失敗で、ほかの案件まで止めない。次の回に読み直す。PR #261 の ai-review の指摘）
  const failed = new Set<number>();
  let n = 0;
  for (const l of rows) {
    if (failed.has(l.ai_fix_pr)) continue;
    let pr = bodies.get(l.ai_fix_pr);
    if (!pr) {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}/pulls/${l.ai_fix_pr}`, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "ai-lab-dashboard", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        pr = readMissingPr(((await res.json()) as { body?: string | null }).body);
      } catch (e) {
        failed.add(l.ai_fix_pr);
        logEvent(l.project_id, "system", "missing-sync-error", `足りない仕組みの PR #${l.ai_fix_pr} を読めませんでした（${e instanceof Error ? e.message : String(e)}）。次の回に読み直します`.slice(0, 300));
        continue;
      }
      bodies.set(l.ai_fix_pr, pr);
    }
    db().prepare("UPDATE missing_links SET pr = ?, need_kind = ?, work = ?, merged_seen_at = datetime('now') WHERE project_id = ? AND idx = ?").run(l.ai_fix_pr, pr.kind, pr.work ? 1 : 0, l.project_id, l.idx);
    logEvent(l.project_id, "system", "missing-merged", `「${l.what}」の仕組みの PR #${l.ai_fix_pr} がマージされました（要るものの種類: ${pr.kind || "書いていない"}${pr.work ? "・マージのあとに運営者の作業が要る。終えたら案件の画面で「作業を終えた」にしてください" : ""}）`);
    n++;
  }
  return n;
}

// マージを見つけたもので、運営者の作業がないものを、できたにする。種類が今のコードにないとき（新しい版がまだ出ていない）は、1日待ってから「そのほか」にする
// projectId: その案件だけ（「作業を終えた」から。ほかの案件を進めない。PR #261 の ai-review の指摘）
function settleMerged(projectId?: number): number {
  const rows = db().prepare(`SELECT l.* FROM missing_links l JOIN projects p ON p.id = l.project_id WHERE l.done_at IS NULL AND l.pr IS NOT NULL AND l.work = 0 AND ${ACTIVE_SQL}${projectId === undefined ? "" : " AND p.id = ?"}`).all(...(projectId === undefined ? [] : [projectId])) as LinkRow[];
  let n = 0;
  for (const l of rows) {
    const known = !l.need_kind || isNeedKind(l.need_kind);
    const old = !!db().prepare("SELECT 1 FROM missing_links WHERE project_id = ? AND idx = ? AND merged_seen_at <= datetime('now', '-1 day')").get(l.project_id, l.idx);
    if (!known && !old) continue;
    if (!known) logEvent(l.project_id, "system", "missing-kind-unknown", `PR #${l.pr} に書かれた要るものの種類「${l.need_kind}」が、1日たっても今の版にないため、「そのほか」として扱います`);
    // 「そのほか」に決めた種類は保存する（あとでその種類の版が出ても、経過の記録と要るものを食い違わせない。PR #261 の ai-review の指摘）
    db().prepare("UPDATE missing_links SET done_at = datetime('now'), need_kind = ? WHERE project_id = ? AND idx = ?").run(known ? l.need_kind : "other", l.project_id, l.idx);
    n++;
  }
  return n;
}

// 運営者が、マージのあとの作業（SQL・変数など）を終えた（案件の画面の「作業を終えた」）
export function markMissingWorkDone(projectId: number, idx: number) {
  const l = db().prepare("SELECT * FROM missing_links WHERE project_id = ? AND idx = ?").get(projectId, idx) as LinkRow | undefined;
  if (!l || l.done_at || !l.pr || !l.work) throw new Error("マージのあとの作業を待っている、足りない仕組みではありません");
  // 期限の内の仕組み待ちだけ受け付ける（見送ったあとの古い画面や、14日を過ぎたあとに押されても、人の作業待ちに移さない。PR #261 の ai-review の指摘）
  const p = db().prepare(`SELECT 1 FROM projects p WHERE p.id = ? AND ${MISSING_WAIT_SQL} AND p.missing_done_at IS NULL AND (p.missing_since IS NULL OR p.missing_since > datetime('now', ?))`).get(projectId, `-${MISSING_EXPIRE_DAYS} days`);
  if (!p) throw new Error(`仕組み待ちの案件ではないか、${MISSING_EXPIRE_DAYS}日の期限を過ぎています`);
  db().prepare("UPDATE missing_links SET work = 0 WHERE project_id = ? AND idx = ?").run(projectId, idx);
  logEvent(projectId, "human", "missing-work-done", `「${l.what}」の仕組み（PR #${l.pr}）の、マージのあとの作業を終えました`);
  settleMerged(projectId);
  moveReady(projectId);
}

// 足りない仕組みが全部できた案件を、人の作業待ちに移す。足りない仕組みは、PR が足した要るものの種類（なければ「そのほか」）の要るものに置き換える
// 期限の内の案件だけ移す（見回りの途中で期限をまたいだ案件も移さない。PR #261 の ai-review の指摘）
function moveReady(projectId?: number): number {
  const ps = db().prepare(`SELECT p.* FROM projects p WHERE p.missing IS NOT NULL AND ${ACTIVE_SQL}${projectId === undefined ? "" : " AND p.id = ?"}
    AND EXISTS (SELECT 1 FROM missing_links l WHERE l.project_id = p.id) AND NOT EXISTS (SELECT 1 FROM missing_links l WHERE l.project_id = p.id AND l.done_at IS NULL)`).all(...(projectId === undefined ? [] : [projectId])) as ProjectRow[];
  for (const p of ps) {
    const items = projectMissing(p);
    const links = db().prepare("SELECT * FROM missing_links WHERE project_id = ? ORDER BY idx").all(p.id) as LinkRow[];
    const added: Need[] = links.map((l) => {
      const m = items[l.idx];
      // 外部の API は、案件ごとに決まり（api）が要るので、ここでは「そのほか」にする
      const kind = l.need_kind && isNeedKind(l.need_kind) && l.need_kind !== "api" ? l.need_kind : "other";
      return { kind, what: `${l.what}${l.pr ? `（PR #${l.pr} で足した仕組み）` : ""}`.slice(0, 100), why: (m?.why ?? "").slice(0, 160) };
    });
    const before = p.needs ? needsOf(JSON.parse(p.needs)) : [];
    const all = [...before, ...added];
    const kept = all.slice(0, 3);
    db().prepare("UPDATE projects SET needs = ?, needs_done = 0, needs_done_at = NULL, missing_done_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(JSON.stringify(kept), p.id);
    logEvent(p.id, "system", "missing-ready", `足りない仕組み（${links.map((l) => l.what).join("・")}）が全部できたので、人の作業待ちに移しました（要るもの: ${kept.map((n) => `${NEED_KINDS[n.kind].label}: ${n.what}`).join(" / ")}${all.length > kept.length ? `。3つを超えた分（${all.slice(3).map((n) => n.what).join("・")}）は載せていません` : ""}）。用意できたら、案件の画面で「済み」にすると作り始めます`);
  }
  return ps.length;
}

// 仕組みが全部できないまま14日たった案件を見送る。数え始めは missing_since（第4段が入る前からの案件は、第4段が入って最初に見たとき）
function expireWaiting(): number {
  db().prepare("UPDATE projects SET missing_since = datetime('now') WHERE missing IS NOT NULL AND missing_since IS NULL AND stage = 'idea' AND missing_done_at IS NULL").run();
  const ps = db().prepare(`SELECT p.id, p.title FROM projects p WHERE ${MISSING_WAIT_SQL} AND p.missing_since <= datetime('now', ?)`).all(`-${MISSING_EXPIRE_DAYS} days`) as { id: number; title: string }[];
  for (const p of ps) {
    db().prepare("UPDATE projects SET stage = 'rejected', updated_at = datetime('now') WHERE id = ? AND stage = 'idea'").run(p.id);
    logEvent(p.id, "system", "missing-expired", `足りない仕組みが${MISSING_EXPIRE_DAYS}日たっても全部できなかったため、見送りました（提案箱の提案は、ほかの案件のために残します）`);
  }
  return ps.length;
}

// 1時間に1回（scheduler.ts。提案の PR の状態を読んだあと）
const gAdvance = globalThis as unknown as { __aiLabMissingAdvance?: number };
export async function advanceMissing(fetchImpl: Fetch = fetch, force = false): Promise<{ prepared: number; merged: number; done: number; ready: number; expired: number }> {
  if (!force && gAdvance.__aiLabMissingAdvance && Date.now() - gAdvance.__aiLabMissingAdvance < 3_600_000) return { prepared: 0, merged: 0, done: 0, ready: 0, expired: 0 };
  gAdvance.__aiLabMissingAdvance = Date.now();
  // 期限の見送りを先にする（14日を過ぎてからそろったものを、人の作業待ちに移さない。「作業を終えた」と同じ判断。PR #261 の ai-review の指摘）
  const expired = expireWaiting();
  const prepared = promotePrepared();
  const merged = await readMerged(fetchImpl);
  const done = settleMerged();
  const ready = moveReady();
  return { prepared, merged, done, ready, expired };
}
