// 自動マージの決まり（scripts/auto-merge.ts から使う。GitHub や AI を呼ばない、確かめやすい部分だけ）
// 対象は、提案箱から頼んで、クラウドの Claude Code（ルーティン）が作った PR（claude/proposal-<番号>）だけ（運営者が決めた）
// マージしてよいかは、見回り（main のコード）が自分で呼んだ GPT と Gemini のレビューの答えだけで決める
// PR のコメントは誰でも（PR の中の workflow も、ボットとして）書けるので、「指摘なし」のような、マージに進む方向の判断には使わない（PR #153 の ai-review の指摘）
// コメントの印は、止める方向（人に回した・この版の直しは頼んだ）にだけ使う。偽物でも、止まるだけで、マージはされない
import { blocking, findingLine, REVIEWERS, type Deliberation, type Finding, type Review, type Reviewer } from "./ai-review-core";

export const AUTO_BRANCH = /^claude\/proposal-(\d+)$/;
export const MAX_FIX_ROUNDS = 3; // ルーティンに直させるのは、この回数まで。超えたら人に回す

// 自動ではマージしない所（自動マージの仕組み自体を、AIが書き換えられないように・壊れたときの被害が大きい所）
export const PROTECTED: RegExp[] = [
  /^\.github\//, // CI・本番の確認・自動マージ
  /^scripts\/(ai-review|auto-merge|auto-revert)/, // レビューと自動マージ・自動の戻し
  /^src\/proxy\.ts$/, // 来訪者の入口
  /^src\/lib\/(ai|budget|autopilot|codeReview|routine|aiFix|toolRoutine|autoAsk)\.ts$/, // 予算・緊急停止・合言葉・ルーティンの起動
  /^src\/lib\/viewer\.ts$/, // 来訪者に見せない仕組み
  /^src\/lib\/interventions\.ts$/, /^src\/data\/interventions\//, // 人の手の記録
  /^src\/app\/api\/(code-review|tool-jobs|login|settings)\//, // 合言葉の入口・ログイン・設定
  /^src\/app\/(login|settings)\//, // ログインと設定の画面（入口の画面の側も。PR #153 の ai-review の指摘）
  /^package(-lock)?\.json$/, /^lp-site\/package(-lock)?\.json$/, // 依存の追加
  /^docs\/routine-/, // ルーティンへの指示
  /^CLAUDE\.md$/, /^AGENTS\.md$/,
  // 公開サイトの守り（docs/design-idea-free.md の第1段。11/29 に運営者が決めた。新しい仕組みは、ほぼ必ずここに触れる）
  // ツールの枠と窓口（隔離・外への通信の制限・窓口の決まり）・ページの中継・公開サイトのサーバーの入口とその中身・プライバシーポリシー
  /^lp-site\/src\/lp\/(toolHtml|ToolFrame|toolAi|toolShared|toolApi|toolStore|toolRecord|content)\.tsx?$/,
  /^lp-site\/src\/app\/\[slug\]\/ToolSection\.tsx$/,
  /^lp-site\/src\/lp\/(libs\/|toolLibs\.ts$)/, // ツールに埋め込むライブラリの中身と一覧（中身はレビューの差分から外している。ai-review-omitted.ts）
  /^lp-site\/src\/app\/api\//,
  /^lp-site\/src\/lib\/(toolAiServer|toolSharedServer|toolRecordServer|toolApiServer|toolApiFetch|toolApiKeys|visitorCookie|ipMark|supabase)\.ts$/,
  /^lp-site\/src\/app\/privacy\//,
  /^lp-site\/(next\.config\.[a-z]+|vercel\.json)$/, // 公開サイトの応答のヘッダー（CSP など）
  /^supabase\//, // Supabase の SQL（表・関数・権限）
  /^src\/lib\/(needs|toolAi|toolAiSync|toolApiApproval|publish)\.ts$/, // 要るものの種類と人の許可・公開する中身
];
export const protectedFiles = (files: string[]) => files.filter((f) => PROTECTED.some((re) => re.test(f)));
// PR の変えたファイル（GitHub の files API の1件）。名前を変えたときは、前の名前も見る（危ない所から外へ名前を変えて、見張りをすり抜けないように）
export const changedPaths = (files: { filename: string; previous_filename?: string }[]) => files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));

export type PrComment = { body?: string; user?: { login?: string } | null; created_at?: string };
const REVIEW_BOT = "github-actions[bot]";
const bot = (c: PrComment) => c.user?.login === REVIEW_BOT && !!c.body;

// これまでにルーティンに直させた回数（自動マージが書くコメントの印を数える）。印には、直させたときの版（sha）を入れる
const FIX_MARK = "<!-- auto-merge fix ";
export const fixMarker = (sha: string) => `${FIX_MARK}${sha} -->`;
export const fixRounds = (comments: PrComment[]) => comments.filter((c) => bot(c) && c.body!.includes(FIX_MARK)).length;
// この版で、もう直しを頼んだか（定期の見回りで、同じ版の直しを何度も頼まない）と、頼んだあとの様子（運営者が決めた。PR #179 で、ルーティンが「指摘は当たらない」とコメントだけして終え、同じ版のまま待ち続けたため）
// - waiting: 頼んでから FIX_WAIT_HOURS より短く、ほかの人のコメントもない（ルーティンが作業中かもしれないので待つ）
// - answered: 頼んだあとに、見回り以外のコメントがある（ルーティンが直さずに理由を書いて終えた・人が書いた）。人に回す
// - stale: 頼んでから FIX_WAIT_HOURS 以上たっても、新しい版もコメントもない（ルーティンが動かなかった・途中で止まった）。人に回す
// どれも止める方向（人に回す）にだけ使う。コメントの言葉は読まず、マージに進む判断には使わない（偽物のコメントでも、早く人に回るだけ）
export const FIX_WAIT_HOURS = 3;
export type FixState = "none" | "waiting" | "answered" | "stale";
export function fixState(comments: PrComment[], sha: string, now = new Date()): FixState {
  const i = comments.findIndex((c) => bot(c) && c.body!.includes(fixMarker(sha)));
  if (i < 0) return "none";
  if (comments.slice(i + 1).some((c) => !!c.body?.trim() && c.user?.login !== REVIEW_BOT)) return "answered";
  const at = Date.parse(comments[i].created_at ?? "");
  // 頼んだ時刻が読めないときも、人に回す（待ち続けない）
  return !Number.isFinite(at) || now.getTime() - at >= FIX_WAIT_HOURS * 3_600_000 ? "stale" : "waiting";
}

// 人に回したことの印（同じ PR で何度も知らせない）
export const HUMAN_MARK = "<!-- auto-merge human -->";
export const handedToHuman = (comments: PrComment[]) => comments.some((c) => bot(c) && c.body!.includes(HUMAN_MARK));

// 見回りが書いたレビューの印。次の版のレビューに「前の版への指摘（直ったかを確かめる項目）」として渡す（PR #153 の ai-review の指摘）
// 偽物が混じっても、確かめる項目が増えるだけで、マージに進む方向には働かない（「直った」「判断済み」の言葉は根拠にしないよう AI に伝える）
// 本物は、最初のレビューと3回直したあとのレビューで、2社×4回の8組（AIと版）まで。それより多い・長いときは、全部を渡せないので人に回す（偽物で本物を押し出させない）
// 見回りは、同じ版でも毎回レビューを書く（先に偽物の印があっても、本物を書かずに済ませない。PR #153 の ai-review の指摘）。数えるときは、同じ AI と版の組を1つとして数える
const REVIEW_MARK = "<!-- auto-merge review ";
export const reviewMarker = (reviewer: string, sha: string) => `${REVIEW_MARK}${reviewer} ${sha} -->`;
const MARK_RE = /<!-- auto-merge review (\S+) (\S+) -->/g;
export const HISTORY_MAX_COMMENTS = 2 * (MAX_FIX_ROUNDS + 1);
export const HISTORY_MAX_CHARS = 30_000;
export function reviewHistory(comments: PrComment[]): { text: string; ok: boolean } {
  const past = comments.filter((c) => bot(c) && c.body!.includes(REVIEW_MARK)).map((c) => c.body!);
  // 形の読めない印は、1件ずつ別の組として数える（数えそこねて、上限をすり抜けないように）
  const keys = new Set(past.flatMap((b, i) => {
    const m = [...b.matchAll(MARK_RE)].map((x) => `${x[1]} ${x[2]}`);
    return m.length ? m : [`?${i}`];
  }));
  const text = past.length ? `前の版へのレビュー（直ったかを確かめる項目）:\n\n${past.join("\n\n---\n\n")}` : "";
  return { text, ok: keys.size <= HISTORY_MAX_COMMENTS && text.length <= HISTORY_MAX_CHARS };
}

// レビューを頼めなかった（通信の失敗・モデルの廃止など）ことの印。同じ版で3回頼めなかったら、人に回す（いつまでも待たない。PR #153 の ai-review の指摘）
// 偽物が混じっても、早く人に回るだけで、マージはされない
export const MAX_REVIEW_FAILS = 3;
const REVIEW_FAIL_MARK = "<!-- auto-merge review-failed ";
export const reviewFailMarker = (sha: string) => `${REVIEW_FAIL_MARK}${sha} -->`;
export const reviewFailures = (comments: PrComment[], sha: string) => comments.filter((c) => bot(c) && c.body!.includes(reviewFailMarker(sha))).length;

// ルーティンの起動の応答のうち、「届いていない」とはっきり分かるもの（4xx。ただし 408・429 は、届いたか分からない側）
// 5xx・408・429 は、受け付けたあとに失敗したこともありうるので、印を残して、人に確かめてもらう（PR #153 の ai-review の指摘）
export const fireRejected = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

// main の本番の確認（smoke.yml）の、いちばん新しい結果。新しい順の一覧を渡す
// いちばん新しい回だけで決める。成功なら true、失敗なら false、それ以外（動いている途中・取り消し・飛ばし・ない）は分からない（null）として待つ
// （本番に出し始めたときにも動いて「飛ばし」になるので、飛ばしは、新しい版を出している途中の合図のことがある。PR #153 の ai-review の指摘）
export type SmokeRun = { status: string; conclusion: string | null };
const SMOKE_FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
export function smokeResult(runs: SmokeRun[]): boolean | null {
  const r = runs[0];
  if (!r || r.status !== "completed") return null;
  if (r.conclusion === "success") return true;
  return SMOKE_FAILED.includes(r.conclusion ?? "") ? false : null;
}

// protectedFiles: 自動で触れない所に触れている PR。レビュー・直し・協議までは自動でし、マージだけは人が決める（運営者が決めた）
export type Decision = { action: "merge" | "fix" | "human" | "wait" | "review" | "deliberate"; reason: string; protectedFiles?: string[] };

// レビューの前に決められること。"review" なら、レビューしてから afterReview で決める
// レビューは、ほかの条件が全部そろってから1回だけ呼ぶ（AIの費用を、マージできない間に使わない）
export function beforeReview(x: {
  branch: string; sameRepo: boolean; baseMain: boolean; draft: boolean; checksDone: boolean; ciOk: boolean;
  files: string[]; filesComplete: boolean; commentsComplete: boolean; historyOk: boolean; fix: FixState;
  productionIdle: boolean | null; smokeOk: boolean | null;
}): Decision {
  if (!AUTO_BRANCH.test(x.branch) || !x.sameRepo) return { action: "wait", reason: "ルーティンが作った PR ではない" };
  // main 向けの PR だけ（レビューは main との差分で見るので、ほかのブランチへのマージはしない。PR #153 の ai-review の指摘）
  if (!x.baseMain) return { action: "wait", reason: "main 向けの PR ではない" };
  if (x.draft) return { action: "wait", reason: "下書きの PR" };
  if (x.fix === "answered") return { action: "human", reason: "この版の直しを頼んだが、新しい版はなく、コメントがある（ルーティンが直さずに理由を書いた・人が書いた）。指摘と、そのコメントを見てください" };
  if (x.fix === "stale") return { action: "human", reason: `この版の直しを頼んでから${FIX_WAIT_HOURS}時間たっても、新しい版もコメントもない（ルーティンが動かなかったか、途中で止まった）` };
  if (x.fix === "waiting") return { action: "wait", reason: "この版の直しは頼んだ" };
  if (!x.checksDone) return { action: "wait", reason: "CI が終わっていない" };
  // 変えたファイル・コメントを全部読めなかったときは、見落としがありうるので人に回す（PR #153 の ai-review の指摘）
  if (!x.filesComplete) return { action: "human", reason: "変えたファイルが多すぎて、全部を確かめられない" };
  if (!x.commentsComplete) return { action: "human", reason: "コメントが多すぎて、全部を読めない" };
  if (!x.historyOk) return { action: "human", reason: "前の版へのレビューが多すぎて、次のレビューに全部を渡せない" };
  // 自動で触れない所に触れていても、レビュー・直し・協議までは自動でする。マージに進めるときに人に回す（readyForHuman）
  const prot = protectedFiles(x.files);
  if (!x.ciOk) return { action: "human", reason: "CI が通っていない" };
  if (x.smokeOk === false) return { action: "wait", reason: "本番の確認がいま失敗しているので、自動マージを止めている" };
  if (x.smokeOk !== true) return { action: "wait", reason: "本番の確認の結果が分からない" };
  if (x.productionIdle !== true) return { action: "wait", reason: x.productionIdle === false ? "本番が作業中" : "本番が止まっているか分からない" };
  if (prot.length) return { action: "review", reason: "GPT と Gemini にレビューを頼む（自動で触れない所に触れているので、マージは人が決める）", protectedFiles: prot };
  return { action: "review", reason: "GPT と Gemini にレビューを頼む" };
}

// AIへの指示（プロンプト）を変えている PR か。GPT と Gemini のどちらかが変えていると答えたら、変えているとする（答えがないときも、変えているとする）
// プロンプトの変更は、出来が落ちても機械では気づけないので、マージは人が決める（運営者が決めた）
export const promptChanged = (reviews: Partial<Record<Reviewer, Review>>) => REVIEWERS.some((r) => reviews[r]?.promptChanged !== false);

// 自動で触れない所に触れている・AIへの指示を変えている PR が、レビュー（と協議）を通ってマージに進める状態になったとき。マージはせず、レビュー済みとして人に回す
// マージしてよいと決まった PR を、マージするか・人に回すか・待つか（自動で触れない所・プロンプト・人の承認が要る提案の印）
// humanProposal は、マージに進むと決まった直前に読んだ印（null: 読めなかった。マージに進まずに待つ。直し・協議・人に回すことは止めない。PR #257 の ai-review の指摘）
// 守りの所・プロンプトの変更で人に回すと決まっている PR は、印を読めなくても人に回す（待つのは、ほかに人に回す理由がないときだけ。PR #257 の ai-review の指摘）
export function mergeGate(d: Decision, prot: string[], prompt: boolean, humanProposal: boolean | null): Decision {
  if (prot.length > 0 || prompt || humanProposal === true) return readyForHuman(d, prot, prompt, humanProposal === true);
  if (humanProposal === null) return { action: "wait", reason: "マージしてよい状態だが、提案に人の承認が要るかを読めなかった（次の見回りでもう一度）" };
  return d;
}

// humanProposal: 人の承認が要る提案（仕組みを足す提案など。提案箱で印を付けたもの）から作られた PR か
export function readyForHuman(d: Decision, prot: string[], prompt = false, humanProposal = false): Decision {
  const why = [
    prot.length ? `自動ではマージしない所（${prot.slice(0, 5).join("・")}${prot.length > 5 ? " ほか" : ""}）に触れている` : "",
    prompt ? "AIへの指示（プロンプト）を変えている" : "",
    humanProposal ? "人の承認が要る提案（仕組みを足す提案など）から作られた" : "",
  ].filter(Boolean).join("・");
  return { action: "human", reason: `✅ レビュー済みで、マージしてよい状態（${d.reason}）。ただし、${why}` };
}

export function afterReview(reviews: Partial<Record<Reviewer, Review>>, fixes: number): Decision {
  const missing = REVIEWERS.filter((r) => !reviews[r]?.parsed);
  if (missing.length) return { action: "human", reason: `レビューの答えを読めなかった（${missing.join("・")}）` };
  if (REVIEWERS.some((r) => reviews[r]!.cut)) return { action: "human", reason: "差分か説明文が長く、レビューが途中までしか読めていない" };
  const n = REVIEWERS.reduce((a, r) => a + blocking(reviews[r]!).length, 0);
  if (n > 0) {
    if (fixes >= MAX_FIX_ROUNDS) {
      // 🔴 が1件でも残れば人に回す。🟡 だけなら、GPT と Gemini の協議で決める（運営者と決めた。直す価値のない指摘で止まり続けないように）
      const high = REVIEWERS.reduce((a, r) => a + reviews[r]!.findings.filter((f) => f.severity === "high").length, 0);
      if (high > 0) return { action: "human", reason: `${MAX_FIX_ROUNDS}回直しても、🔴 が${high}件残っている` };
      return { action: "deliberate", reason: `${MAX_FIX_ROUNDS}回直しても 🟡 が${n}件残っているので、GPT と Gemini に協議してもらう` };
    }
    return { action: "fix", reason: `直すべき指摘（🔴・🟡）が${n}件ある（${fixes + 1}回目の直し）` };
  }
  return { action: "merge", reason: "CI が通り、GPT と Gemini のどちらも直すべき指摘なし" };
}

// 協議のあと。2社とも答えを読めて、すべての指摘を「マージしてよい」としたときだけマージ。1件でも「直すべき」・読めない答えがあれば人に回す
export function afterDeliberation(count: number, results: Partial<Record<Reviewer, Deliberation>>): Decision {
  const missing = REVIEWERS.filter((r) => !results[r]?.parsed || results[r]!.verdicts.length !== count);
  if (missing.length) return { action: "human", reason: `協議の答えを読めなかった（${missing.join("・")}）` };
  const must = new Set(REVIEWERS.flatMap((r) => results[r]!.verdicts.filter((v) => v.decision !== "merge_ok").map((v) => v.id)));
  if (must.size) return { action: "human", reason: `協議で、残った 🟡 のうち${must.size}件が「直すべき」とされた` };
  return { action: "merge", reason: `${MAX_FIX_ROUNDS}回直して残った 🟡 ${count}件を、GPT と Gemini がどちらも「マージしてよい」と判断した（協議）` };
}

// ルーティンに渡す文。指摘は1件ずつ丸ごと入れ、全部が入りきらないときは null（途中で切って渡さない。人に回す）
export const FIX_TEXT_MAX = 20_000;
export function fixText(pr: { number: number; title: string; head: { ref: string; sha: string } }, findings: Finding[]): string | null {
  const text = [
    "レビューの指摘を直す",
    `PR #${pr.number}: ${pr.title}`,
    `ブランチ: ${pr.head.ref}`,
    `直す版: ${pr.head.sha}`,
    `直す指摘（この版への GPT と Gemini のレビューの 🔴・🟡。${findings.length}件）:`,
    ...findings.map(findingLine),
  ].join("\n");
  return text.length <= FIX_TEXT_MAX ? text : null;
}

// AUTO_MERGE_TOKEN の期限まで、あと何日か（GitHub が API の答えに付ける GitHub-Authentication-Token-Expiration。例 "2026-12-31 00:00:00 UTC"）
// 期限のないトークン・読めない形のときは null。切れる前に Discord で知らせるため（運営者が決めた）
export const TOKEN_WARN_DAYS = 14;
export function tokenDaysLeft(header: string | null, now = new Date()): number | null {
  if (!header) return null;
  const t = Date.parse(header.trim().replace(" UTC", "Z").replace(" ", "T"));
  return Number.isFinite(t) ? Math.floor((t - now.getTime()) / 86_400_000) : null;
}
