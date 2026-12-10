import crypto from "node:crypto";
import { db, type ProjectRow } from "./db";
import { needsOf, type NeedKind } from "./needs";
import { toolAiSpecOf, usesToolAi, type ToolAiSpec } from "../../lp-site/src/lp/toolAi";
import { toolSharedSpecOf, usesToolShared, type ToolSharedSpec } from "../../lp-site/src/lp/toolShared";

// ツールが外の仕組みを使うときの許可（docs/design-tool-limits.md の「共通の作り」）。その場で AI を呼ぶ（③）と、みんなで共有する保存（①）で同じ仕組みを使う
// - 使ってよい案件: アイデアの「要るもの」にその仕組みがあり、人が「済み」にした案件だけ（markNeedsDone。ツールを作る流れからは変えられない）
// - 決まり（AI への指示・共有の保存の選択肢など）: ツールを入れるときに <script type="application/json" id="lab-ai">・<script … id="lab-shared"> で添えたものを、
//   ツールのコード（HTML のハッシュ）ごとに持つ
// - 承認: 人が公開を承認したときに、そのコードと決まりの組み合わせを承認する。コードか決まりが変われば、承認し直す（前の承認は引き継がない）
// - 公開: 承認された決まりだけを公開サイトに渡す（publish.ts）。全自動の公開・自動改善の差し替えでは承認しない（loop.ts）

export type GateKind = "ai" | "shared";
type GateSpec = { ai: ToolAiSpec; shared: ToolSharedSpec };

const GATES: { [K in GateKind]: { table: string; revs: string; need: NeedKind; ever: string; tag: string; parse: (v: unknown) => GateSpec[K] | string; out: (s: GateSpec[K]) => unknown } } = {
  ai: { table: "tool_ai_specs", revs: "tool_ai_spec_revs", need: "ai", ever: "ai_approved_ever", tag: "lab-ai", parse: toolAiSpecOf, out: (s) => ({ instruction: s.instruction, inputMax: s.inputMax, outputMax: s.outputMax }) },
  shared: { table: "tool_shared_specs", revs: "tool_shared_spec_revs", need: "store", ever: "shared_approved_ever", tag: "lab-shared", parse: toolSharedSpecOf, out: (s) => ({ ...(s.choices ? { choices: s.choices } : {}), ...(s.score ? { score: s.score } : {}), ...(s.polls ? { polls: s.polls } : {}) }) },
};
const KINDS = Object.keys(GATES) as GateKind[];

const hashOf = (html: string) => crypto.createHash("sha256").update(html).digest("hex");

// この案件のツールは、その仕組みを使ってよいか（人が「済み」にした、その仕組みが要る案件か）
export function gateAllowed(kind: GateKind, p: Pick<ProjectRow, "needs" | "needs_done">): boolean {
  if (!p.needs || p.needs_done !== 1) return false;
  try { return needsOf(JSON.parse(p.needs)).some((n) => n.kind === GATES[kind].need); } catch { return false; }
}
export const aiAllowed = (p: Pick<ProjectRow, "needs" | "needs_done">) => gateAllowed("ai", p);
export const sharedAllowed = (p: Pick<ProjectRow, "needs" | "needs_done">) => gateAllowed("shared", p);
// URLで呼び出せる記録（提案箱 #134）を使ってよいか。決まりを添えない（数の配列の形は決まっている）ので、承認の仕組み（GATES）には入れず、
// 人が「済み」にした、記録が要る案件かだけを見る。使うツールは全自動では公開しない（loop.ts の autoPublishBlocked）
export function recordAllowed(p: Pick<ProjectRow, "needs" | "needs_done">): boolean {
  if (!p.needs || p.needs_done !== 1) return false;
  try { return needsOf(JSON.parse(p.needs)).some((n) => n.kind === "record"); } catch { return false; }
}

// 今のツールのコード（なければ null）
export function toolHtmlOf(p: Pick<ProjectRow, "lp">): string | null {
  if (!p.lp) return null;
  try {
    const html = (JSON.parse(p.lp) as { tool?: { html?: unknown } }).tool?.html;
    return typeof html === "string" ? html : null;
  } catch { return null; }
}

// ツールのコードに添えた決まりと、承認したか（添えていなければ null）
export function gateSpecFor<K extends GateKind>(kind: K, projectId: number, html: string): { spec: GateSpec[K]; approved: boolean } | null {
  const g = GATES[kind];
  const r = db().prepare(`SELECT spec, approved_at FROM ${g.table} WHERE project_id = ? AND html_hash = ?`).get(projectId, hashOf(html)) as { spec: string; approved_at: string | null } | undefined;
  if (!r) return null;
  let spec: GateSpec[K] | string;
  try { spec = (g.parse as (v: unknown) => GateSpec[K] | string)(JSON.parse(r.spec)); } catch { return null; }
  return typeof spec === "string" ? null : { spec, approved: !!r.approved_at };
}
export const aiSpecFor = (projectId: number, html: string) => gateSpecFor("ai", projectId, html);

// 公開サイトに渡す決まり（承認したものだけ。なければ undefined）
export function approvedGateSpec<K extends GateKind>(kind: K, projectId: number, html: string): GateSpec[K] | undefined {
  const s = gateSpecFor(kind, projectId, html);
  return s?.approved ? s.spec : undefined;
}
export const approvedAiSpec = (projectId: number, html: string) => approvedGateSpec("ai", projectId, html);

// まだ承認していない決まりが、今のツールに添えてあるか（全自動の公開・自動改善を止める）
export function gateSpecPending(p: Pick<ProjectRow, "id" | "lp">): boolean {
  const html = toolHtmlOf(p);
  return !!html && KINDS.some((k) => { const s = gateSpecFor(k, p.id, html); return !!s && !s.approved; });
}
export const aiSpecPending = gateSpecPending;

// 自動改善で、承認を取り直さずに差し替えてよいか（紹介ページだけ直してコードが同じなら、前の承認のまま）
// 前に承認したことのある仕組み（AI・共有の保存）ごとに、今のコードの決まりが承認済みであること。承認していない決まりが1つでもあれば、だめ
// （承認済みの仕組みが外れる変更も、人の承認に回す。共有の保存だけ承認済みでも、AI の決まりが外れていればだめ。PR #244 の ai-review の指摘）
export function gatesApproved(p: Pick<ProjectRow, "id" | "lp">): boolean {
  const html = toolHtmlOf(p);
  if (!html) return false;
  const ever = db().prepare("SELECT ai_approved_ever, shared_approved_ever FROM projects WHERE id = ?").get(p.id) as { ai_approved_ever: number; shared_approved_ever: number } | undefined;
  const everOf: Record<GateKind, boolean> = { ai: !!ever?.ai_approved_ever, shared: !!ever?.shared_approved_ever };
  let any = false;
  for (const k of KINDS) {
    const s = gateSpecFor(k, p.id, html);
    if (s && !s.approved) return false;
    if (everOf[k] && !s) return false;
    if (s) any = true;
  }
  return any;
}

// この案件で、人が決まりを承認したことがあるか（その仕組みを使うツールとして公開したことがある）
// 決まりの表は、入れ直すと承認の印が消えるので、案件の印（ai_approved_ever・shared_approved_ever）で見る（PR #240 の ai-review の指摘）
export function gateEverApproved(projectId: number): boolean {
  const r = db().prepare("SELECT ai_approved_ever, shared_approved_ever FROM projects WHERE id = ?").get(projectId) as { ai_approved_ever: number; shared_approved_ever: number } | undefined;
  return !!r && (!!r.ai_approved_ever || !!r.shared_approved_ever);
}
export const aiEverApproved = gateEverApproved;

// コードと、添えた決まり（AI・共有の保存）の組み合わせの印。運営者がカードで見たものと、承認するときの今のものが同じかを確かめる（views.ts・loop.ts の decide）
export function gateDigest(html: string, specs: { ai: ToolAiSpec | null; shared: ToolSharedSpec | null }): string {
  const ai = specs.ai ? [specs.ai.instruction, specs.ai.inputMax, specs.ai.outputMax] : null;
  // 設問ごとの答え（polls）は、あるときだけ足す（ない決まりの印は、前と同じに保つ。12/4 に足した）
  const shared = specs.shared ? [specs.shared.choices ?? null, specs.shared.score ? [specs.shared.score.order, specs.shared.score.min, specs.shared.score.max] : null, ...(specs.shared.polls ? [[specs.shared.polls.questions, specs.shared.polls.choices]] : [])] : null;
  return crypto.createHash("sha256").update(`${hashOf(html)}\n${JSON.stringify([ai, shared])}`).digest("hex");
}

// 今のツールのコードと、それに添えた決まりの組み合わせの印（決まりがひとつもなければ null）
export function currentGateDigest(p: Pick<ProjectRow, "id" | "lp">): string | null {
  const html = toolHtmlOf(p);
  if (!html) return null;
  const ai = gateSpecFor("ai", p.id, html)?.spec ?? null;
  const shared = gateSpecFor("shared", p.id, html)?.spec ?? null;
  return ai || shared ? gateDigest(html, { ai, shared }) : null;
}
export const currentAiDigest = currentGateDigest;
// 前の形の、コードと AI の指示だけの印（互換のために残す。新しい承認の流れでは gateDigest を使う。PR #244 の ai-review の指摘）
export const aiDigest = (html: string, spec: ToolAiSpec): string =>
  crypto.createHash("sha256").update(`${hashOf(html)}\n${JSON.stringify([spec.instruction, spec.inputMax, spec.outputMax])}`).digest("hex");

// ツールを入れるときに、そのコードの決まりを入れ替える（決まりなしで入れ直したら消す）。戻す関数を返す（取り込みが失敗したとき用。playVideo.ts の台本と同じ）
// 同じコードに同じ決まりを入れ直したときだけ、前の承認を残す（コードか決まりが変われば、承認し直す）
export function replaceGateSpec<K extends GateKind>(kind: K, projectId: number, html: string, spec: GateSpec[K] | null): () => void {
  const g = GATES[kind];
  const hash = hashOf(html);
  const before = db().prepare(`SELECT spec, at, approved_at FROM ${g.table} WHERE project_id = ? AND html_hash = ?`).get(projectId, hash) as { spec: string; at: string; approved_at: string | null } | undefined;
  if (spec) {
    db().prepare(`INSERT INTO ${g.table} (project_id, html_hash, spec) VALUES (?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET at = datetime('now'), approved_at = CASE WHEN spec = excluded.spec THEN approved_at ELSE NULL END, spec = excluded.spec`)
      .run(projectId, hash, JSON.stringify(spec));
  } else db().prepare(`DELETE FROM ${g.table} WHERE project_id = ? AND html_hash = ?`).run(projectId, hash);
  const mine = bumpRev(kind, projectId, hash);
  return () => {
    // 戻すのは、ここで書いたあとに誰も書き換えていない（入れ直し・消す・承認をしていない）ときだけ
    // 内容では見分けられない（同じ決まりを書いた別の取り込み・そのあとの承認）ので、書くたびに進める番号で見る（PR #240 の ai-review の指摘）
    if (revOf(kind, projectId, hash) !== mine) return;
    if (before) db().prepare(`INSERT INTO ${g.table} (project_id, html_hash, spec, at, approved_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET spec = excluded.spec, at = excluded.at, approved_at = excluded.approved_at`).run(projectId, hash, before.spec, before.at, before.approved_at);
    else db().prepare(`DELETE FROM ${g.table} WHERE project_id = ? AND html_hash = ?`).run(projectId, hash);
    bumpRev(kind, projectId, hash);
  };
}
export const replaceAiSpec = (projectId: number, html: string, spec: ToolAiSpec | null) => replaceGateSpec("ai", projectId, html, spec);

// コードがその仕組みの窓口（window.labAi・window.labShared）を使っているか
const USES: Record<GateKind, (html: string) => boolean> = { ai: usesToolAi, shared: usesToolShared };

// AIがツールを作り直したときに、前の版のコードに添えてあった決まりを、新しいコードにも添える（承認は引き継がない。公開の承認で人が確かめ直す）
// 決まりはコード（HTML のハッシュ）ごとに持つので、引き継がないと、窓口を使っているのに決まりがない版になり、公開サイトでその仕組みが黙って使えなくなる
// （#86 の第2版で、みんなの記録の順位と人数が出なくなった。12/10 に運営者が見つけた）
// 新しいコードに決まりがすでにある・窓口を使っていない・この案件で使ってよくない仕組みは、何もしない。引き継いだ仕組みを返す
export function carryGateSpecs(p: Pick<ProjectRow, "id" | "needs" | "needs_done">, prevHtml: string | undefined, html: string): GateKind[] {
  if (!prevHtml || prevHtml === html) return [];
  const out: GateKind[] = [];
  for (const kind of KINDS) {
    if (!USES[kind](html) || !gateAllowed(kind, p) || gateSpecFor(kind, p.id, html)) continue;
    const prev = gateSpecFor(kind, p.id, prevHtml);
    if (!prev) continue;
    replaceGateSpec(kind, p.id, html, prev.spec);
    out.push(kind);
  }
  return out;
}

// 決まりの付け直しで見る案件の項目
type ReattachTarget = Pick<ProjectRow, "id" | "lp" | "needs" | "needs_done" | "public_slug" | "public_version" | "lp_version" | "stage">;
// 今の版が公開中か（付け直したら、承認して公開サイトに出し直す）
export const reattachLive = (p: Pick<ProjectRow, "public_slug" | "public_version" | "lp_version" | "stage">) => !!p.public_slug && p.public_version === p.lp_version && p.stage !== "killed";

// 今のコードに付いている決まりのうち、まだ承認していない仕組み
export function pendingGateKinds(p: Pick<ProjectRow, "id" | "lp">): GateKind[] {
  const html = toolHtmlOf(p);
  return html ? KINDS.filter((k) => { const s = gateSpecFor(k, p.id, html); return !!s && !s.approved; }) : [];
}

// 決まりが抜けた仕組みに、この案件で前に付けていた決まりを付け直す案（承認したことのあるものを先に、その中で新しいもの）
// 公開中の版の決まりが作り直しで外れたとき、AI に作り直させずに直すため（#86。12/10 に運営者が決めた）
// - live: 公開中の版か（押すと、付け直した決まりを承認して出し直す）。公開中の版で、ほかに承認していない決まりが付いているときは案を出さない
//   （承認すると、カードに出していない決まりまで承認してしまうため。PR #385 の ai-review の指摘）
// - digest: 付け直したあとのコードと決まりの組み合わせに、付け直す仕組みと、承認して出し直すかを足した印（画面で見せたものと、押したときのものが同じかを確かめる）
export function reattachCandidate(p: ReattachTarget): { specs: Partial<GateSpec>; kinds: GateKind[]; live: boolean; digest: string } | null {
  const html = toolHtmlOf(p);
  if (!html) return null;
  const specs: Partial<GateSpec> = {};
  for (const kind of gatesMissing(p)) {
    const g = GATES[kind];
    const rows = db().prepare(`SELECT spec FROM ${g.table} WHERE project_id = ? ORDER BY approved_at IS NULL, COALESCE(approved_at, at) DESC, at DESC`).all(p.id) as { spec: string }[];
    for (const r of rows) {
      let v: GateSpec[typeof kind] | string;
      try { v = (g.parse as (x: unknown) => GateSpec[typeof kind] | string)(JSON.parse(r.spec)); } catch { continue; }
      if (typeof v === "string") continue;
      (specs as Record<GateKind, unknown>)[kind] = v;
      break;
    }
  }
  const kinds = KINDS.filter((k) => !!specs[k]);
  if (!kinds.length) return null;
  const live = reattachLive(p);
  if (live && pendingGateKinds(p).length) return null;
  const now = (k: GateKind) => gateSpecFor(k, p.id, html)?.spec ?? null;
  const combo = gateDigest(html, { ai: specs.ai ?? (now("ai") as ToolAiSpec | null), shared: specs.shared ?? (now("shared") as ToolSharedSpec | null) });
  const digest = crypto.createHash("sha256").update(`${combo}\n${kinds.join(",")}\n${live ? "live" : "draft"}`).digest("hex");
  return { specs, kinds, live, digest };
}

// 案を、今のツールのコードに付ける（承認はしない）。付けた仕組みと、公開中の版かを返す。印が画面で見せたものと違えば、何もせずに null
export function reattachGateSpecs(p: ReattachTarget, digest: string): { kinds: GateKind[]; live: boolean } | null {
  return db().transaction(() => {
    const c = reattachCandidate(p);
    const html = toolHtmlOf(p);
    if (!c || !html || c.digest !== digest) return null;
    for (const k of c.kinds) replaceGateSpec(k, p.id, html, c.specs[k] as GateSpec[typeof k]);
    return { kinds: c.kinds, live: c.live };
  })();
}

// 付け直した決まりを外す（承認や出し直しに失敗したとき、カードからやり直せるように）
export function detachGateSpecs(p: Pick<ProjectRow, "id" | "lp">, kinds: GateKind[]): void {
  const html = toolHtmlOf(p);
  if (html) for (const k of kinds) replaceGateSpec(k, p.id, html, null);
}

// 今のツールが窓口を使っているのに、決まりが添えられていない仕組み（この案件で使ってよいものだけ）
// 公開サイトは決まりのない頼みに答えないので、このまま公開すると、その仕組み（順位・人数・その場の AI）が出ない
export function gatesMissing(p: Pick<ProjectRow, "id" | "lp" | "needs" | "needs_done">): GateKind[] {
  const html = toolHtmlOf(p);
  if (!html) return [];
  return KINDS.filter((k) => USES[k](html) && gateAllowed(k, p) && !gateSpecFor(k, p.id, html));
}

// 決まりを書き換えた回数の番号（コードごと。決まりの行を消しても残るよう、別の表に持つ）
function bumpRev(kind: GateKind, projectId: number, hash: string): number {
  db().prepare(`INSERT INTO ${GATES[kind].revs} (project_id, html_hash, rev) VALUES (?, ?, 1) ON CONFLICT(project_id, html_hash) DO UPDATE SET rev = rev + 1`).run(projectId, hash);
  return revOf(kind, projectId, hash);
}
const revOf = (kind: GateKind, projectId: number, hash: string): number =>
  (db().prepare(`SELECT rev FROM ${GATES[kind].revs} WHERE project_id = ? AND html_hash = ?`).get(projectId, hash) as { rev: number } | undefined)?.rev ?? 0;

// 人が公開を承認したときに、今のツールのコードと、添えた決まりの組み合わせを承認する。承認した（すでにすべて承認済みで許可もある場合も含む）なら true
// digest: 運営者がカードで見た組み合わせの印。今のものと違えば承認しない。使ってよい案件でなくなった仕組み（人の作業待ちに戻した など）の決まりは承認しない
// 最新の案件（コード・許可）と決まりの読み取り、印の照合、承認の書き込みを、1つのトランザクションで行う（照合と書き込みの間に決まりが差し替わらない。PR #244 の ai-review の指摘）
export function approveGateSpecs(target: number | Pick<ProjectRow, "id">, digest: string): boolean {
  const projectId = typeof target === "number" ? target : target.id;
  return db().transaction(() => {
    const p = db().prepare("SELECT id, lp, needs, needs_done FROM projects WHERE id = ?").get(projectId) as Pick<ProjectRow, "id" | "lp" | "needs" | "needs_done"> | undefined;
    const html = p ? toolHtmlOf(p) : null;
    if (!p || !html || currentGateDigest(p) !== digest) return false;
    // 今のコードに添えてある決まりの仕組みが、承認済みかどうかにかかわらず、どれも使ってよいかを先に確かめる。1つでも許可がなければ、何も書かない
    // （許可のある片方だけ承認して、公開は断られたのに承認の記録だけ変わる・許可が取り消された仕組みの決まりを付けたまま公開に進む、ということをしない。PR #245 の ai-review の指摘）
    const attached = KINDS.filter((k) => !!gateSpecFor(k, p.id, html));
    if (!attached.length || attached.some((k) => !gateAllowed(k, p))) return false;
    const pending = attached.filter((k) => !gateSpecFor(k, p.id, html)!.approved);
    let any = pending.length === 0; // すべて承認済みで許可もあれば、書かずに true
    for (const kind of pending) {
      const g = GATES[kind];
      const ok = db().prepare(`UPDATE ${g.table} SET approved_at = datetime('now') WHERE project_id = ? AND html_hash = ? AND approved_at IS NULL`).run(p.id, hashOf(html)).changes > 0;
      if (!ok) continue;
      any = true;
      db().prepare(`UPDATE projects SET ${g.ever} = 1 WHERE id = ?`).run(p.id);
      bumpRev(kind, p.id, hashOf(html));
    }
    return any;
  })();
}

// 公開の承認のカードに出す決まりと、その組み合わせの印を、1回の読み取りで作る（表示と印がずれない。PR #244 の ai-review の指摘）
export function gatesSnapshot(projectId: number): { digest: string; ai: { spec: ToolAiSpec; approved: boolean } | null; shared: { spec: ToolSharedSpec; approved: boolean } | null } | null {
  return db().transaction(() => {
    const p = db().prepare("SELECT id, lp FROM projects WHERE id = ?").get(projectId) as Pick<ProjectRow, "id" | "lp"> | undefined;
    const html = p ? toolHtmlOf(p) : null;
    if (!html) return null;
    const ai = gateSpecFor("ai", projectId, html);
    const shared = gateSpecFor("shared", projectId, html);
    if (!ai && !shared) return null;
    return { digest: gateDigest(html, { ai: ai?.spec ?? null, shared: shared?.spec ?? null }), ai, shared };
  })();
}

export const approveAiSpec = approveGateSpecs;

// 今のツールを、直す人（ルーティン・運営者の手元の Claude Code）に渡すときの HTML。添えてある決まりがあれば、
// 入れるときと同じ形（lab-ai・lab-shared）で最後に付ける（直したツールを入れ直すときに、決まりが抜けて使えなくならないように）
export function toolHtmlForFix(projectId: number, html: string): string {
  let out = html;
  for (const kind of KINDS) {
    const s = gateSpecFor(kind, projectId, html);
    if (!s) continue;
    const json = JSON.stringify((GATES[kind].out as (v: GateSpec[typeof kind]) => unknown)(s.spec)).replace(/</g, "\\u003c");
    out += `\n<script type="application/json" id="${GATES[kind].tag}">${json}</script>\n`;
  }
  return out;
}
