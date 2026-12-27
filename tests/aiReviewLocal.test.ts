import assert from "node:assert/strict";
import { test } from "node:test";
import { arg, codexArgs, codexEnv, DISABLED_FEATURES, LOCAL_MODEL, localPrompt, REVIEW_CONFIG } from "../scripts/ai-review-local";
import { REVIEW_MODEL, reviewInstructions } from "../scripts/ai-review-core";

test("手元のレビュー: CI と同じ頼み方で、道具を持たせない Codex に、専用の置き場と空のフォルダから頼む（12/27）", () => {
  // CI でこれまで使っていた GPT と同じモデル（CODEX_MODEL を渡していないとき）
  if (!process.env.CODEX_MODEL) assert.equal(LOCAL_MODEL, REVIEW_MODEL.gpt);
  const args = codexArgs("gpt-x", "/tmp/empty", "/tmp/empty/answer.txt");
  assert.equal(args[0], "exec");
  // 読むだけ・MCP を空に・ウェブ検索なし・ほかのエージェントなし・記録を残さない
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("-c") + 1], "mcp_servers={}");
  assert.equal(args[args.indexOf("--web-search") + 1], "disabled");
  assert.ok(["--ephemeral", "--skip-git-repo-check", "--no-subagents", "--no-read-memories"].every((a) => args.includes(a)));
  // コマンド・JavaScript の実行（node_repl は code_mode_host を通る）・ブラウザ・画面操作・プラグインの道具を止める（12/27 に、止めないとファイルを読めた）
  for (const f of ["shell_tool", "unified_exec", "code_mode_host", "computer_use", "browser_use", "plugins"]) assert.ok(DISABLED_FEATURES.includes(f), f);
  const disabled = args.flatMap((a, i) => (a === "--disable" ? [args[i + 1]] : []));
  assert.deepEqual(disabled, DISABLED_FEATURES);
  assert.equal(args[args.indexOf("-C") + 1], "/tmp/empty");
  assert.equal(args[args.indexOf("-m") + 1], "gpt-x");
  assert.equal(args[args.indexOf("-o") + 1], "/tmp/empty/answer.txt");
  // 頼む文は標準入力で渡す（引数には入れない）
  assert.ok(!args.some((a) => a.includes("差分")));
  // 置き場の設定には、MCP・プラグインを書かない
  assert.doesNotMatch(REVIEW_CONFIG.replace(/^#.*$/gm, ""), /\S/);
  // 環境変数は HOME・PATH・CODEX_HOME だけ（親の秘密の値や元のフォルダの場所を渡さない）
  assert.deepEqual(Object.keys(codexEnv("/tmp/home")).sort(), ["CODEX_HOME", "HOME", "PATH"]);
  assert.equal(codexEnv("/tmp/home").CODEX_HOME, "/tmp/home");
  // 頼む文は、CI と同じ指示のあとに材料を付け、JSON だけで答えさせる
  const instructions = reviewInstructions({ autoPr: false, withHistory: false, decided: false });
  const p = localPrompt(instructions, "差分:\ndiff --git a/x b/x");
  assert.ok(p.startsWith(instructions));
  assert.ok(p.includes("差分:\ndiff --git a/x b/x"));
  assert.match(p, /JSON だけを書く/);
  // 指定の値が抜けていたら止める（古い説明文や既定の比べる元のまま見ない）
  assert.equal(arg(["x", "--body", "a.md"], "--body"), "a.md");
  assert.equal(arg(["x"], "--body"), undefined);
  assert.throws(() => arg(["x", "--body"], "--body"), /--body のあとに値がありません/);
  assert.throws(() => arg(["x", "--body", "--base", "main"], "--body"), /--body のあとに値がありません/);
});
