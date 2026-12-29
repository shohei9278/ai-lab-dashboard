import { handedToHuman, type PrComment } from "../../scripts/auto-merge-marks";
import { db } from "./db";
import { logEvent } from "./loop";
import { sourceLabel, type RequestRow } from "./plan";
import { fireRoutine, routineConfigured, type Fetch } from "./routine";

// 提案箱の「仕組みの改善」を、クラウドの Claude Code（ルーティン）に直させ、PR にしてもらう
// 人がするのは、提案箱で「AIに直させる」を押すことと、できた PR を見てマージすることだけ（運営者が決めた。ルーティンで動かすのも運営者が選んだ）
// - ルーティンの起動の URL とトークンは Railway の変数にだけ置く（CLAUDE_ROUTINE_FIRE_URL・CLAUDE_ROUTINE_TOKEN。設定の手順は docs/SETUP-AI-FIX.md）
// - ルーティンに渡すのは、提案の中身と、運営者のひとことだけ（個人の情報・下書き・AIの入出力は渡さない）
// - ルーティンはサブスクの使用量で動く。1つのルーティンは1時間に30回までしか起動できないので、同じ提案は1時間に1回まで
// - 直す手順と守ること（main に入れない・マージしない・CI を変えない など）は、ルーティンに保存する指示（docs/routine-proposal-fix.md）に書く

export const REPO_URL = "https://github.com/shohei9278/ai-lab-dashboard";
const RETRY_MS = 60 * 60 * 1000;

// トークンを、決まった送り先（Anthropic のルーティンの起動）以外に送らない（routine.ts）
export const aiFixConfigured = () => routineConfigured("CLAUDE_ROUTINE_FIRE_URL", "CLAUDE_ROUTINE_TOKEN");
// ルーティンが作るブランチの名前（PR を探すのにも使う）
export const aiFixBranch = (id: number) => `claude/proposal-${id}`;
export const aiFixPrsUrl = (id: number) => `${REPO_URL}/pulls?q=${encodeURIComponent(`is:pr head:${aiFixBranch(id)}`)}`;

// 同じ提案を、もう一度頼めるか（前に頼んでから1時間たったら。できた PR がレビュー待ちの間は頼めない）
export function aiFixRetryable(r: Pick<RequestRow, "ai_fix_at" | "ai_fix_pr_state">, now = Date.now()): boolean {
  if (!r.ai_fix_at) return true;
  if (r.ai_fix_pr_state === "open") return false;
  const t = Date.parse(`${r.ai_fix_at.replace(" ", "T")}Z`);
  return !Number.isFinite(t) || now - t >= RETRY_MS;
}

// ルーティンに渡す文（ルーティンの側では、外から来た信用しない文として受け取る）
export function aiFixText(r: RequestRow, note: string): string {
  return [
    `提案箱 #${r.id}`,
    `題: ${r.title}`,
    r.how ? `何をどう変えるか: ${r.how}` : "",
    r.why ? `理由: ${r.why}` : "",
    `出どころ: ${r.source === "human" ? "運営者" : sourceLabel(r)}${r.scene && r.source === "scene" ? `（${r.scene}）` : ""}${r.score !== null ? `・ほかのAIの評価 ${r.score.toFixed(1)}点` : ""}${r.project_id ? `・案件 #${r.project_id}` : ""}`,
    note ? `運営者のひとこと: ${note}` : "",
    `ブランチ: ${aiFixBranch(r.id)}`,
  ].filter(Boolean).join("\n");
}


// 運営者が「AIに直させる」を押したとき。ルーティンを起動し、作業の画面の URL を覚える
// by: 運営者が押したか、自動で頼んだか（autoAsk.ts。自動のときは守り・攻めごとに記録の種類を分ける。記録の書き方だけが変わる）
const gSend = globalThis as unknown as { __aiLabAiFixSending?: boolean };
export const aiFixSending = () => !!gSend.__aiLabAiFixSending;
export async function startAiFix(id: number, note: string, fetchImpl: Fetch = fetch, by: "human" | "auto-fix" | "auto-growth" | "auto-box" = "human"): Promise<{ sessionUrl: string | null }> {
  if (!aiFixConfigured()) throw new Error("Claude Code のルーティンがまだつながっていません（docs/SETUP-AI-FIX.md）");
  const r = db().prepare("SELECT * FROM plan_requests WHERE id = ?").get(id) as RequestRow | undefined;
  if (!r || r.status !== "open" || r.target !== "system") throw new Error("まだ答えていない「仕組みの改善」だけ頼めます");
  if (!aiFixRetryable(r)) throw new Error(r.ai_fix_pr_state === "open" ? "できた PR がレビュー待ちです。マージするか閉じてから頼めます" : "頼んだばかりです。1時間たってから、もう一度頼めます");
  // 依頼を送っている間（ルーティンの応答を待つ数秒）は、人の依頼も自動の依頼も、次を送らない（同時に2件動かさない。PR #154 の ai-review の指摘）
  // 本番は1つの処理で動いているので、処理の中の印で防げる。確かめてから印を付けるまでに await をはさまない
  if (gSend.__aiLabAiFixSending) throw new Error("ほかの依頼を送っている途中です。少し待ってから頼めます");
  gSend.__aiLabAiFixSending = true;
  try {
    const clean = note.trim().slice(0, 300);
    const url = await fireRoutine("CLAUDE_ROUTINE_FIRE_URL", "CLAUDE_ROUTINE_TOKEN", aiFixText(r, clean), fetchImpl);
    // 頼み直したときは、前の PR の番号と状態を消す（新しい PR が見つかるまで「PR はまだ見つかっていません」と出す。PR #126 の ai-review の指摘）
    db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now'), ai_fix_url = ?, ai_fix_note = ?, ai_fix_pr = NULL, ai_fix_pr_state = NULL, ai_fix_human = NULL WHERE id = ?").run(url, clean || null, id);
    if (by !== "human") logEvent(null, "system", `auto-ask-${by.slice("auto-".length)}`, `提案箱の「${r.title}」を、自動で Claude Code に直してもらうよう頼みました（${clean}）`);
    else logEvent(null, "human", "plan-request-ai-fix", `提案箱の「${r.title}」を、Claude Code に直してもらうよう頼んだ（PR ができたら、見てマージする）`);
    return { sessionUrl: url };
  } finally {
    gSend.__aiLabAiFixSending = false;
  }
}

// ルーティンが作った PR の状態を GitHub から読み、提案箱に出す。マージされていたら「やった」にする（1時間に1回）
// 人がするのはマージだけ（運営者が決めた）。閉じた（マージしなかった）ときは、見送りにはせず、運営者の返事を待つ
// リポジトリは公開なので、トークンなしで読める（GITHUB_TOKEN があれば使う。1時間に60回までの制限を避けるため）
// 読むのは、頼んでから30日以内で、まだ返事のない提案だけ
const gSync = globalThis as unknown as { __aiLabAiFixSync?: number; __aiLabAiFixSyncOk?: boolean };
// いちばん最近の読み直しが成功したか（失敗している間は、PR を数えそこねるので、自動の依頼をしない。autoAsk.ts。PR #154 の ai-review の指摘）
export const aiFixSyncOk = () => gSync.__aiLabAiFixSyncOk === true;
type Pull = { number: number; state: string; merged_at: string | null; html_url: string; created_at?: string };
export async function syncAiFixPrs(fetchImpl: Fetch = fetch, force = false): Promise<number> {
  if (!force && gSync.__aiLabAiFixSync && Date.now() - gSync.__aiLabAiFixSync < 3_600_000) return 0;
  gSync.__aiLabAiFixSync = Date.now();
  try {
    const n = await syncRows(fetchImpl);
    gSync.__aiLabAiFixSyncOk = true;
    return n;
  } catch (e) {
    gSync.__aiLabAiFixSyncOk = false;
    throw e;
  }
}

async function syncRows(fetchImpl: Fetch): Promise<number> {
  // PR が開いているものは、提案の返事（見送りなど）や頼んだ日に関係なく読み直す（自動の依頼が「PR が開いている間は次を頼まない」を正しく判断できるように。autoAsk.ts）
  // 読む順は、PR が開いているもの → PR がまだ見つかっていないもの → 閉じたもの（閉じた PR の行が20件を占めて、開いている PR が読まれないままにならないように。PR #154 の ai-review の指摘）
  const rows = db().prepare("SELECT * FROM plan_requests WHERE ai_fix_at IS NOT NULL AND ((status = 'open' AND ai_fix_at >= datetime('now', '-30 days')) OR ai_fix_pr_state = 'open') ORDER BY CASE WHEN ai_fix_pr_state = 'open' THEN 0 WHEN ai_fix_pr IS NULL THEN 1 ELSE 2 END, ai_fix_at DESC, id LIMIT 20").all() as RequestRow[];
  const repo = REPO_URL.replace("https://github.com/", "");
  const owner = repo.split("/")[0];
  const get = (url: string) => fetchImpl(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "ai-lab-dashboard", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  });
  let done = 0;
  for (const r of rows) {
    const res = await get(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=10&head=${encodeURIComponent(`${owner}:${aiFixBranch(r.id)}`)}`);
    if (!res.ok) throw new Error(`GitHub から PR の状態を読めませんでした（${res.status}）`);
    // 頼んだあとに作られた PR だけを見る（頼み直したとき、前の閉じた PR を拾い直さない。PR #126 の ai-review の指摘）
    // 頼んだ時刻は秒までなので、1分前からを許す
    const asked = Date.parse(`${r.ai_fix_at!.replace(" ", "T")}Z`) - 60_000;
    const pulls = ((await res.json()) as Pull[]).filter((x) => Number.isInteger(x.number) && (!x.created_at || !Number.isFinite(asked) || Date.parse(x.created_at) >= asked));
    if (!pulls.length) continue;
    // 頼み直して PR が2つ以上あるときは、マージされたものを、なければいちばん新しいものを見る
    const pr = pulls.find((x) => x.merged_at) ?? pulls.reduce((a, b) => (b.number > a.number ? b : a));
    const state = pr.merged_at ? "merged" : pr.state === "open" ? "open" : "closed";
    // 開いている PR は、自動マージが人に回したか（コメントの印）も読む。人に回った PR は、運営者が決めるまで動かないので、自動の依頼は次を頼める（autoAsk.ts。提案箱 #301）
    const human = state === "open" ? await humanAt(get, repo, pr.number) : null;
    db().prepare("UPDATE plan_requests SET ai_fix_pr = ?, ai_fix_pr_state = ?, ai_fix_human = ? WHERE id = ?").run(pr.number, state, human, r.id);
    if (state === "merged") {
      const n = db().prepare("UPDATE plan_requests SET status = 'done', note = ?, decided_at = datetime('now') WHERE id = ? AND status = 'open'").run(`Claude Code が直した PR #${pr.number} をマージした（自動で記録）`, r.id).changes;
      if (n) {
        done++;
        logEvent(null, "system", "plan-request", `提案箱の「${r.title}」: Claude Code が直した PR #${pr.number} がマージされたので、「やった」にしました`);
      }
    }
  }
  return done;
}

// 自動マージ（scripts/auto-merge.ts）が PR を人に回した日時（UTC の 'YYYY-MM-DD HH:MM:SS'）。回していなければ null
// 印の判断は自動マージと同じもの（auto-merge-marks.ts の handedToHuman）を使う。読めなかったときは、数えそこねないよう失敗にする（自動の依頼を止める）
const COMMENT_PAGES = 10;
async function humanAt(get: (url: string) => Promise<Response>, repo: string, n: number): Promise<string | null> {
  for (let page = 1; page <= COMMENT_PAGES; page++) {
    const res = await get(`https://api.github.com/repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GitHub から PR #${n} のコメントを読めませんでした（${res.status}）`);
    const items = (await res.json()) as PrComment[];
    if (!Array.isArray(items)) throw new Error(`GitHub から PR #${n} のコメントを読めませんでした（形が違う）`);
    const mark = items.find((c) => handedToHuman([c]));
    if (mark) {
      // PR が .github/ を変えていれば、PR の中の workflow がボットとして印を書けるので、印を信じない（進めているものに数える。PR #590 のレビューの指摘）
      if (await touchesWorkflows(get, repo, n)) return null;
      // 印を書いた時刻に、main の自動マージ（auto-merge.yml）が動いていたことを、Actions の実行の記録で確かめる。確かめられなければ印を信じない（PR #590 のレビューの指摘）
      const t = Date.parse(mark.created_at ?? "");
      if (!Number.isFinite(t) || !(await autoMergeRanAt(get, repo, t))) return null;
      return new Date(t).toISOString().slice(0, 19).replace("T", " ");
    }
    if (items.length < 100) return null;
  }
  // 読み切れないほどコメントが多いときは、人に回っていないものとして数える（止める側に倒す）
  return null;
}

// 時刻 t（ms）に、main の自動マージの実行が動いていたか
// Actions の実行の記録は、GitHub が付けるもので、PR の中の workflow からは書き換えられない。
// auto-merge.yml を main で動かせるのは、workflow_run・schedule（どちらも main の workflow だけが動く）と、main を指した workflow_dispatch だけ。
// PR がこのファイルを書き換えて動かしたものは、event が pull_request・head_branch が PR のブランチになるので数えない
// 読めなかったときは失敗にする（自動の依頼を止める側）
export const AUTO_MERGE_WORKFLOW = ".github/workflows/auto-merge.yml";
const RUN_HOURS = 6; // Actions の仕事が動ける最長（6時間）。これより前に始まった実行は見ない
type Run = { event?: string; head_branch?: string; path?: string; status?: string; run_started_at?: string; updated_at?: string };
async function autoMergeRanAt(get: (url: string) => Promise<Response>, repo: string, t: number): Promise<boolean> {
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";
  const range = `${iso(t - RUN_HOURS * 3_600_000)}..${iso(t)}`;
  for (let page = 1; page <= 10; page++) {
    const res = await get(`https://api.github.com/repos/${repo}/actions/workflows/auto-merge.yml/runs?branch=main&per_page=100&page=${page}&created=${encodeURIComponent(range)}`);
    if (!res.ok) throw new Error(`GitHub から自動マージの実行の記録を読めませんでした（${res.status}）`);
    const data = (await res.json()) as { workflow_runs?: Run[] };
    if (!data || !Array.isArray(data.workflow_runs)) throw new Error("GitHub から自動マージの実行の記録を読めませんでした（形が違う）");
    const runs = data.workflow_runs;
    if (runs.some((r) => {
      if (r.head_branch !== "main" || r.path !== AUTO_MERGE_WORKFLOW || !["workflow_run", "schedule", "workflow_dispatch"].includes(r.event ?? "")) return false;
      const start = Date.parse(r.run_started_at ?? "");
      const end = Date.parse(r.updated_at ?? "");
      // 印の時刻は秒まで。終わった実行は、始まりから終わり（updated_at）までの間に書かれたものだけを数える
      return Number.isFinite(start) && start - 1000 <= t && (r.status !== "completed" || (Number.isFinite(end) && t <= end + 1000));
    })) return true;
    if (runs.length < 100) return false;
  }
  return false;
}

// PR が .github/ の中を変えているか（名前を変えたときは前の名前も見る）。読み切れないほど多いときも、変えているものとして扱う（止める側に倒す）
// 提案箱のルーティンの PR（claude/proposal-<番号>）では、CI は PR のコードを、コメントの権限も秘密の値もなしで動かすので（ci.yml）、
// github-actions[bot] として印を書けるのは、main の自動マージか、PR が足した・書き換えた workflow だけ
const FILE_PAGES = 30;
async function touchesWorkflows(get: (url: string) => Promise<Response>, repo: string, n: number): Promise<boolean> {
  for (let page = 1; page <= FILE_PAGES; page++) {
    const res = await get(`https://api.github.com/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GitHub から PR #${n} の変えたファイルを読めませんでした（${res.status}）`);
    const items = (await res.json()) as { filename?: string; previous_filename?: string }[];
    if (!Array.isArray(items)) throw new Error(`GitHub から PR #${n} の変えたファイルを読めませんでした（形が違う）`);
    if (items.some((f) => [f.filename, f.previous_filename].some((x) => typeof x === "string" && x.startsWith(".github/")))) return true;
    if (items.length < 100) return false;
  }
  return true;
}

// 提案箱に出す PR の状態
export function aiFixPrLabel(r: Pick<RequestRow, "ai_fix_pr" | "ai_fix_pr_state">): string | null {
  if (!r.ai_fix_pr) return null;
  return `PR #${r.ai_fix_pr}（${r.ai_fix_pr_state === "merged" ? "マージ済み" : r.ai_fix_pr_state === "closed" ? "閉じた" : "レビュー待ち"}）`;
}
export const aiFixPrUrl = (n: number) => `${REPO_URL}/pull/${n}`;

// 頼まれたルーティンが「直さなくて良い」と判断したとき、提案を見送りにする（運営者が決めた。/api/code-review/skip から）
// 見送れるのは、ルーティンに頼んでから3日以内で、まだ PR ができていない、返事待ちの「仕組みの改善」だけ（合言葉で、ほかの提案を勝手に見送れないように）
export const SKIP_REASON_MAX = 400;
export function skipAiFix(id: unknown, reason: unknown): { ok: true } | { ok: false; error: string } {
  if (!Number.isInteger(id)) return { ok: false, error: "id は提案箱の番号（整数）にしてください" };
  if (typeof reason !== "string" || !reason.trim() || reason.length > SKIP_REASON_MAX) return { ok: false, error: `reason は${SKIP_REASON_MAX}文字までの理由にしてください` };
  const r = db().prepare("SELECT title FROM plan_requests WHERE id = ? AND target = 'system' AND status = 'open' AND ai_fix_at >= datetime('now', '-3 days') AND ai_fix_pr IS NULL").get(id) as { title: string } | undefined;
  if (!r) return { ok: false, error: "見送れるのは、ルーティンに頼んでから3日以内で、PR がまだない、返事待ちの提案だけです" };
  const clean = reason.trim();
  const n = db().prepare("UPDATE plan_requests SET status = 'declined', note = ?, decided_at = datetime('now') WHERE id = ? AND status = 'open' AND ai_fix_pr IS NULL").run(`Claude Code が見て、直さなくて良いと判断した: ${clean}`, id).changes;
  if (!n) return { ok: false, error: "提案の状態が変わったため、見送りませんでした" };
  logEvent(null, "system", "ai-fix-skip", `提案箱の「${r.title}」は、Claude Code が見て直さなくて良いと判断したので見送りました（${clean.slice(0, 120)}）`);
  return { ok: true };
}
