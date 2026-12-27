// 手元で呼ぶ: プッシュの前に、CI の ai-review と同じ頼み方で、このMacの Codex CLI（運営者の ChatGPT のプランの枠）の GPT に差分を見せる
// CI の ai-review は Gemini（最後の確かめ）。手元を GPT にして、コードを書いた Claude と合わせて3社が見る（12/27 に運営者が決めた）
// 使い方: npx tsx scripts/ai-review-local.ts [--body <PRの説明文のファイル>] [--base <比べる元。既定 origin/main>]
//   - 見るのは、比べる元からコミット済みの HEAD まで（プッシュするもの）。コミットしていない変更があれば止める
//   - --body がなければ、このブランチの PR の説明文を使う（PR がなければ説明文なし）。PR があれば、その PR のこれまでのレビューと運営者のコメントも渡す
//   - 結果は画面に出すだけ。PR にはコメントしない
// Codex は、空の作業用フォルダの中で、読むだけ（書き換え・コマンドなし）の設定で動かす（リポジトリの .env.local などの秘密を読ませない）
// クラウドのルーティンやサーバーでは使わない（個人のプランのログインを置かない）
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewHistory, type PrComment } from "./ai-review-history";
import { OMITTED, omittedNote } from "./ai-review-omitted";
import { decidedSection, parseReview, REVIEW_MODEL, reviewComment, reviewInput, reviewInstructions } from "./ai-review-core";

// CI でこれまで使っていたのと同じ GPT（プランの枠で使える）。CODEX_MODEL で替えられる
export const LOCAL_MODEL = process.env.CODEX_MODEL || REVIEW_MODEL.gpt;

// Codex に渡す1つの文（指示 → 材料 → 答え方）。材料は指示ではないことは、指示の中で伝えている
export function localPrompt(instructions: string, input: string): string {
  return `${instructions}\n\n${input}\n\n答えは、上の形式の JSON だけを書く（前後に説明やコードの囲みを付けない）。`;
}

// codex exec の引数。頼む文は標準入力（-）で渡す（差分が長くても引数の長さの上限にかからない）
export function codexArgs(model: string, dir: string, out: string): string[] {
  return ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", dir, "-m", model, "-o", out, "-"];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// このブランチの PR（あれば）の説明文とコメント。gh が使えない・PR がないときは空
function currentPr(): { body?: string; comments: PrComment[] } {
  try {
    const pr = JSON.parse(execFileSync("gh", ["pr", "view", "--json", "number,body"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as { number: number; body?: string };
    // --slurp で、ページごとの配列を1つの配列（ページの並び）にまとめて受け取る
    const raw = execFileSync("gh", ["api", "--paginate", "--slurp", `repos/{owner}/{repo}/issues/${pr.number}/comments?per_page=100`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    const pages = JSON.parse(raw) as unknown;
    const comments = Array.isArray(pages) ? (pages.flat() as PrComment[]) : [];
    return { body: pr.body, comments };
  } catch {
    return { comments: [] };
  }
}

function main(): number {
  if (spawnSync("codex", ["--version"], { stdio: "ignore" }).status !== 0) {
    console.error("codex が見つかりません。`npm install -g @openai/codex` で入れて、`codex login` でログインしてください");
    return 2;
  }
  if (git(["status", "--porcelain"]).trim()) {
    console.error("コミットしていない変更があります。見るのはプッシュするもの（コミット済み）なので、先にコミットしてください");
    return 2;
  }
  const base = arg("--base") ?? "origin/main";
  const range = `${base}...HEAD`;
  const diff = git(["diff", range, "--", ".", ...OMITTED.map((f) => `:!${f}`)]);
  if (!diff.trim()) {
    console.log(`差分がありません（${range}）`);
    return 0;
  }
  const omitted = omittedNote(git(["diff", "--numstat", range, "--", ...OMITTED]));
  const pr = currentPr();
  const bodyFile = arg("--body");
  // 手元の説明文のファイルを先に使う（プッシュの前に直した説明文が、PR の今の説明文より新しい）
  const prBody = bodyFile ? fs.readFileSync(bodyFile, "utf8") : pr.body;
  const history = reviewHistory(pr.comments);
  const decided = decidedSection(prBody);
  const { input, cut, droppedTests } = reviewInput({ prBody, history, omitted, diff, decided });
  const prompt = localPrompt(reviewInstructions({ autoPr: false, withHistory: !!history, decided: !!decided }), input);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-local-"));
  try {
    const out = path.join(dir, "answer.txt");
    console.error(`Codex（${LOCAL_MODEL}）に頼んでいます: ${range}・差分 ${diff.length}文字${prBody ? "・説明文あり" : "・説明文なし"}${history ? "・これまでのレビューあり" : ""}`);
    const r = spawnSync("codex", codexArgs(LOCAL_MODEL, dir, out), { input: prompt, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0 || !fs.existsSync(out)) {
      console.error(`Codex が答えを返しませんでした（終了コード ${r.status}）\n${(r.stderr || r.stdout || "").slice(-2000)}`);
      return 2;
    }
    const review = parseReview("gpt", fs.readFileSync(out, "utf8"), cut);
    console.log(reviewComment(review, `手元のレビュー（Codex・${LOCAL_MODEL}）です。PR にはコメントしていません。`, !!history || !!decided, true, droppedTests.length));
    console.error(`指摘 ${review.findings.length}件`);
    return 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) process.exitCode = main();
