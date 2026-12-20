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
  // 「広がる」には集客中の上限がない（12/20 に運営者が決めた）ので、集客中があっても優先する
  conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('広がる', 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', 'spread')").run();
  assert.deepEqual(ideaPriorityNow(), { aim: "spread", why: "訪問が少ないため" });
  // 「広がる」以外のねらいは、集客中の上限に達したら優先しない（アイデア出しでも外れるため）
  conn.prepare("UPDATE daily_plans SET content = ? WHERE day = ?").run(JSON.stringify({ ...content, idea_aim: { aim: "useful", why: "使われないため" } }), jstToday());
  saveSettings({ maxLive: 1 });
  conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('役立つ', 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', 'useful')").run();
  assert.equal(ideaPriorityNow(), null);
});
