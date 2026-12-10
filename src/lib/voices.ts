import { db } from "./db";
import { logEvent } from "./loop";
import { modelInfo } from "./models";

// 社員の声と、ふだんの作業の途中で出る提案
// - 声: つぶやき・感想・心配・ダメ出し。決めることはない（気になったものは提案箱へ昇格できる）
// - 提案: 提案箱（plan_requests）に入れる。同じ題は入れない・作業の途中で入る提案は1日5件まで

export type VoiceRow = { id: number; at: string; model_id: string | null; scene: string; project_id: number | null; text: string; request_id: number | null };
export type ProposalSource = "outside" | "similar" | "plan" | "meeting" | "scene" | "error" | "revival" | "human" | "voice" | "review" | "missing"; // missing: アイデアの実験枠の、足りない仕組み（missingWait.ts） // review: コードの見直しのルーティン（codeReview.ts）
export type NewProposal = {
  title: string; how?: string; why?: string; target: "human" | "system"; source: ProposalSource;
  proposer?: string | null; scene?: string; projectId?: number | null; refId?: number | null; score?: number | null; meetingId?: number | null; planId?: number | null;
  // 似た提案をまとめる判定（言葉の重なり）を使わず、同じ題だけを重複とみなす（設定の見直しは、項目ごとに自分で重複を見るため。settingsReview.ts）
  exact?: boolean;
};

const CAPPED: ProposalSource[] = ["scene", "error", "revival"];
const SCENE_CAP_PER_DAY = 5;
const norm = (s: string) => s.replace(/[\s「」『』"'、。・!！?？（）()]/g, "").toLowerCase();

// 返事がないまま30日たった提案は、自動で見送りにする（そのときのひとこと）
// これは「いらない」と決めたものではないので、同じ提案がまた出てきたら入れる（見送りと同じ題・同じ趣旨でも止めない）
export const STALE_NOTE = "30日返事がなかったので、自動で見送り";
const STALE_DAYS = 30;
const BLOCKING = "(status = 'open' OR (status = 'declined' AND COALESCE(note, '') != ?) OR (status = 'done' AND decided_at >= datetime('now', '-7 days')))";

// 同じ題が「返事待ち」「見送り（返事がないまま見送ったものを除く）」「7日以内にやった」にあれば入れない
function duplicate(title: string): boolean {
  const n = norm(title);
  const rows = db().prepare(`SELECT title FROM plan_requests WHERE ${BLOCKING}`).all(STALE_NOTE) as { title: string }[];
  return rows.some((r) => norm(r.title) === n);
}

// 同じ趣旨の提案か: 題と中身の2文字ずつの重なり（Jaccard）が SIMILAR 以上
// 題の言い方だけ変えた同じ提案が、提案箱に4件並んでいた（「表示順と中身の突き合わせ」など）。本番の提案では、同じ趣旨の組は 0.22〜0.45、違う提案は 0.10 以下だった
// AIは呼ばない（提案が入るたびに費用をかけないため）
export const SIMILAR = 0.2;
const bigrams = (s: string) => { const n = norm(s).replace(/[:：,.\-〜~]/g, ""); return new Set(Array.from({ length: Math.max(0, n.length - 1) }, (_, i) => n.slice(i, i + 2))); };
export function similarity(a: { title: string; how?: string | null }, b: { title: string; how?: string | null }): number {
  const x = bigrams(`${a.title}${a.how ?? ""}`), y = bigrams(`${b.title}${b.how ?? ""}`);
  if (x.size < 4 || y.size < 4) return 0;
  let both = 0;
  for (const g of x) if (y.has(g)) both++;
  return both / (x.size + y.size - both);
}
type Near = { id: number; title: string; how: string | null; status: string; target: string };
// AIの提案（運営者が入れたもの以外）のうち、同じ趣旨のもの。返事待ち・見送り（返事がないまま見送ったものを除く）・7日以内にやったものから探す
// 似た提案をまとめる判定から外す題（設定の見直しは、題も中身も同じ言い回しで、項目だけが違うため。項目ごとの重複は settingsReview.ts が見る）
export const EXACT_TITLE_PREFIX = "設定の見直し: ";
const NOT_EXACT = `title NOT LIKE '${EXACT_TITLE_PREFIX}%'`;

function similarOf(p: { title: string; how?: string; target: string }): Near | undefined {
  const rows = db().prepare(`SELECT id, title, how, status, target FROM plan_requests WHERE source != 'human' AND target = ? AND ${NOT_EXACT} AND ${BLOCKING}`).all(p.target, STALE_NOTE) as Near[];
  return rows.find((r) => similarity(r, p) >= SIMILAR);
}

// 同じ題・同じ趣旨の提案がすでにあるか。あれば true（同じ趣旨のものが返事待ちなら「何回出たか」を数える。何度も出る提案は、優先して見る価値がある）
// 新しく入れられないとき（コードの見直しの上限に達したときなど）も、回数だけは数えられるよう、addProposal から分けた（PR #141 の ai-review の指摘）
export function countRepeat(p: Pick<NewProposal, "title" | "how" | "target" | "source" | "exact">): boolean {
  const title = p.title.trim().slice(0, 80);
  if (duplicate(title)) return true;
  if (p.source === "human" || p.exact) return false;
  const near = similarOf({ title, how: p.how, target: p.target });
  if (!near) return false;
  if (near.status === "open") db().prepare("UPDATE plan_requests SET repeats = repeats + 1 WHERE id = ?").run(near.id);
  return true;
}

export function addProposal(p: NewProposal): number | null {
  const title = p.title.trim().slice(0, 80);
  if (!title || countRepeat({ ...p, title })) return null;
  if (CAPPED.includes(p.source)) {
    const today = (db().prepare(`SELECT COUNT(*) AS n FROM plan_requests WHERE source IN (${CAPPED.map(() => "?").join(",")}) AND created_at >= datetime('now', '-1 day')`).get(...CAPPED) as { n: number }).n;
    if (today >= SCENE_CAP_PER_DAY) return null;
  }
  const id = Number(db().prepare(
    `INSERT INTO plan_requests (plan_id, title, how, why, source, proposer, target, score, meeting_id, scene, project_id, ref_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(p.planId ?? null, title, (p.how ?? "").slice(0, 600), (p.why ?? "").slice(0, 400), p.source, p.proposer ?? null, p.target, p.score ?? null, p.meetingId ?? null, p.scene ?? null, p.projectId ?? null, p.refId ?? null).lastInsertRowid);
  if (p.source !== "human") logEvent(p.projectId ?? null, p.source === "error" ? "system" : "ai", "proposal", `提案箱に「${title}」が入りました${p.proposer ? `（${modelInfo(p.proposer).label}・${p.scene ?? ""}）` : ""}`);
  return id;
}

// 返事待ちの提案のうち、同じ趣旨のものを1件にまとめる（同じ趣旨の提案を入れなくする前に入ったもの。1時間に1回）
// 残すのは、Claude Code に頼んだもの → 社員の声から入れたもの → 点の高いもの → 古いもの。まとめた分は「何回出たか」に足し、まとめたほうは消す
// （頼んだもの・声から入れたものは消さないので、先に残すほうにしないと、両方が残り続ける。PR #126 の ai-review の指摘）
// まとめるのは、ある提案と直接似ているものだけ（A と B、B と C が似ていても、A と C が似ていなければ、まとめない。つないでいくと、別の提案まで消すため）
// 社員の声から入れたもの・Claude Code に頼んだもの・コードの見直しのルーティンが入れたもの（どのファイルをどう直すかが具体的で、まとめると消えるため）は消さない
// アイデアの実験枠の足りない仕組みの提案（missing）と、人の承認が要る印のある提案は、まとめの対象にしない（消すと待っている案件のつながりが切れ、残ったほうに印がないと PR が自動マージされうる。docs/design-idea-free.md の第3段）
const gMerge = globalThis as unknown as { __aiLabMergeCheck?: number };
export function mergeSimilarOpen(force = false): number {
  if (!force && gMerge.__aiLabMergeCheck && Date.now() - gMerge.__aiLabMergeCheck < 3_600_000) return 0;
  gMerge.__aiLabMergeCheck = Date.now();
  type Row = Near & { score: number | null; repeats: number; ai_fix_at: string | null; voiced: number; reviewed: number };
  const rows = db().prepare(`SELECT r.id, r.title, r.how, r.status, r.target, r.score, r.repeats, r.ai_fix_at, EXISTS (SELECT 1 FROM voices v WHERE v.request_id = r.id) AS voiced, r.source = 'review' AS reviewed FROM plan_requests r WHERE r.status = 'open' AND r.source NOT IN ('human', 'missing') AND r.human_merge = 0 AND r.${NOT_EXACT} ORDER BY r.id`).all() as Row[];
  const rank = (r: Row) => [r.ai_fix_at ? 0 : 1, r.voiced || r.reviewed ? 0 : 1, -(r.score ?? 0), r.id];
  const better = (a: Row, b: Row) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };
  const gone = new Set<number>();
  let merged = 0;
  for (const r of rows) {
    if (gone.has(r.id)) continue;
    const group = [r, ...rows.filter((o) => o.id !== r.id && !gone.has(o.id) && o.target === r.target && similarity(r, o) >= SIMILAR)];
    if (group.length < 2) continue;
    const keep = group.reduce((a, b) => (better(b, a) ? b : a));
    // 消すのは、残す提案と直接似ているものだけ（起点とだけ似ていて、残す提案とは似ていないものは、次の回に回す。PR #126 の ai-review の指摘）
    const drop = group.filter((g) => g !== keep && !g.ai_fix_at && !g.voiced && !g.reviewed && similarity(g, keep) >= SIMILAR);
    if (!drop.length) continue;
    const conn = db();
    conn.transaction(() => {
      for (const d of drop) { conn.prepare("DELETE FROM plan_requests WHERE id = ? AND status = 'open'").run(d.id); gone.add(d.id); }
      conn.prepare("UPDATE plan_requests SET repeats = repeats + ? WHERE id = ?").run(drop.reduce((n, d) => n + 1 + d.repeats, 0), keep.id);
    })();
    merged += drop.length;
    logEvent(null, "system", "proposal-merge", `提案箱の「${keep.title}」に、同じ趣旨の提案を${drop.length}件まとめました`);
  }
  return merged;
}

// 返事がないまま30日たったAIの提案を、見送りにする（1時間に1回。提案箱がたまり続けないように）
// 残すもの: 同じ趣旨の提案がほかに2回以上出たもの（何度も出るものは、まだ見る価値がある）・Claude Code に頼んだもの・運営者が入れたもの
const gStale = globalThis as unknown as { __aiLabStaleCheck?: number };
export function expireStaleProposals(force = false): number {
  if (!force && gStale.__aiLabStaleCheck && Date.now() - gStale.__aiLabStaleCheck < 3_600_000) return 0;
  gStale.__aiLabStaleCheck = Date.now();
  const n = db().prepare(`UPDATE plan_requests SET status = 'declined', note = ?, decided_at = datetime('now')
    WHERE status = 'open' AND source != 'human' AND repeats < 2 AND ai_fix_at IS NULL AND created_at < datetime('now', ?)`).run(STALE_NOTE, `-${STALE_DAYS} days`).changes;
  if (n) logEvent(null, "system", "proposal-stale", `提案箱で${STALE_DAYS}日返事がなかった提案を${n}件、見送りにしました（同じ提案がまた出てきたら入れます）`);
  return n;
}

// 声を残す（同じ内容が7日以内にあれば残さない）
export function addVoice(v: { modelId?: string | null; scene: string; projectId?: number | null; text: string }): number | null {
  const text = v.text.trim().slice(0, 300);
  if (text.length < 4) return null;
  const recent = db().prepare("SELECT text FROM voices WHERE at >= datetime('now', '-7 days')").all() as { text: string }[];
  if (recent.some((r) => norm(r.text) === norm(text))) return null;
  return Number(db().prepare("INSERT INTO voices (model_id, scene, project_id, text) VALUES (?, ?, ?, ?)").run(v.modelId ?? null, v.scene, v.projectId ?? null, text).lastInsertRowid);
}

export function listVoices(opts: { projectId?: number; limit?: number } = {}): VoiceRow[] {
  return db().prepare(`SELECT * FROM voices ${opts.projectId ? "WHERE project_id = ?" : ""} ORDER BY id DESC LIMIT ?`)
    .all(...(opts.projectId ? [opts.projectId] : []), opts.limit ?? 100) as VoiceRow[];
}

// 気になった声を、提案箱（仕組みの改善）に入れる
export function promoteVoice(id: number): number {
  const v = db().prepare("SELECT * FROM voices WHERE id = ?").get(id) as VoiceRow | undefined;
  if (!v) throw new Error("声が見つかりません");
  if (v.request_id) return v.request_id;
  const rid = addProposal({
    title: v.text.length > 40 ? `${v.text.slice(0, 40)}…` : v.text, how: v.text, why: `社員の声（${v.scene}）から、運営者が提案箱に入れた`,
    target: "system", source: "voice", proposer: v.model_id, scene: v.scene, projectId: v.project_id,
  });
  if (!rid) throw new Error("同じ題の提案が、すでに提案箱にあります");
  db().prepare("UPDATE voices SET request_id = ? WHERE id = ?").run(rid, id);
  return rid;
}

// ---- AIの作業の出力に足す「ひとこと」と「提案」 ----

// 各作業の system の最後に足す説明（出力のJSONに voice と proposal を足してもらう）
export const EXTRAS_RULE = `
あわせて、この会社の社員として、任意で次の2つも出力に足してよい（なければ省く）:
- "voice": 社員としてのひとこと（つぶやき程度、60文字以内）。感想・気づき・心配・ダメ出し・試したいことなど何でもよい（例: 「この題材、刺さる人には刺さりそう」「直す所が多くて、最初の指示が足りない気がする」）。数字や出来事は材料にあるものだけを使い、体験談は作らない
- "proposal": {"title":"短い題","how":"何をどう変えるか","why":"根拠","target":"human（運営者にやってほしいこと）または system（仕組みの改善）"}。この作業を通じて、全体に効きそうな改善に気づいたときだけ`;

type Extras = { voice?: unknown; proposal?: unknown };

// 出力から voice と proposal を取り出して残す（形が崩れていれば無視する）
export function takeExtras(out: unknown, ctx: { modelId?: string | null; scene: string; projectId?: number | null }) {
  if (!out || typeof out !== "object") return;
  const o = out as Extras;
  if (typeof o.voice === "string" && o.voice.trim()) addVoice({ ...ctx, text: o.voice });
  const p = o.proposal as { title?: unknown; how?: unknown; why?: unknown; target?: unknown } | null | undefined;
  if (p && typeof p === "object" && typeof p.title === "string" && p.title.trim()) {
    addProposal({
      title: p.title, how: typeof p.how === "string" ? p.how : "", why: typeof p.why === "string" ? p.why : "",
      target: p.target === "human" ? "human" : "system", source: "scene", proposer: ctx.modelId, scene: ctx.scene, projectId: ctx.projectId,
    });
  }
}

// 同じ種類のエラーが24時間に3回以上起きたら、仕組みの改善として提案箱に入れる（AIは呼ばない。1時間に1回だけ見る）
// 予定していた仕事が止まる種類の失敗は、一時的なものでなければ1回で入れる（12/3 に運営者が決めた。12/2 の #79 の「ページを直す」は、
// 絵文字の片割れで Claude の API に断られた失敗（400）が1回だけで、3回の決まりでは入らず、翌朝の朝会が見つけて提案箱に入れた）
const gErr = globalThis as unknown as { __aiLabErrCheck?: number };

// 1回で入れる失敗の種類: 朝会の予定・ページづくり・公開・アイデア出し
export const ONE_SHOT_ERROR_KINDS = ["plan-task-error", "lp-error", "publish-error", "idea-error"] as const;
// 一時的な失敗（時間切れ・混雑・相手のサーバーの不調・つながらない・実行中にサーバーが止まった）。やり直しで直ることが多いので、1回では入れない（3回の決まりで入る）
// 429・5xx は、状態の番号が書かれる位置（文の始め・「: 529」「（503」の直後・status 503・HTTP 503）にある最初の3桁を、本当の状態の番号として見る
// （「column 503」や、400 の文の中の「offset: 503」のような数と取り違えないように。最初の番号が 400 なら、あとに 503 があっても一時的と見ない。PR #290 の ai-review の指摘）
// 番号のすぐあとが区切りのときだけ見る（「500件」のような数は見ない）
const STATUS_AT = /(?:^|[:：(（]\s*|\bstatus\s*(?:code\s*)?[:=]?\s*|\bHTTP(?:\/[\d.]+)?\s+)([1-5]\d\d)(?=[\s,.:;)）]|$)/i;
const TRANSIENT_WORDS = /時間切れ|タイムアウト|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|overloaded|rate.?limit|サーバーが止まった|混み合/i;
export function transientError(message: string): boolean {
  const status = message.match(STATUS_AT)?.[1];
  return status === "429" || !!status?.startsWith("5") || TRANSIENT_WORDS.test(message);
}

// その種類のエラーの提案（3回の決まり「…のエラーが続いている」・1回の決まり「…の失敗を調べる」のどちらも）
// open: 返事待ちのものだけ / coveredId: その番号の失敗まで入れたもの（提案の ref_id は、入れたときの最後の失敗の記録の番号。時刻ではなく番号で見るので、同じ秒の別の失敗を取りこぼさない。PR #290 の ai-review の指摘）
function errorProposalFor(kind: string, o: { open?: boolean; coveredId?: number }): boolean {
  return !!db().prepare(
    `SELECT 1 FROM plan_requests WHERE source = 'error' AND title LIKE ? ${o.open ? "AND status = 'open'" : ""} ${o.coveredId !== undefined ? "AND ref_id >= ?" : ""} LIMIT 1`,
  ).get(...[`「${kind}」%`, ...(o.coveredId !== undefined ? [o.coveredId] : [])]);
}
export function proposeFromErrors() {
  if (gErr.__aiLabErrCheck && Date.now() - gErr.__aiLabErrCheck < 3_600_000) return;
  gErr.__aiLabErrCheck = Date.now();
  const rows = db().prepare(
    `SELECT kind, COUNT(*) AS n, MAX(id) AS last FROM events WHERE kind LIKE '%error%' AND at >= datetime('now', '-1 day') GROUP BY kind HAVING COUNT(*) >= 3`,
  ).all() as { kind: string; n: number; last: number }[];
  for (const r of rows) {
    // 1回の決まりで入れた同じ種類の提案が返事待ちなら、別の題で重ねない（PR #290 の ai-review の指摘）
    if (errorProposalFor(r.kind, { open: true })) continue;
    const msg = (db().prepare("SELECT message, project_id FROM events WHERE id = ?").get(r.last) as { message: string; project_id: number | null });
    addProposal({
      title: `「${r.kind}」のエラーが続いている`, how: `最新のエラー: ${msg.message.slice(0, 300)}`, why: `直近24時間で${r.n}回起きている`,
      target: "system", source: "error", scene: "エラーの見張り", projectId: msg.project_id, refId: r.last,
    });
  }
  // 予定していた仕事が止まる種類の失敗は、1回で入れる。次のものは除く（朝会が入れた同じ趣旨の提案とは、似た提案の見分けでまとまる）
  // - 一時的な失敗・今回3回の決まりにかかった種類
  // - 同じ種類のエラーの提案が返事待ち（どちらの決まりで入れたものでも）
  // - その失敗まで入れた、同じ種類のエラーの提案がある（記録の番号で見る。3回の決まりで入れたあと、古い記録が外れて3回を下回っても拾い直さない。PR #290 の ai-review の指摘）
  const singles = db().prepare(
    `SELECT id, kind, message, project_id, at FROM events WHERE kind IN (${ONE_SHOT_ERROR_KINDS.map(() => "?").join(",")}) AND at >= datetime('now', '-1 day') ORDER BY id`,
  ).all(...ONE_SHOT_ERROR_KINDS) as { id: number; kind: string; message: string; project_id: number | null; at: string }[];
  for (const e of singles) {
    if (rows.some((r) => r.kind === e.kind) || transientError(e.message)) continue;
    if (errorProposalFor(e.kind, { open: true }) || errorProposalFor(e.kind, { coveredId: e.id })) continue;
    addProposal({
      title: `「${e.kind}」の失敗を調べる`,
      how: `${e.at}（UTC）${e.project_id ? `・#${e.project_id}` : ""}の失敗: ${e.message.slice(0, 300)}。原因を確かめ、仕組みの問題なら直してほしい`,
      why: "予定していた仕事が止まる種類の失敗で、時間切れ・混雑などの一時的なものではないため、1回で入れている",
      target: "system", source: "error", scene: "エラーの見張り", projectId: e.project_id, refId: e.id,
    });
  }
}
