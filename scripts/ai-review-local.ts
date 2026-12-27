// 手元で呼ぶ: プッシュの前に、CI の ai-review と同じ頼み方で、このMacの Codex CLI（運営者の ChatGPT のプランの枠）の GPT に差分を見せる
// CI の ai-review は Gemini（最後の確かめ）。手元を GPT にして、コードを書いた Claude と合わせて3社が見る（12/27 に運営者が決めた）
// 使い方: npx tsx scripts/ai-review-local.ts [--body <PRの説明文のファイル>] [--base <比べる元。既定 origin/main>]
//   - 見るのは、比べる元からコミット済みの HEAD まで（プッシュするもの）。コミットしていない変更があれば止める
//   - --body がなければ、このブランチの PR の説明文を使う（PR がなければ説明文なし）。PR があれば、その PR のこれまでのレビューと運営者のコメントも渡す
//   - 結果は画面に出すだけ。PR にはコメントしない
// Codex には差分を読ませるだけで、ファイルを読む・コマンドを動かす道具を持たせない（差分や説明文に誘導されて、.env.local などの秘密を読んで送らないように）
//   - レビュー専用の置き場（CODEX_HOME。既定 ~/.codex-review）で動かす。ふだんの ~/.codex は ChatGPT のアプリと共用で、
//     JavaScript を動かせる MCP（node_repl など）やプラグインが入っており、読むだけ（read-only）の設定でもファイルを読めた（12/27 に試した）
//   - その置き場の設定（config.toml）は毎回空に書き直し、MCP・プラグインを持たせない。さらに、コマンド・ブラウザ・画面操作などの道具を止め、
//     MCP を空にする指定も重ね、空のフォルダの中で、環境変数も HOME・PATH・CODEX_HOME だけにして動かす
//   - 置き場のログインは、運営者が一度だけする: CODEX_HOME=~/.codex-review codex login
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

// レビュー専用の Codex の置き場
// レビュー専用の Codex の置き場（場所は変えられないようにする。ふだんの ~/.codex を指して、共用の設定を書き換えないように）
export const REVIEW_HOME = path.join(os.homedir(), ".codex-review");
// 止める道具（コマンド・JavaScript の実行・ブラウザ・画面操作・アプリ・プラグイン・画像を見る・ほかのエージェント・フック）
export const DISABLED_FEATURES = ["shell_tool", "unified_exec", "code_mode_host", "apps", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "plugins", "remote_plugin", "multi_agent", "view_image", "hooks"];
// 置き場の設定（毎回この中身で書き直す。MCP・プラグインを持たせない）
export const REVIEW_CONFIG = "# ai-lab の手元のレビュー専用（scripts/ai-review-local.ts が毎回書き直す）。MCP・プラグインを持たせない\n";

// codex exec の引数。頼む文は標準入力で渡す（差分が長くても引数の長さの上限にかからない）
export function codexArgs(model: string, dir: string, out: string): string[] {
  return [
    "exec", "-c", "mcp_servers={}", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
    "--web-search", "disabled", "--no-subagents", "--no-read-memories",
    ...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
    "-C", dir, "-m", model, "-o", out,
  ];
}

// Codex に渡す環境変数（親の秘密の値や、元のフォルダの場所（PWD・INIT_CWD）を渡さない）
// （このリポジトリの型では NODE_ENV が必ずある形なので、型だけ合わせる。NODE_ENV は渡さない）
// PATH からは、npm が足すこのリポジトリの node_modules/.bin を外す（元のフォルダの場所を渡さない）
export function codexEnv(home = REVIEW_HOME, pathEnv = process.env.PATH ?? ""): NodeJS.ProcessEnv {
  const PATH = pathEnv.split(path.delimiter).filter((p) => p && !p.split(path.sep).includes("node_modules")).join(path.delimiter);
  return { HOME: os.homedir(), PATH, CODEX_HOME: home } as unknown as NodeJS.ProcessEnv;
}

// 指定（--body <ファイル>・--base <比べる元>。--body=ファイル の形もよい）を読む。知らない指定・余分な値・同じ指定の重なり・値の抜けは止める
// （書き間違いのまま、古い説明文や既定の比べる元で黙って見ないように。PR #565 の ai-review の指摘）
export function parseCli(argv: string[]): { body?: string; base?: string } {
  const out: { body?: string; base?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(body|base)(?:=(.*))?$/);
    if (!m) throw new Error(`知らない指定です: ${argv[i]}`);
    const name = m[1] as "body" | "base";
    const v = m[2] ?? argv[++i];
    // 値が「-」で始まるものは、抜けか、git にオプションとして読まれるので受け付けない
    if (!v || v.startsWith("-")) throw new Error(`--${name} のあとに値がありません（「-」で始まる値は使えません）`);
    if (out[name] !== undefined) throw new Error(`--${name} が2回あります`);
    out[name] = v;
  }
  return out;
}

const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// このブランチの PR（あれば）の説明文とコメント。gh が使えない・PR がないときは空
// コメントだけ読めなかったときも、説明文は使う（要件と「直さないと決めたこと」を落とさない）
function currentPr(): { body?: string; comments: PrComment[] } {
  let pr: { number: number; body?: string };
  try {
    pr = JSON.parse(execFileSync("gh", ["pr", "view", "--json", "number,body"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as { number: number; body?: string };
  } catch {
    return { comments: [] };
  }
  try {
    // --slurp で、ページごとの配列を1つの配列（ページの並び）にまとめて受け取る
    const raw = execFileSync("gh", ["api", "--paginate", "--slurp", `repos/{owner}/{repo}/issues/${pr.number}/comments?per_page=100`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    const pages = JSON.parse(raw) as unknown;
    return { body: pr.body, comments: Array.isArray(pages) ? (pages.flat() as PrComment[]) : [] };
  } catch {
    console.error(`PR #${pr.number} のコメントを読めなかったので、これまでのレビューなしで見ます`);
    return { body: pr.body, comments: [] };
  }
}

// 置き場の設定を書き直す。置き場やその設定がリンク（ほかの場所の書き換え）・ふだんの ~/.codex と同じ場所・この仕組みが書いていない設定なら、書かずに理由を返す
export function prepareHome(home: string): string {
  const mine = "ai-lab の手元のレビュー専用";
  // 作る前にリンクかを調べる（先のないリンクだと、作るときにエラーで落ちるため。PR #565 の ai-review の指摘）
  const homeSt = fs.lstatSync(home, { throwIfNoEntry: false });
  if (homeSt?.isSymbolicLink()) return `${home} がリンクなので、使いません`;
  if (homeSt && !homeSt.isDirectory()) return `${home} がフォルダではないので、使いません`;
  if (!homeSt) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(home);
  for (const other of [path.join(os.homedir(), ".codex"), process.env.CODEX_HOME].filter((x): x is string => !!x)) {
    if (fs.existsSync(other) && fs.realpathSync(other) === real) return `${home} がふだんの Codex の置き場（${other}）と同じなので、使いません`;
  }
  const file = path.join(home, "config.toml");
  // リンクの先がなくてもリンクとして見る（existsSync はリンクの先を見るので使わない）
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return `${file} がリンクなので、書き換えません`;
  if (st) {
    // この仕組みが書いたもの（目印のコメントだけで、設定の行がない）でなければ、人が足した設定を消さないよう止める
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(mine) || text.replace(/^\s*#.*$/gm, "").trim()) return `${file} に、この仕組みが書いていない設定があるので、書き換えません（中身を確かめて、要らなければ消してください）`;
  }
  // 一時のファイルに書いてから置き換える（書きかけの設定を読ませない）
  const tmp = path.join(home, `config.toml.${process.pid}.tmp`);
  // 同じ名前のもの（リンクなど）があれば、たどって書かずに止める（wx: 新しく作るときだけ書く）
  try {
    fs.writeFileSync(tmp, REVIEW_CONFIG, { mode: 0o600, flag: "wx" });
  } catch {
    return `${tmp} がすでにあるので、書き換えません（中身を確かめて、要らなければ消してください）`;
  }
  fs.renameSync(tmp, file);
  return "";
}

function main(): number {
  // どの起動も、絞った環境変数（PATH）から同じ codex を選ぶ（リポジトリの node_modules の codex を、親の環境変数のまま動かさない）
  if (spawnSync("codex", ["--version"], { stdio: "ignore", env: codexEnv(), cwd: os.tmpdir() }).status !== 0) {
    console.error("codex が見つかりません。`npm install -g @openai/codex` で入れてください");
    return 2;
  }
  const why = prepareHome(REVIEW_HOME);
  if (why) {
    console.error(why);
    return 2;
  }
  if (spawnSync("codex", ["login", "status"], { stdio: "ignore", env: codexEnv(), cwd: os.tmpdir() }).status !== 0) {
    console.error(`レビュー専用の置き場（${REVIEW_HOME}）にログインしていません。運営者に、ターミナルで次を打ってもらってください:\nCODEX_HOME=${REVIEW_HOME} codex login`);
    return 2;
  }
  // まだ git add していない新しいファイルや、サブモジュールの中の変更も、git の設定によらず数える
  if (git(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]).trim()) {
    console.error("コミットしていない変更があります。見るのはプッシュするもの（コミット済み）なので、先にコミットしてください");
    return 2;
  }
  let base: string, bodyFile: string | undefined;
  try {
    const cli = parseCli(process.argv.slice(2));
    base = cli.base ?? "origin/main";
    bodyFile = cli.body;
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : e}。使い方: npm run review:local -- [--body <ファイル>] [--base <比べる元>]`);
    return 2;
  }
  const range = `${base}...HEAD`;
  // サブモジュールの参照先の更新も、git の設定によらず差分に入れる
  const diff = git(["diff", "--ignore-submodules=none", range, "--", ".", ...OMITTED.map((f) => `:!${f}`)]);
  const omitted = omittedNote(git(["diff", "--ignore-submodules=none", "--numstat", range, "--", ...OMITTED]));
  if (!diff.trim()) {
    // 省いたファイル（ロックファイルなど）だけが変わったときも、差分なしとは言わない
    console.log(omitted ? `見せる差分がありません（${range}）。変わったのは、レビューで省くファイルだけです:\n${omitted}` : `差分がありません（${range}）`);
    return 0;
  }
  const pr = currentPr();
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
    const r = spawnSync("codex", codexArgs(LOCAL_MODEL, dir, out), { input: prompt, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd: dir, env: codexEnv() });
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
