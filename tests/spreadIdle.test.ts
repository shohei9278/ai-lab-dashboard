import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { SPREAD_IDLE_FORCE_DAYS, createGate, jstToday, runDaily, spreadIdleDays } from "../src/lib/loop";

// 「広がる」の新しい作品を作らない日が続いたら、1件作る（12/16 に運営者が決めた）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const add = (daysAgo: number, o: { reason?: string; aim?: string; stage?: string } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, created_at) VALUES ('t', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', ?, datetime('now', '-${daysAgo} days'))`)
    .run(o.reason ?? "r", o.stage ?? "live", o.aim ?? "spread").lastInsertRowid);

test("「広がる」を作っていない日数: 前の日までで数え、シリーズは数えない", () => {
  reset();
  assert.equal(spreadIdleDays(), 999);
  add(3);
  assert.equal(spreadIdleDays(), 2);
  add(1, { reason: "#1 のシリーズ。外野手" });
  assert.equal(spreadIdleDays(), 2);
  add(1, { aim: "useful" });
  assert.equal(spreadIdleDays(), 2);
  add(1);
  assert.equal(spreadIdleDays(), 0);
  add(0);
  assert.equal(spreadIdleDays(), 0);
  assert.equal(SPREAD_IDLE_FORCE_DAYS, 2);
  assert.equal(spreadIdleDays(addDays(jstToday(), 3)), 2);
});

test("作る門: 続いた日は、「広がる」を1件だけ、枠を越えて通す", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadMaxLive: 1 });
  try {
    add(10);
    assert.match(createGate({ daily: true })("spread", "新しい遊び") ?? "", /集客中の上限/);
    const gate = createGate({ daily: true, force: true });
    assert.equal(gate("spread", "新しい遊び"), null);
    assert.match(gate("spread", "もう1件") ?? "", /集客中の上限/);
  } finally {
    saveSettings({ spreadMaxLive: s.spreadMaxLive });
  }
});

test("毎日の自動実行: 続いた日は、承認待ちがたまっていても休まず、「広がる」だけを出す", async () => {
  reset();
  const s = getSettings();
  saveSettings({ maxPending: 1, lastDailyRun: "", killSwitch: false });
  try {
    const old = add(5, { stage: "lp" });
    db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'p', 'r', '{}')").run(old);
    // テストでは AI のキーがないので、案は出ない（その手前まで進む）
    const r = await runDaily({ force: true });
    assert.doesNotMatch(r.message, /承認待ちが/);
    assert.match(db().prepare("SELECT message FROM events WHERE kind = 'spread-force'").pluck().get() as string, /「広がる」の新しい作品を作らない日が4日続いたので、今日は「広がる」だけを1件作る/);
    // 作っている日がなければ、今までどおり承認待ちで休む
    add(0);
    const r2 = await runDaily({ force: true });
    assert.match(r2.message, /承認待ちが1件たまっているため/);
  } finally {
    saveSettings({ maxPending: s.maxPending, lastDailyRun: s.lastDailyRun });
  }
});
