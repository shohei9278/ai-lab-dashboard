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
const add = (daysAgo: number, o: { reason?: string; aim?: string; stage?: string; publishedAgo?: number } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, created_at, updated_at, published_at) VALUES ('t', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', ?, datetime('now', '-${daysAgo} days'), datetime('now', '-${daysAgo} days'), ${o.publishedAgo === undefined ? "NULL" : `datetime('now', '-${o.publishedAgo} days')`})`)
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

test("「広がる」を作っていない日数: 公開待ち（シリーズも）があるあいだは数えず、全部公開したら、最後に公開した日から数え直す（12/17 に運営者が決めた）", () => {
  reset();
  add(10, { publishedAgo: 9 });
  assert.equal(spreadIdleDays(), 8);
  // シリーズが公開待ち（作っている途中・公開の判断待ち）なら数えない
  const series = add(3, { reason: "#1 のシリーズ。外野手", stage: "lp" });
  assert.equal(spreadIdleDays(), 0);
  db().prepare("UPDATE projects SET stage = 'idea' WHERE id = ?").run(series);
  assert.equal(spreadIdleDays(), 0);
  // ほかのねらいの公開待ち・見送った作品は関係ない
  // （見送った作品は、昨日より前の日にして、昨日を数え始めにできるのがシリーズの公開の日だけになるようにする。PR #463 の ai-review の指摘）
  add(1, { aim: "useful", stage: "lp" });
  add(5, { stage: "killed", publishedAgo: 4 });
  db().prepare("UPDATE projects SET stage = 'live', published_at = datetime('now', '-1 days') WHERE id = ?").run(series);
  // 昨日公開したので、まだ0日
  assert.equal(spreadIdleDays(), 0);
  // 公開した次の日から、何もない日を数える（昨日公開 → 今日と明日が何もない日で、明後日に2日）
  assert.equal(spreadIdleDays(addDays(jstToday(), 1)), 1);
  assert.equal(spreadIdleDays(addDays(jstToday(), 2)), SPREAD_IDLE_FORCE_DAYS);
  // 今日公開したら0
  db().prepare("UPDATE projects SET published_at = datetime('now') WHERE id = ?").run(series);
  assert.equal(spreadIdleDays(), 0);
});

test("「広がる」を作っていない日数: 最後の公開待ちを公開せずに見送ったら、見送った日から数え直す（PR #463 の ai-review の指摘）", () => {
  reset();
  add(10, { publishedAgo: 9 });
  const series = add(3, { reason: "#1 のシリーズ。外野手", stage: "lp" });
  assert.equal(spreadIdleDays(), 0);
  // 今日見送ったら、今日は0
  db().prepare("UPDATE projects SET stage = 'killed', updated_at = datetime('now') WHERE id = ?").run(series);
  assert.equal(spreadIdleDays(), 0);
  // 昨日見送ったなら、明後日に2日
  db().prepare("UPDATE projects SET updated_at = datetime('now', '-1 days') WHERE id = ?").run(series);
  assert.equal(spreadIdleDays(), 0);
  assert.equal(spreadIdleDays(addDays(jstToday(), 2)), SPREAD_IDLE_FORCE_DAYS);
});

test("作る門: 続いた日は、「広がる」を1件だけ、1日の上限を越えて通す", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadPerDay: 0 });
  try {
    add(10);
    assert.match(createGate({ daily: true })("spread", "新しい遊び") ?? "", /毎日の自動では作らない設定/);
    const gate = createGate({ daily: true, force: true });
    assert.equal(gate("spread", "新しい遊び"), null);
    assert.match(gate("spread", "もう1件") ?? "", /毎日の自動では作らない設定/);
  } finally {
    saveSettings({ spreadPerDay: s.spreadPerDay });
  }
});

test("毎日の自動実行: 続いた日は、承認待ちがたまっていても休まず、「広がる」だけを出す", async () => {
  reset();
  const s = getSettings();
  saveSettings({ maxPending: 1, lastDailyRun: "", killSwitch: false });
  try {
    // 承認待ちは「広がる」以外（「広がる」の公開待ちがあると、日数を数えないため）
    const old = add(5, { stage: "lp", aim: "useful" });
    add(5, { publishedAgo: 5 });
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
