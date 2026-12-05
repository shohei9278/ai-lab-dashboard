import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { costBreakdown, dailyCosts } from "../src/lib/costs";

// AI の費用の内訳（使い道ごと・モデルごと。今日と今月は日本時間で区切る。12/5 に運営者が決めた）
test("費用の内訳: 今日・今月の、使い道ごと・モデルごとの回数・失敗・費用を、費用の多い順に出す（先月の分は入れない）", () => {
  db().exec("DELETE FROM ai_calls");
  const add = (purpose: string, model: string, usd: number, at = "datetime('now')", error: string | null = null) =>
    db().prepare(`INSERT INTO ai_calls (at, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (${at}, ?, ?, 0, 0, ?, ?)`).run(purpose, model, usd, error);
  add("判断", "claude-opus-5-5", 0.3);
  add("判断", "claude-opus-5-5", 0.2, "datetime('now')", "形式が正しくない");
  add("公開前チェック", "gpt-6.2-sol", 1.0);
  add("公開前チェック", "claude-opus-5-5", 5, "datetime('now', '-40 days')"); // 先月より前
  const t = costBreakdown("today");
  assert.deepEqual(t.total, { key: "合計", calls: 3, errors: 1, usd: 1.5 });
  assert.deepEqual(t.byPurpose.map((r) => [r.key, r.calls, r.errors, Math.round(r.usd * 10) / 10]), [["公開前チェック", 1, 0, 1], ["判断", 2, 1, 0.5]]);
  assert.deepEqual(t.byModel.map((r) => [r.key, r.calls]), [["gpt-6.2-sol", 1], ["claude-opus-5-5", 2]]);
  const m = costBreakdown("month");
  assert.equal(m.total.calls, 3);
  const d = dailyCosts();
  assert.equal(d.length, 1);
  assert.equal(d[0].calls, 3);
  db().exec("DELETE FROM ai_calls");
});
