import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { sliceText, wellFormed, wellFormedParts } from "../src/lib/wellFormed";
import { TOOL_FACTS_CUT, toolFactsForReview } from "../src/lib/loop";

// AI に送る文の、絵文字の片割れ（12/2 の #79 の LP のチェックが、Claude の API に「JSON として正しくない」と断られた）

test("文を切る: 絵文字の途中では切らない", () => {
  assert.equal(sliceText("おめでとう🎉🎊", 6), "おめでとう"); // 🎉 の途中（6文字目が片割れ）なら、その前まで
  assert.equal(sliceText("おめでとう🎉🎊", 7), "おめでとう🎉");
  assert.equal(sliceText("短い", 10), "短い");
  assert.ok(sliceText("👍".repeat(50), 33).isWellFormed());
  // 元から片割れだった文字は、切り目の直前にあっても消さない（送る直前の置き換えに任せて、経過に残す）
  assert.equal(sliceText("a\uD800b", 2), "a\uD800");
  assert.equal(sliceText("a\uD800\uDFFFb", 2), "a");
});

test("AIに送る文: 片割れを置き換え、どの呼び出しで見つけたかを経過に残す（中身は残さない）", () => {
  const broken = `おめでとうございます🎉${"🎊".slice(0, 1)}…（長いので途中まで）`;
  assert.equal(broken.isWellFormed(), false);
  const fixed = wellFormed(broken, { purpose: "LPチェック", projectId: null });
  assert.equal(fixed.isWellFormed(), true);
  assert.equal(fixed, `おめでとうございます🎉�…（長いので途中まで）`);
  const ev = db().prepare("SELECT kind, message FROM events WHERE kind = 'ai-text' ORDER BY id DESC LIMIT 1").get() as { kind: string; message: string };
  assert.match(ev.message, /LPチェック/);
  assert.match(ev.message, /1個/);
  assert.ok(!ev.message.includes("おめでとう")); // 送った文そのものは残さない（AIの入出力は来訪者に見せないため）
  // 壊れていない文は、そのまま返し、記録もしない
  const before = (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'ai-text'").get() as { n: number }).n;
  assert.equal(wellFormed("了解です👍", { purpose: "x" }), "了解です👍");
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'ai-text'").get() as { n: number }).n, before);
  // 文と画像を並べた中身は、文の部分だけを置き換える
  const parts = wellFormedParts([{ type: "text" as const, text: broken }, { type: "image" as const, source: "x" }], { purpose: "画面の採点" });
  assert.equal((parts[0] as { text: string }).text.isWellFormed(), true);
  assert.deepEqual(parts[1], { type: "image", source: "x" });
});

test("LPのチェックに渡すツールの中身: 長くて切るときも、絵文字の途中で切らない（12/2 の #79）", () => {
  // スクリプトの中の文言に絵文字が並ぶツール（区分ごとに切っても、全体を頭から切っても片割れが残らない）
  const strings = Array.from({ length: 200 }, (_, i) => `"おめでとうございます${i}🎉🎊"`).join(", ");
  const html = `<button>はじめる</button><script>const a = [${strings}];</script>`;
  for (const max of [3000, 1000, 333, 120, 40]) {
    const f = toolFactsForReview(html, max);
    assert.equal(f.cut, true);
    assert.ok(f.text.isWellFormed(), `max=${max}`);
    assert.ok(f.text.endsWith(TOOL_FACTS_CUT), `max=${max}`);
  }
});
