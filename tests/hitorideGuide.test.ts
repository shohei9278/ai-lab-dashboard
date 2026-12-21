import assert from "node:assert/strict";
import { test } from "node:test";
import { guidePath, guideTitle, hasGuide, shortTitle } from "../lp-site/src/lp/guide";

// 遊ぶ画面だけの短いツールに、遊び方・解説のページを出す（12/20。広告の審査の前に、読める文章を足す）
test("遊び方・解説のページ: 短いツールで、遊び方・特徴・よくある質問のどれかがあるときだけ出す", () => {
  const tool = { html: "<p>x</p>", shareText: "s" };
  const base = { tool, short: true, steps: [{ title: "引く", body: "上へ" }], features: [], faq: [] };
  assert.equal(hasGuide(base), true);
  assert.equal(hasGuide({ ...base, steps: [], faq: [{ q: "Q", a: "A" }] }), true);
  assert.equal(hasGuide({ ...base, steps: [], features: [{ title: "t", body: "b" }] }), true);
  // 中身がない・短い形でない（ページの中に説明がある）・ツールでない
  assert.equal(hasGuide({ ...base, steps: [] }), false);
  assert.equal(hasGuide({ ...base, short: false }), false);
  assert.equal(hasGuide({ ...base, tool: undefined }), false);
  // JSON の null のツール（一覧の読み込みでも、Supabase の側で同じく除く）
  assert.equal(hasGuide({ ...base, tool: null as unknown as undefined }), false);
  assert.equal(guidePath("p86"), "/p86/guide");
  assert.equal(guideTitle("のびろ、お餅"), "のびろ、お餅の遊び方・解説");
});

// 結果のあとの「ほかの遊び」の小さなカードには、「―」より前の短い名前を出す（長い名前が見切れていた。12/20）
test("小さなカードの短い名前: 前後に空白のある「―」「—」より前だけにする", () => {
  assert.equal(shortTitle("本番一発テーブルクロス引き ― 弁償額0円で引き抜けるか"), "本番一発テーブルクロス引き");
  assert.equal(shortTitle("のびろ、お餅 — 箸でどこまで引っぱれる？"), "のびろ、お餅");
  assert.equal(shortTitle("三塁手30人連続アウト"), "三塁手30人連続アウト");
  // 空白のない「―」は分けない（名前の中の記号）・前が短すぎるときはそのまま
  assert.equal(shortTitle("A―B"), "A―B");
  assert.equal(shortTitle("あ ― いうえお"), "あ ― いうえお");
  // 区切りがないときは、前後の空白も含めてそのまま。絵文字1つは1文字と数える（PR #506 の ai-review の指摘）
  assert.equal(shortTitle(" 三塁手30人連続アウト "), " 三塁手30人連続アウト ");
  assert.equal(shortTitle("🎮 ― ゲーム"), "🎮 ― ゲーム");
  assert.equal(shortTitle("🎮🎲 ― ゲーム"), "🎮🎲");
});
