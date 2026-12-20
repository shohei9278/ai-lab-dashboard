import assert from "node:assert/strict";
import { test } from "node:test";
import { guidePath, guideTitle, hasGuide } from "../lp-site/src/lp/guide";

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
