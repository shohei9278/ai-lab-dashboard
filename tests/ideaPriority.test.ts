import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { ideaPriorityNow, jstToday } from "../src/lib/loop";

// 手でアイデアを出すときの、おまかせで優先するねらい（フォームの表示に使う。PR #281 の ai-review の指摘）

test("おまかせで優先するねらい: 今日の朝会が決めたねらいを返し、いま作れないねらい（集客中の上限など）なら返さない", () => {
  const conn = db();
  assert.equal(ideaPriorityNow(), null); // 今日の計画がない
  const content = { bottleneck: "reach", evidence: "e", certainty: "mid", review: "r", focus: "f", goals: [], pause_reason: "", idea_aim: { aim: "spread", why: "訪問が少ないため" } };
  conn.prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'claude-opus-5-5', ?)").run(jstToday(), JSON.stringify(content));
  assert.deepEqual(ideaPriorityNow(), { aim: "spread", why: "訪問が少ないため" });
  // 集客中の「広がる」が上限に達したら、「広がる」は優先しない（アイデア出しでも外れるため）
  saveSettings({ spreadMaxLive: 1 });
  conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('広がる', 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', 'spread')").run();
  assert.equal(ideaPriorityNow(), null);
});
