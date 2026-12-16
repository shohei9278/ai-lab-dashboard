import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { INAPP_IMAGE_RULE, devRequestText } from "../src/lib/loop";

// アプリの中のブラウザでの画像の見せ方と、結果の画像の順位（12/16 に運営者が決めた。#86）

test("ツールを作る決まり: アプリの中のブラウザでは、画像を画面に収めて重ね、長押しで保存と添える。スコアを使うなら画像にも順位を載せる", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, needs, needs_done) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 'spread', ?, 1)").run(JSON.stringify([{ kind: "store", what: "w", why: "y" }])).lastInsertRowid);
  const text = devRequestText(id, "d", null);
  assert.ok(text.includes(INAPP_IMAGE_RULE));
  assert.match(INAPP_IMAGE_RULE, /アプリの中のブラウザでは効かず/);
  assert.match(INAPP_IMAGE_RULE, /長押しで保存できます/);
  assert.match(text, /結果の画像を作るときは、画像にも何人中何位/);
  // 画像のファイルを共有できるかで分ける・順位は自己ベストのものと分かるようにする（PR #455 の ai-review の指摘）
  assert.match(INAPP_IMAGE_RULE, /navigator\.canShare\(\{ files: \[その画像\] \}\)/);
  assert.match(text, /自己ベスト○○で何人中何位/);
  // 共有の保存を使わない案件にも、画像の見せ方の決まりは渡す
  const plain = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 'spread')").run().lastInsertRowid);
  const t2 = devRequestText(plain, "d", null);
  assert.ok(t2.includes(INAPP_IMAGE_RULE));
  assert.doesNotMatch(t2, /画像にも何人中何位/);
});
