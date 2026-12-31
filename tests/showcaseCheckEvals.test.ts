import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { checkPromptHash } from "../src/lib/checkEval";
import { showcaseCheckEvals } from "../src/lib/showcase";

// 概要ページの「公開前チェックの評価」（提案箱 #309）: 今の指示と例で回した、引退していないAIの評価だけを出し、
// なければツールのチェックの止めた割合（直近4週）を出す

const add = (model: string, hash: string) => {
  const e = Number(db().prepare("INSERT INTO check_evals (model_id, prompt_hash, status) VALUES (?, ?, 'done')").run(model, hash).lastInsertRowid);
  db().prepare("INSERT INTO check_eval_results (eval_id, case_id, expect, type, got_ok) VALUES (?, 'c', 'ng', 'fake', 0)").run(e);
  return e;
};

test("概要ページの公開前チェックの評価: 指示が今と違う評価だけのときは、カードを出さずにツールのチェックの割合を出す", async () => {
  db().exec("DELETE FROM check_eval_results; DELETE FROM check_evals; DELETE FROM tool_checks");
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('和菓子', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const rec = db().prepare("INSERT INTO tool_checks (project_id, by, ai_ok, ai_issues, static_issues, test_issues) VALUES (?, 'ai', ?, '[]', 0, 0)");
  rec.run(pid, 0);
  rec.run(pid, 1);
  rec.run(pid, 1);
  rec.run(pid, 1);
  add("claude-opus-5-5", "old");
  add("gpt-6.2-sol", "old");
  const a = await showcaseCheckEvals();
  assert.equal(a.evals.length, 0);
  assert.equal(a.toolWeeks.length, 4);
  const now = a.toolWeeks.at(-1)!;
  assert.deepEqual([now.checks, now.flagged, now.rate], [4, 1, 0.25]);

  // 今の指示でも、引退済みのAI（旧Gemini）の評価は出さない
  const hash = checkPromptHash();
  add("gemini-3.1-pro-preview", hash);
  assert.equal((await showcaseCheckEvals()).evals.length, 0);

  // 今の指示で回した、引退していないAIの評価があれば、それだけをカードに出し、ツールのチェックの割合は出さない
  const cur = add("gpt-6.2-sol", hash);
  const b = await showcaseCheckEvals();
  assert.deepEqual(b.evals.map((e) => e.run.id), [cur]);
  assert.deepEqual(b.toolWeeks, []);
  db().exec("DELETE FROM check_eval_results; DELETE FROM check_evals; DELETE FROM tool_checks");
});
