import "./setup";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { db } from "../src/lib/db";
import { reshiftBeforeRun, reshiftTodayTasks, runPlanTasks, type TaskRow } from "../src/lib/plan";
import { expectedPublishes, schedulePublish } from "../src/lib/loop";
import { publishDueWithPlanGuard } from "../src/lib/scheduler";

// 計画を作ったあとに入った公開の予約の前後60分から、今日の計画の投稿の予定を外す（提案箱 #290）
// 12/23: 8時の計画で19:45に置いた投稿が、16時に19:00へ予約し直した公開のあとにそのまま出た

const day = "2026-12-23";
const jst = (hm: string) => Date.parse(`${day}T${hm}:00+09:00`);
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["plan_tasks", "daily_plans", "events", "approvals", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const addProject = (stage = "lp") =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim) VALUES ('遊び', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'auto', 'spread')").run(stage).lastInsertRowid);
const addPlan = () => Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'm', '{}')").run(day).lastInsertRowid);
const addTask = (plan: number, at: string, o: { kind?: string; status?: string; project?: number | null } = {}) =>
  Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, project_id, angle, reason, status) VALUES (?, ?, ?, 'x', ?, 'a', '動画を見せる', ?)")
    .run(plan, at, o.kind ?? "promo", o.project ?? null, o.status ?? "pending").lastInsertRowid);
// 予約したとき（schedulePublish の中）の見直しも、公開の見込み（expectedPublishes）も実際の時計を使うので、見直しを呼び終えるまで時計を計画の日に止める（PR #551 のレビューの指摘）
const at = (hm: string) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: jst(hm) }); };
const row = (id: number) => db().prepare("SELECT * FROM plan_tasks WHERE id = ?").get(id) as TaskRow;
const task = (id: number) => db().prepare("SELECT at_time, status, reason, result FROM plan_tasks WHERE id = ?").get(id) as { at_time: string; status: string; reason: string; result: string | null };

test("計画のあとに19:00の公開を予約すると、19:45の投稿の予定は20:00にずれ、理由と記録が残る", () => {
  reset();
  const plan = addPlan();
  const live = addProject("live");
  const promo = addTask(plan, "19:45", { project: live });
  const far = addTask(plan, "12:00", { kind: "plain" });
  const done = addTask(plan, "19:30", { status: "done" });
  const improve = addTask(plan, "19:15", { kind: "improve", project: live });
  const pub = addProject();
  at("16:00");
  try {
    schedulePublish(pub, jst("19:00"), "human", null);
    // もう一度見ても、ずらし直さない
    at("16:05");
    assert.equal(reshiftTodayTasks(jst("16:05")), 0);
  } finally {
    mock.timers.reset();
  }
  // 予約しただけで、投稿の予定がずれ、記録が残る
  const t = task(promo);
  assert.equal(t.at_time, "20:00");
  assert.equal(t.status, "pending");
  assert.match(t.reason, new RegExp(`公開の予約（#${pub} 19:00）と重ならないよう、19:45から20:00にずらした`));
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'plan-reshift'").pluck().get(live) as string, /19:45から20:00にずらした/);
  // 重ならない予定・済んだ予定・ページを直す予定は変えない
  assert.equal(task(far).at_time, "12:00");
  assert.equal(task(done).at_time, "19:30");
  assert.equal(task(improve).at_time, "19:15");
  assert.equal(task(promo).at_time, "20:00");
});

test("ずらすと投稿してよい時間を過ぎる予定は見送りにし、もう過ぎた時刻の予定は変えない", () => {
  reset();
  const plan = addPlan();
  const late = addTask(plan, "21:15");
  const past = addTask(plan, "15:30");
  at("16:00");
  try {
    schedulePublish(addProject(), jst("21:30"), "human", null);
    schedulePublish(addProject(), jst("15:00"), "human", null);
  } finally {
    mock.timers.reset();
  }
  const t = task(late);
  assert.equal(t.status, "skipped");
  assert.match(t.result ?? "", /前後60分と重なり、ずらすと投稿してよい時間を過ぎるため見送り/);
  assert.equal(task(past).at_time, "15:30");
  assert.equal(task(past).status, "pending");
});

test("今日の計画がない・公開の予約がない日は何もしない", () => {
  reset();
  at("16:00");
  try {
    assert.equal(reshiftTodayTasks(jst("16:00")), 0);
    const plan = addPlan();
    const t = addTask(plan, "19:45");
    assert.equal(reshiftTodayTasks(jst("16:00")), 0);
    assert.equal(task(t).at_time, "19:45");
  } finally {
    mock.timers.reset();
  }
});

test("投稿の予定と同じ分に公開を予約しても、その場でずらす", () => {
  reset();
  const plan = addPlan();
  const promo = addTask(plan, "19:45");
  at("19:45");
  try {
    schedulePublish(addProject(), jst("20:00"), "human", null);
  } finally {
    mock.timers.reset();
  }
  assert.equal(task(promo).at_time, "21:00");
  assert.equal(task(promo).status, "pending");
});

test("実行する直前に、いまの時刻で公開の予約と重なる投稿はずらし、重ならなければそのまま実行させる", () => {
  reset();
  const plan = addPlan();
  // 予定の時刻を過ぎて、公開の30分前に実行しようとした投稿
  const late = addTask(plan, "19:00");
  const ok = addTask(plan, "12:00", { kind: "plain" });
  const improve = addTask(plan, "19:15", { kind: "improve" });
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(new Date(jst("20:00")).toISOString().replace("T", " ").slice(0, 19), addProject());
  at("19:30");
  try {
    assert.equal(reshiftBeforeRun(row(late), day, "19:30"), true);
    assert.equal(reshiftBeforeRun(row(ok), day, "12:00"), false);
    assert.equal(reshiftBeforeRun(row(improve), day, "19:15"), false);
  } finally {
    mock.timers.reset();
  }
  assert.equal(task(late).at_time, "21:00");
  assert.match(task(late).reason, /19:00から21:00にずらした/);
  assert.equal(task(ok).at_time, "12:00");
  assert.equal(task(improve).at_time, "19:15");
});

test("同じ見回りで公開が済んで予約が消えたあとも、遅れて実行する投稿は、公開する前に読んだ見込みでずらす", async () => {
  reset();
  const plan = addPlan();
  // 18:00の投稿が実行されないまま、19:00の公開を迎えた見回り（19:05）
  const late = addTask(plan, "18:00");
  const pub = addProject();
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(new Date(jst("19:00")).toISOString().replace("T", " ").slice(0, 19), pub);
  at("19:05");
  try {
    // 見回り（scheduler.ts の tickNow）と同じ処理（publishDueWithPlanGuard）を通す。公開の外への処理だけ差し替え、公開できて予約が消えた形にする
    // 公開する前の見込みだけで延期されることを見るため、実際の公開時刻（published_at）は入れない（PR #551 のレビューの「あとで直す」）
    let seen = -1;
    const before = await publishDueWithPlanGuard(async () => {
      seen = expectedPublishes().length;
      db().prepare("UPDATE projects SET publish_at = NULL, stage = 'live' WHERE id = ?").run(pub);
    });
    assert.equal(seen, 1, "公開する前は予約がある");
    assert.equal(before.length, 1, "公開する前の見込みを返す");
    // 一括の見直しは、過ぎた時刻の予定を変えない
    assert.equal(task(late).at_time, "18:00");
    assert.equal(expectedPublishes().length, 0);
    await runPlanTasks(before);
  } finally {
    mock.timers.reset();
  }
  const t = task(late);
  assert.equal(t.status, "pending");
  assert.equal(t.at_time, "20:00");
  assert.match(t.reason, new RegExp(`公開の予約（#${pub} 19:00）と重ならないよう、18:00から20:00にずらした`));
});

test("期限を過ぎた投稿が2件残ったまま公開を迎えても、公開のあとの次の見回りで残りの1件は実行しない", async () => {
  reset();
  const plan = addPlan();
  // 18:00と18:05の投稿が実行されないまま、19:00の公開を迎えた
  const first = addTask(plan, "18:00");
  const second = addTask(plan, "18:05");
  const pub = addProject();
  const dbt = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(dbt(jst("19:00")), pub);
  try {
    // 19:00の見回り: 公開する前に見込みを読み、公開して予約が消え、先頭の1件だけを延期する
    at("19:00");
    const before = expectedPublishes();
    db().prepare("UPDATE projects SET publish_at = NULL, stage = 'live', published_at = ? WHERE id = ?").run(dbt(jst("19:00")), pub);
    await runPlanTasks(before);
    assert.equal(task(first).at_time, "20:00");
    assert.equal(task(second).at_time, "18:05");
    // 19:05の次の見回り: 予約も前回の見込みも残っていないが、実際の公開時刻を見て、残りの1件も実行しない
    at("19:05");
    assert.equal(expectedPublishes().length, 0);
    await runPlanTasks([]);
  } finally {
    mock.timers.reset();
  }
  const t = task(second);
  assert.equal(t.status, "pending");
  assert.equal(t.at_time, "20:00");
  assert.match(t.reason, new RegExp(`公開の予約（#${pub} 19:00）と重ならないよう、18:05から20:00にずらした`));
});
