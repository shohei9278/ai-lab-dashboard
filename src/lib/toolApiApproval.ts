import crypto from "node:crypto";
import { db, getSettings, type ProjectRow } from "./db";
import { needsOf, type Need } from "./needs";
import { apiKeyBinding, apiKeyVar, apiSpecShownProblem, type ToolApiSpec } from "../../lp-site/src/lp/toolApi";

// 外部の API を使う案件の承認（docs/design-tool-limits.md の ②。第1段）
// - AI がアイデアの「要るもの」（needs の api）に API の決まりを書き、運営者が案件の画面で承認か却下を決める（承認・却下の操作は loop.ts の approveToolApis・rejectToolApis）
// - 鍵が要る API は、鍵の登録（提供元・ホスト・付け方）ごとに番号を振り、変数の名前（LAB_API_KEY_<案件番号>_<番号>）を仕組みが決める
//   登録にひも付けたもののどれかが変わったら、新しい番号（新しい変数）にし、その変数が公開サイトに入るまで承認できない（PR #250 の ai-review の指摘）
// - 承認した決まりは、ここ（SQLite）と Supabase の tool_api_specs に置く。公開サイトの中継（第2段）は Supabase の方を読む

export type ApiNeed = { what: string; why: string; spec: ToolApiSpec | null; error: string | null };

// 案件の、外部の API の要るもの
export function apiNeedsOf(p: Pick<ProjectRow, "needs">): ApiNeed[] {
  if (!p.needs) return [];
  let raw: unknown;
  try { raw = JSON.parse(p.needs); } catch { return []; }
  return needsOf(raw).filter((n: Need) => n.kind === "api").map((n) => ({ what: n.what, why: n.why, spec: n.api ?? null, error: n.api ? null : n.api_error ?? "API の決まり（api）がありません" }));
}

// 承認できない理由（決まりが正しくない・名前が重なる）。なければ null
export function apiNeedsProblem(needs: ApiNeed[]): string | null {
  if (!needs.length) return "外部の API の要るものがありません";
  const bad = needs.find((n) => !n.spec);
  if (bad) return `API の決まりが正しくありません（${bad.what}: ${bad.error}）`;
  const names = needs.map((n) => n.spec!.name);
  if (new Set(names).size !== names.length) return "同じ名前の API が2つあります";
  // 依頼文に写すものに、URL・ホスト名・鍵の変数の名前が入っていたら承認しない（承認するときだけ見る）
  for (const n of needs) { const p = apiSpecShownProblem(n.spec!); if (p) return `${n.spec!.name}: ${p}`; }
  return null;
}

type KeyRow = { id: number; project_id: number; provider: string; host: string; key_in: string; key_name: string };

// 決まりにひも付く鍵の登録（読むだけ。なければ null）
export function apiKeyRowFor(projectId: number, spec: ToolApiSpec): KeyRow | null {
  const b = apiKeyBinding(spec);
  if (!b) return null;
  return (db().prepare("SELECT * FROM tool_api_keys WHERE project_id = ? AND provider = ? AND host = ? AND key_in = ? AND key_name = ? ORDER BY id DESC LIMIT 1")
    .get(projectId, b.provider, b.host, b.key_in, b.key_name) as KeyRow | undefined) ?? null;
}

// 決まりにひも付く鍵の登録を、なければ作る（番号を振る）。鍵が要らなければ null
export function ensureApiKey(projectId: number, spec: ToolApiSpec): KeyRow | null {
  const b = apiKeyBinding(spec);
  if (!b) return null;
  const found = apiKeyRowFor(projectId, spec);
  if (found) return found;
  const id = Number(db().prepare("INSERT INTO tool_api_keys (project_id, provider, host, key_in, key_name) VALUES (?, ?, ?, ?, ?)").run(projectId, b.provider, b.host, b.key_in, b.key_name).lastInsertRowid);
  return { id, project_id: projectId, ...b };
}

// 案件の、鍵が要る API の鍵の登録を、なければ作る（案件を作ったときと、運営者が鍵を確かめるときに呼ぶ）
export function registerApiKeys(projectId: number, needs: ApiNeed[]): void {
  for (const n of needs) if (n.spec?.key) ensureApiKey(projectId, n.spec);
}

type ApprovalRow = { project_id: number; name: string; spec: string; key_id: number | null; rev: number; approved_at: string };

export function apiApprovalOf(projectId: number, name: string): ApprovalRow | null {
  return (db().prepare("SELECT * FROM tool_api_approvals WHERE project_id = ? AND name = ?").get(projectId, name) as ApprovalRow | undefined) ?? null;
}

// その決まりが、今の形のまま（同じ決まり・同じ鍵の登録で）承認されているか
export function apiSpecApproved(projectId: number, spec: ToolApiSpec): boolean {
  const a = apiApprovalOf(projectId, spec.name);
  if (!a || a.spec !== JSON.stringify(spec)) return false;
  const key = apiKeyRowFor(projectId, spec);
  return (key?.id ?? null) === a.key_id;
}

// 案件の外部の API が、全部、今の形のまま承認されているか（要るものに API がなければ true）
// 承認の一式が、今の要るものの一式とぴったり同じときだけ true（要るものから消した API の承認が残っていれば false。PR #251 の ai-review の指摘）
export function apiNeedsApproved(p: Pick<ProjectRow, "id" | "needs">): boolean {
  const needs = apiNeedsOf(p);
  if (!needs.every((n) => !!n.spec && apiSpecApproved(p.id, n.spec))) return false;
  const approved = (db().prepare("SELECT name FROM tool_api_approvals WHERE project_id = ?").all(p.id) as { name: string }[]).map((r) => r.name).sort();
  const current = needs.map((n) => n.spec!.name).sort();
  return approved.length === current.length && approved.every((n, i) => n === current[i]);
}

// その案件のツールが、外部の API を使ってよいか（第3段）。人が「済み」にした、API の要るものが今の形のまま全部承認された案件だけ。使ってよい API の決まりの一覧（だめなら null）
export function apiAllowedSpecs(p: Pick<ProjectRow, "id" | "needs" | "needs_done">): ToolApiSpec[] | null {
  if (p.needs_done !== 1) return null;
  const needs = apiNeedsOf(p);
  if (!needs.length || !apiNeedsApproved(p)) return null;
  return needs.map((n) => n.spec!);
}

// 承認の画面に出すもの（読むだけ。鍵の番号がまだなければ、変数の名前は null）
// shownProblem: 依頼文に写すものに URL などが入っていて、承認できない理由（apiSpecShownProblem）
export type ApiNeedView = ApiNeed & { keyVar: string | null; approved: { rev: number; at: string } | null; shownProblem: string | null };
export function apiNeedsView(p: Pick<ProjectRow, "id" | "needs">): ApiNeedView[] {
  return apiNeedsOf(p).map((n) => {
    const key = n.spec ? apiKeyRowFor(p.id, n.spec) : null;
    const a = n.spec && apiSpecApproved(p.id, n.spec) ? apiApprovalOf(p.id, n.spec.name) : null;
    return { ...n, keyVar: key ? apiKeyVar(p.id, key.id) : null, approved: a ? { rev: a.rev, at: a.approved_at } : null, shownProblem: n.spec ? apiSpecShownProblem(n.spec) : null };
  });
}

// 画面に出した API の決まり一式と鍵の登録の印。承認のときに画面から送らせ、今のものと違えば止める（読んでいない内容を承認しない。PR #251 の ai-review の指摘）
export function apiNeedsDigest(p: Pick<ProjectRow, "id" | "needs">): string {
  const items = apiNeedsOf(p).map((n) => ({ spec: n.spec, error: n.error, key: n.spec ? apiKeyRowFor(p.id, n.spec)?.id ?? null : null }));
  return crypto.createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 32);
}

// 公開サイトに、鍵の変数が入っているかを聞く（値は聞かない。lp-site の /api/tool-api-keys）
// 聞けないとき（合言葉がない・公開サイトの URL がない・通信の失敗）は、理由を投げる（承認しない側に倒す）
export const API_KEY_CHECK_TIMEOUT_MS = 10_000;
export async function apiKeysPresent(names: string[], fetcher: typeof fetch = fetch): Promise<Record<string, boolean>> {
  if (!names.length) return {};
  const secret = process.env.LAB_API_CHECK_SECRET ?? "";
  if (secret.length < 32) throw new Error("鍵を確かめる合言葉（LAB_API_CHECK_SECRET。32文字以上）が、ダッシュボード（Railway）に入っていません");
  const base = getSettings().lpBaseUrl.replace(/\/+$/, "");
  if (!base) throw new Error("公開サイトの URL（設定の lpBaseUrl）が入っていません");
  // 合言葉を平文で送らないよう、https の公開サイトにだけ送る（PR #251 の ai-review の指摘）
  if (!/^https:\/\//i.test(base)) throw new Error("公開サイトの URL（設定の lpBaseUrl）が https ではないため、合言葉を送りません");
  let res: Response;
  try {
    res = await fetcher(`${base}/api/tool-api-keys`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify({ names }), signal: AbortSignal.timeout(API_KEY_CHECK_TIMEOUT_MS), cache: "no-store" });
  } catch (e) {
    throw new Error(`公開サイトに鍵を確かめられませんでした（${e instanceof Error ? e.message.slice(0, 100) : "通信の失敗"}）`);
  }
  if (res.status === 503) throw new Error("公開サイト（Vercel）に、鍵を確かめる合言葉（LAB_API_CHECK_SECRET）が入っていません");
  if (res.status === 401) throw new Error("鍵を確かめる合言葉が、ダッシュボードと公開サイトで違います");
  if (!res.ok) throw new Error(`公開サイトに鍵を確かめられませんでした（${res.status}）`);
  const d = (await res.json().catch(() => null)) as { present?: unknown } | null;
  const present = d?.present;
  if (!present || typeof present !== "object") throw new Error("公開サイトの答えの形が違います");
  const out: Record<string, boolean> = {};
  for (const n of names) out[n] = (present as Record<string, unknown>)[n] === true;
  return out;
}

// 次に承認したときの版。決まりか鍵の登録が変わったときだけ進める（Supabase に先に書くため、書く前に決める）
// 版の番号は tool_api_revs で数え、承認を消しても戻さない（消した API を同じ名前で足し直しても、前の版の番号を使わない。PR #251 の ai-review の指摘）
export function nextApiRev(projectId: number, spec: ToolApiSpec, keyId: number | null): number {
  const prev = apiApprovalOf(projectId, spec.name);
  if (prev && prev.spec === JSON.stringify(spec) && prev.key_id === keyId) return prev.rev;
  const last = (db().prepare("SELECT rev FROM tool_api_revs WHERE project_id = ? AND name = ?").get(projectId, spec.name) as { rev: number } | undefined)?.rev ?? 0;
  return Math.max(last, prev?.rev ?? 0) + 1;
}

// Supabase に承認を書き始めた印（却下のときに、Supabase の決まりを消さないといけないかを見る）
export const apiSyncStarted = (projectId: number): boolean => !!db().prepare("SELECT 1 FROM tool_api_synced WHERE project_id = ?").get(projectId);
export const markApiSyncStarted = (projectId: number): void => { db().prepare("INSERT OR IGNORE INTO tool_api_synced (project_id) VALUES (?)").run(projectId); };
// 却下で Supabase の決まりを消せたあとに、手元の承認と印を消す
export function clearApiApprovals(projectId: number): void {
  db().transaction(() => {
    db().prepare("DELETE FROM tool_api_approvals WHERE project_id = ?").run(projectId);
    db().prepare("DELETE FROM tool_api_synced WHERE project_id = ?").run(projectId);
  })();
}

// 承認したものを SQLite に書く（Supabase に書けたあとに呼ぶ）。案件の承認を、今の一式に置き換える（一式にない名前の承認は消す。PR #251 の ai-review の指摘）
export function saveApiApprovals(projectId: number, items: { spec: ToolApiSpec; keyId: number | null; rev: number }[]): void {
  db().transaction(() => {
    const names = items.map((i) => i.spec.name);
    db().prepare(`DELETE FROM tool_api_approvals WHERE project_id = ? AND name NOT IN (${names.map(() => "?").join(",") || "''"})`).run(projectId, ...names);
    for (const { spec, keyId, rev } of items) {
      db().prepare("INSERT INTO tool_api_approvals (project_id, name, spec, key_id, rev, approved_at) VALUES (?, ?, ?, ?, ?, datetime('now')) ON CONFLICT (project_id, name) DO UPDATE SET spec = excluded.spec, key_id = excluded.key_id, rev = excluded.rev, approved_at = excluded.approved_at")
        .run(projectId, spec.name, JSON.stringify(spec), keyId, rev);
      db().prepare("INSERT INTO tool_api_revs (project_id, name, rev) VALUES (?, ?, ?) ON CONFLICT (project_id, name) DO UPDATE SET rev = max(rev, excluded.rev)").run(projectId, spec.name, rev);
    }
  })();
}
