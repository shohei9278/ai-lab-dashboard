import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexArgs, codexEnv, DISABLED_FEATURES, LOCAL_MODEL, localPrompt, parseCli, prepareHome, REVIEW_CONFIG } from "../scripts/ai-review-local";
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
  // npm が足すこのリポジトリの node_modules/.bin は PATH から外す（元のフォルダの場所を渡さない）
  assert.equal(codexEnv("/tmp/home", ["/repo/x/node_modules/.bin", "/usr/bin", "/opt/node_modules/.bin", "/bin"].join(path.delimiter)).PATH, ["/usr/bin", "/bin"].join(path.delimiter));
  // 頼む文は、CI と同じ指示のあとに材料を付け、JSON だけで答えさせる
  const instructions = reviewInstructions({ autoPr: false, withHistory: false, decided: false });
  const p = localPrompt(instructions, "差分:\ndiff --git a/x b/x");
  assert.ok(p.startsWith(instructions));
  assert.ok(p.includes("差分:\ndiff --git a/x b/x"));
  assert.match(p, /JSON だけを書く/);
  // 指定は --body・--base だけ（= の形もよい）。知らない指定・余分な値・重なり・値の抜け・「-」で始まる値は止める（PR #565 の ai-review の指摘）
  assert.deepEqual(parseCli(["--body", "a.md", "--base", "main"]), { body: "a.md", base: "main" });
  assert.deepEqual(parseCli(["--body=a.md"]), { body: "a.md" });
  assert.deepEqual(parseCli([]), {});
  assert.throws(() => parseCli(["--body"]), /--body のあとに値がありません/);
  assert.throws(() => parseCli(["--body", "--base", "main"]), /--body のあとに値がありません/);
  assert.throws(() => parseCli(["--body="]), /--body のあとに値がありません/);
  assert.throws(() => parseCli(["--base", "-Sfoo"]), /--base のあとに値がありません/);
  assert.throws(() => parseCli(["--bdy", "a.md"]), /知らない指定です: --bdy/);
  assert.throws(() => parseCli(["a.md"]), /知らない指定です: a.md/);
  assert.throws(() => parseCli(["--body", "a.md", "b.md"]), /知らない指定です: b.md/);
  assert.throws(() => parseCli(["--body", "a.md", "--body=b.md"]), /--body が2回あります/);
});

test("手元のレビュー: 置き場の設定は、この仕組みが書いたものだけを書き直す（ふだんの Codex の設定やリンクの先を書き換えない）", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-home-"));
  try {
    // はじめては作り、2回目も書き直せる
    const home = path.join(root, "home");
    assert.equal(prepareHome(home), "");
    assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), REVIEW_CONFIG);
    assert.equal(prepareHome(home), "");
    // この仕組みが書いていない設定（ChatGPT のアプリの MCP など）があれば、書き換えずに止める
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "config.toml"), "[mcp_servers.node_repl]\n");
    assert.match(prepareHome(other), /この仕組みが書いていない設定/);
    assert.equal(fs.readFileSync(path.join(other, "config.toml"), "utf8"), "[mcp_servers.node_repl]\n");
    // 目印のコメントが残っていても、人が足した設定の行があれば書き換えない
    fs.writeFileSync(path.join(home, "config.toml"), `${REVIEW_CONFIG}model = "x"\n`);
    assert.match(prepareHome(home), /この仕組みが書いていない設定/);
    assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), `${REVIEW_CONFIG}model = "x"\n`);
    fs.writeFileSync(path.join(home, "config.toml"), REVIEW_CONFIG);
    // 先のないリンクも、リンクとして止める（置き換えて普通のファイルにしない）
    const dangling = path.join(root, "dangling");
    fs.mkdirSync(dangling);
    fs.symlinkSync(path.join(root, "nowhere.toml"), path.join(dangling, "config.toml"));
    assert.match(prepareHome(dangling), /リンクなので/);
    assert.ok(fs.lstatSync(path.join(dangling, "config.toml")).isSymbolicLink());
    // 設定がリンクなら、リンクの先を書き換えない
    const linked = path.join(root, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(other, "config.toml"), path.join(linked, "config.toml"));
    assert.match(prepareHome(linked), /リンクなので/);
    // 一時のファイルの名前にリンクが置かれていても、たどって書かない
    const target = path.join(root, "target.txt");
    fs.writeFileSync(target, "keep");
    fs.symlinkSync(target, path.join(home, `config.toml.${process.pid}.tmp`));
    assert.match(prepareHome(home), /すでにある/);
    assert.equal(fs.readFileSync(target, "utf8"), "keep");
    fs.unlinkSync(path.join(home, `config.toml.${process.pid}.tmp`));
    // 置き場そのものが先のないリンク・ファイルでも、落ちずに理由を返す
    fs.symlinkSync(path.join(root, "nowhere-dir"), path.join(root, "deadhome"));
    assert.match(prepareHome(path.join(root, "deadhome")), /リンクなので/);
    fs.writeFileSync(path.join(root, "filehome"), "");
    assert.match(prepareHome(path.join(root, "filehome")), /フォルダではない/);
    // 置き場そのものがリンクなら使わない
    fs.symlinkSync(home, path.join(root, "homelink"));
    assert.match(prepareHome(path.join(root, "homelink")), /リンクなので/);
    // ふだんの Codex の置き場（CODEX_HOME）と同じ場所なら使わない
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      assert.match(prepareHome(home), /ふだんの Codex の置き場/);
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
