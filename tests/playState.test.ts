import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAY_STATE_RULE, toolRules } from "../src/lib/loop";

// 遊びの状態を1つに持つ決まり（1/1 に運営者が決めた。#130 で、崩れる演出に入ったあとも相手が動いて見えた）
test("遊びの状態: ツールを作る決まりに、状態を1つの変数で持ち、演出中・結果では敵・タイマー・操作を止めると書く", () => {
  for (const rules of [toolRules(null), toolRules(null, true, "ゲーム"), toolRules({ data: null })]) assert.ok(rules.includes(PLAY_STATE_RULE));
  assert.match(PLAY_STATE_RULE, /状態を変えるのは1つの関数/);
  assert.match(PLAY_STATE_RULE, /演出中は演出だけを進め、敵の動き・攻撃・タイマー・ゲージ・得点は止める/);
  assert.match(PLAY_STATE_RULE, /決着がついた瞬間にすぐ状態を変え/);
  assert.match(PLAY_STATE_RULE, /スローの演出は、状態を増やさず、時間の進みを遅くして作る/);
  // タイマーを止めるのは、前の決まり（押せない状態を戻す止める関数）と同じ関数を通す
  assert.match(PLAY_STATE_RULE, /上の止める関数で止める/);
  // 止める関数の決まりより後ろに置く（「上の」が指す）。指す決まりが消えたら止める（手元のレビューの指摘）
  const rules = toolRules(null), stop = rules.indexOf("止める処理を1つの関数（stopAnim など）にまとめ"), mine = rules.indexOf(PLAY_STATE_RULE);
  assert.ok(stop >= 0, "止める関数の決まりがある");
  assert.ok(stop < mine, "止める関数の決まりより後ろ");
});
