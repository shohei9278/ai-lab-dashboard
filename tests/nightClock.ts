import assert from "node:assert/strict";
import { mock } from "node:test";
import { jstHourAt } from "../src/lib/publishSchedule";

// 日本時間の夜中（0時16分。#102 の大きめの更新を運営者が承認した時刻）に時計を止めて fn を動かす
// 止めるのは Date だけ（setTimeout は本物のまま。Threads の送信の待ちなどは、そのまま進む）
// 12/20 に運営者が8〜22時の決まりを外した。実際の時計で夜中に出ることを確かめるため（PR #491 の ai-review の指摘）
export const MIDNIGHT_JST = Date.parse("2026-12-20T00:16:00+09:00");
export async function atNight<T>(fn: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: MIDNIGHT_JST });
  try {
    assert.equal(jstHourAt(Date.now()), 0);
    return await fn();
  } finally {
    mock.timers.reset();
  }
}
