import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { spreadStockHowText, spreadStockHours, toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_HOLD, SPREAD_BY_STOCK, makeIdeaProjects, type Candidate, SPREAD_STOCK_GAP_MIN, SPREAD_STOCK_TRIES, jstToday, runDaily, runSpreadStock, schedulePublish, spreadStock, spreadStockLine, spreadStockRoom } from "../src/lib/loop";

// 「広がる」は、在庫（まだ公開していない作品）を見て作る（12/23 に運営者が決めた。目安は3件）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "projects", "select_jobs"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const add = (o: { reason?: string; aim?: string; stage?: string; published?: boolean; oshi?: number; needs?: boolean; daysAgo?: number } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, oshi, needs, needs_done, created_at, published_at, public_slug)
    VALUES ('t', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', ?, ?, ?, 0, datetime('now', '-${o.daysAgo ?? 3} days'), ?, ?)`)
    .run(o.reason ?? "r", o.stage ?? "lp", o.aim ?? "spread", o.oshi ?? 0, o.needs ? JSON.stringify([{ kind: "asset", what: "素材" }]) : null, o.published ? "2026-12-01 10:00:00" : null, o.published ? `s${Math.random()}` : null).lastInsertRowid);
const ask = (id: number) => db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'p', 'r', '{}')").run(id);
const jstAt = (hm: string) => Date.parse(`${jstToday()}T${hm}:00+09:00`);
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

test("在庫の数え方: 予約待ち・承認待ち・作っている途中を数え、落ち始め待ちのシリーズ・人の作業待ち・推し・公開済み・ほかのねらい・見送りは数えない", () => {
  reset();
  const reserved = add();
  schedulePublish(reserved, jstAt("19:00") + 86_400_000, "human-ai", "r");
  const approval = add();
  ask(approval);
  const making = add({ stage: "idea" });
  // 数えないもの
  const hold = add({ reason: "#1 のシリーズ。外野手" });
  schedulePublish(hold, jstAt("19:00") + 7 * 86_400_000, "ai", `${NEXT_WORK_HOLD}元の作品 #1 が落ち始めるか、7日目まで公開を待つ`);
  add({ reason: "#1 のシリーズ。捕手" }); // 承認しても落ち始めるまで待つシリーズ（作っている途中）
  add({ stage: "idea", needs: true });
  add({ oshi: 1 });
  add({ stage: "live", published: true });
  add({ aim: "useful" });
  add({ stage: "rejected" });
  const st = spreadStock();
  assert.deepEqual(st.reserved.map((x) => x.id), [reserved]);
  assert.deepEqual(st.approval, [approval]);
  assert.deepEqual(st.making, [making]);
  assert.equal(st.total, 3);
  assert.equal(st.selecting, false);
  assert.match(spreadStockLine(st), new RegExp(`^次の公開: #${reserved}（.*19:00） ／ 予約待ち 1件・承認待ち 1件・作っている途中 1件（在庫 3件・目安 3件）$`));
  // 落ち始めて時刻が決まったシリーズは数える
  db().prepare("UPDATE projects SET publish_at_reason = '【次の作品・元が落ち始めた】' WHERE id = ?").run(hold);
  assert.equal(spreadStock().total, 4);
  // 予約の前（作っている途中・承認待ち）でも、元の作品がもう落ち始めていれば数える（PR #521 の ai-review の指摘）
  const parent = add({ stage: "live", published: true });
  const visit = (day: string, v: number) => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(parent, day, v);
  const day = (n: number) => new Date(Date.parse(`${jstToday()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  visit(day(-3), 1000);
  visit(day(-1), 900);
  const making2 = add({ reason: `#${parent} のシリーズ。三塁手` });
  assert.equal(spreadStock().making.includes(making2), false, "元がまだ落ちていなければ数えない");
  db().prepare("UPDATE metrics SET visits = 300 WHERE project_id = ? AND day = ?").run(parent, day(-1));
  assert.equal(spreadStock().making.includes(making2), true, "元が落ち始めていれば数える");
});

test("在庫を足す数: 目安に足りない分を、1日の上限まで。兆しの日は在庫が0のときだけ1件。休む日は設定しだい", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadStock: 3, spreadPerDay: 2, spreadOnPause: true });
  try {
    const empty = { reserved: [], approval: [], making: [], total: 0, selecting: false };
    assert.equal(spreadStockRoom({ hot: false, paused: false }, empty).n, 2, "足りない3件のうち、1日の上限の2件");
    assert.equal(spreadStockRoom({ hot: false, paused: false }, { ...empty, total: 2 }).n, 1);
    assert.match(spreadStockRoom({ hot: false, paused: false }, { ...empty, total: 3 }).why ?? "", /目安の3件に届いている/);
    // 当たりの兆しの日: 在庫が0なら1件、あれば休む
    assert.equal(spreadStockRoom({ hot: true, paused: true }, empty).n, 1);
    assert.match(spreadStockRoom({ hot: true, paused: true }, { ...empty, total: 1 }).why ?? "", /当たりの兆し/);
    // 休む日（兆しではない）: 設定がオンなら作る・オフなら作らない
    assert.equal(spreadStockRoom({ hot: false, paused: true }, empty).n, 2);
    saveSettings({ spreadOnPause: false });
    assert.match(spreadStockRoom({ hot: false, paused: true }, empty).why ?? "", /休む/);
    saveSettings({ spreadOnPause: true });
    // 兆しの日に作るのは1日1件まで（作った1件を見送って在庫が0に戻っても、2件目は作らない。PR #521 の ai-review の指摘）
    const first = add({ daysAgo: 0 });
    db().prepare("UPDATE projects SET stage = 'rejected' WHERE id = ?").run(first);
    assert.match(spreadStockRoom({ hot: true, paused: true }, empty).why ?? "", /今日はもう「広がる」を1件作った/);
    assert.equal(spreadStockRoom({ hot: false, paused: false }, empty).n, 1, "ふだんの日は、1日の上限の残り");
    db().prepare("DELETE FROM projects").run();
    // 今日もう1日の上限まで作った
    add({ daysAgo: 0 });
    add({ daysAgo: 0 });
    assert.match(spreadStockRoom({ hot: false, paused: false }, empty).why ?? "", /1日の上限（2件）/);
    // 目安が0なら作らない
    saveSettings({ spreadStock: 0 });
    assert.match(spreadStockRoom({ hot: false, paused: false }, empty).why ?? "", /目安が0/);
  } finally {
    saveSettings({ spreadStock: s.spreadStock, spreadPerDay: s.spreadPerDay, spreadOnPause: s.spreadOnPause });
  }
});

test("在庫を足すアイデア出し: 毎朝の実行のあと〜14時に、足りないときだけ。1時間あけ、1日3回まで", async () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadStock: 3, spreadPerDay: 2, killSwitch: false, dailyEnabled: true, dailyHour: 9, lastDailyRun: localToday() });
  try {
    assert.match((await runSpreadStock(jstAt("08:30"))).message, /時間の外/);
    assert.match((await runSpreadStock(jstAt("14:00"))).message, /時間の外/);
    saveSettings({ lastDailyRun: "2000-01-01" });
    assert.match((await runSpreadStock(jstAt("10:00"))).message, /毎朝の実行がまだ/);
    saveSettings({ lastDailyRun: localToday() });
    // 在庫が足りている
    for (let i = 0; i < 3; i++) add();
    assert.match((await runSpreadStock(jstAt("10:00"))).message, /目安の3件に届いている/);
    db().prepare("DELETE FROM projects").run();
    // 足りない: 「広がる」だけのアイデア出しを始める（テストでは AI のキーがないので、案は出ない）
    const r = await runSpreadStock(jstAt("10:00"));
    assert.equal(r.ran, false);
    assert.match(db().prepare("SELECT message FROM events WHERE kind = 'spread-stock'").pluck().get() as string, /在庫が0件.*目安の3件より少ないので、「広がる」だけのアイデア出しをして2件作ります/);
    // 前に試してから1時間たっていない（試した時刻を今日の10時にそろえて見る）
    db().prepare("UPDATE events SET at = ? WHERE kind = 'spread-stock'").run(toDbTime(jstAt("10:00")));
    assert.match((await runSpreadStock(jstAt("10:30"))).message, new RegExp(`${SPREAD_STOCK_GAP_MIN}分たっていない`));
    // 1日に試すのは3回まで
    for (let i = 1; i < SPREAD_STOCK_TRIES; i++) db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (NULL, 'system', 'spread-stock', 'x', ?)").run(toDbTime(jstAt("10:00")));
    assert.match((await runSpreadStock(jstAt("12:00"))).message, /今日はもう3回試した/);
    // 案を選ぶルーティンが選んでいる途中は、重ねない
    db().prepare("DELETE FROM events WHERE kind = 'spread-stock'").run();
    db().prepare("INSERT INTO select_jobs (status, ctx, scoring_system, scoring_user) VALUES ('waiting', '{}', 's', 'u')").run();
    assert.match((await runSpreadStock(jstAt("10:00"))).message, /案を選ぶルーティンが動いている/);
  } finally {
    saveSettings({ spreadStock: s.spreadStock, spreadPerDay: s.spreadPerDay, killSwitch: s.killSwitch, dailyEnabled: s.dailyEnabled, dailyHour: s.dailyHour, lastDailyRun: s.lastDailyRun });
  }
});

test("毎朝のアイデア出しでは、「広がる」を作らない（在庫を見て別に作る）", async () => {
  reset();
  const s = getSettings();
  saveSettings({ lastDailyRun: "", killSwitch: false, aimSpread: 4 });
  try {
    await runDaily({ force: true });
    const msgs = db().prepare("SELECT message FROM events WHERE kind = 'daily'").pluck().all() as string[];
    assert.ok(msgs.some((m) => m.includes(SPREAD_BY_STOCK)), msgs.join("\n"));
    assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE kind = 'spread-force'").pluck().get(), 0);
  } finally {
    saveSettings({ lastDailyRun: s.lastDailyRun });
  }
});

test("在庫を足す案は、作る直前に在庫を見直す。AI やルーティンを待つ間に目安に届いていたら作らない（PR #521 の ai-review の指摘）", async () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadStock: 2, spreadPerDay: 2, dailyEnabled: true, killSwitch: false });
  try {
    add();
    add();
    const c = { id: 999999, idea: { title: "遅れて届いた案", reason: "r", aim: "spread", kind: "tool" } } as unknown as Candidate;
    const ids = await makeIdeaProjects([{ c }], 1, { origin: "daily", theme: "", daily: true, wait: false, stock: true });
    assert.deepEqual(ids, []);
    assert.match(db().prepare("SELECT message FROM events WHERE kind = 'idea-skipped'").pluck().get() as string, /遅れて届いた案.*目安の2件に届いている/);
    // 待つ間に毎日の自動実行をオフにしたら、在庫が足りなくても作らない（PR #521 の ai-review の指摘）
    db().prepare("DELETE FROM projects").run();
    saveSettings({ dailyEnabled: false });
    assert.deepEqual(await makeIdeaProjects([{ c }], 1, { origin: "daily", theme: "", daily: true, wait: false, stock: true }), []);
    assert.match(db().prepare("SELECT message FROM events WHERE kind = 'idea-skipped' ORDER BY id DESC").pluck().get() as string, /毎日の自動実行がオフ/);
  } finally {
    saveSettings({ spreadStock: s.spreadStock, spreadPerDay: s.spreadPerDay, dailyEnabled: s.dailyEnabled });
  }
});

test("在庫を足す時間の案内は、毎日の自動実行の時刻から作る（PR #521 の ai-review の指摘）", () => {
  assert.equal(spreadStockHours(9), "9〜14時");
  assert.equal(spreadStockHours(11), "11〜14時");
  assert.equal(spreadStockHours(14), null);
  assert.equal(spreadStockHowText(9), "在庫が目安より少なければ、9〜14時に「広がる」だけのアイデア出しで足します");
  // 時間がないときは、足さないことだけ（「足します」と並べない）
  assert.equal(spreadStockHowText(15), "毎日の自動実行の時刻が14時以降なので、自動では足しません");
});
