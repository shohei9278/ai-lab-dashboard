import assert from "node:assert/strict";
import { test } from "node:test";
import { codexArgs, LOCAL_MODEL, localPrompt } from "../scripts/ai-review-local";
import { REVIEW_MODEL, reviewInstructions } from "../scripts/ai-review-core";

test("手元のレビュー: CI と同じ頼み方で、Codex に読むだけの設定で、空のフォルダの中から頼む（12/27）", () => {
  // CI でこれまで使っていた GPT と同じモデル（CODEX_MODEL を渡していないとき）
  if (!process.env.CODEX_MODEL) assert.equal(LOCAL_MODEL, REVIEW_MODEL.gpt);
  // 書き換え・コマンドをさせず、リポジトリの外の空のフォルダで動かし、頼む文は標準入力で渡す
  const args = codexArgs("gpt-x", "/tmp/empty", "/tmp/empty/answer.txt");
  assert.deepEqual(args.slice(0, 2), ["exec", "--sandbox"]);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("-C") + 1], "/tmp/empty");
  assert.equal(args[args.indexOf("-m") + 1], "gpt-x");
  assert.equal(args[args.indexOf("-o") + 1], "/tmp/empty/answer.txt");
  assert.ok(args.includes("--ephemeral") && args.includes("--skip-git-repo-check"));
  assert.equal(args.at(-1), "-");
  // 頼む文は、CI と同じ指示のあとに材料を付け、JSON だけで答えさせる
  const instructions = reviewInstructions({ autoPr: false, withHistory: false, decided: false });
  const p = localPrompt(instructions, "差分:\ndiff --git a/x b/x");
  assert.ok(p.startsWith(instructions));
  assert.ok(p.includes("差分:\ndiff --git a/x b/x"));
  assert.match(p, /JSON だけを書く/);
});
