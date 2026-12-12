import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { getSettings } from "../src/lib/db";
import { manualIdeaCount } from "../src/lib/loop";

// 手でアイデアを出すときの、1社が考える数（12/12 に運営者が気づいた。前は案件にする数だけで決めていたので、たくさん考えさせると、その数だけ案件ができていた）
test("手で出すとき: 1社が考える数は、設定の「1社あたりのアイデア数」と案件にする数の大きいほう。2件より少なくしない", () => {
  const s = { ...getSettings(), dailyIdeaCount: 3 };
  assert.equal(manualIdeaCount(1, s), 3);
  assert.equal(manualIdeaCount(4, s), 4);
  assert.equal(manualIdeaCount(1, { ...s, dailyIdeaCount: 1 }), 2);
});
