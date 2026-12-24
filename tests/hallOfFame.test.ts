import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "../src/lib/dayContext";
import { db } from "../src/lib/db";
import { HALL_FALL_DAYS, hallCheckOf, hallDue, runHallOfFame } from "../src/lib/hallOfFame";
import { getProject, jstToday, leaveHall, reviveSurging } from "../src/lib/loop";

// 当たりの殿堂入り（docs/design-hall-of-fame.md。12/24 に運営者が決めた）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const today = jstToday();
const add = (o: { hit?: boolean; stage?: string } = {}) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, public_slug, spread_hit, growth_phase, published_at) VALUES ('当たり', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'auto', 'spread', ?, ?, ?, '2026-11-01 10:00:00')")
  .run(o.stage ?? "live", `h${Math.floor(Math.random() * 1e9)}`, o.hit === false ? null : 1, o.hit === false ? 0 : 1).lastInsertRowid);
// 何日前に何人（0 = 今日）
const visits = (id: number, byAgo: Record<number, number>) => {
  for (const [ago, v] of Object.entries(byAgo)) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(id, addDays(today, -Number(ago)), v);
};
// 山1000人のあと、次の日に落ち始め、そのあとは daily 人ずつ（fellAgo: 落ち始めた日が何日前か）
const fallen = (id: number, fellAgo: number, daily: number) => visits(id, { [fellAgo + 1]: 1000, [fellAgo]: 300, ...Object.fromEntries(Array.from({ length: fellAgo - 1 }, (_, i) => [i + 1, daily])) });

test("殿堂入りの条件: 落ち始めてから7日たち、直近3日の平均が山の5%以下", () => {
  const m = (byAgo: Record<number, number>) => new Map(Object.entries(byAgo).map(([ago, v]) => [addDays(today, -Number(ago)), v] as [string, number]));
  // 山 1000人（9日前）、8日前に落ち始め（300人 ≤ 500人）。直近3日は 10人 → 入る
  const ok = hallCheckOf(m({ 9: 1000, 8: 300, 7: 100, 6: 50, 5: 30, 4: 20, 3: 10, 2: 10, 1: 10 }), today);
  assert.deepEqual(ok && { peak: ok.peak, fallDay: ok.fallDay, recentAvg: ok.recentAvg, recent: ok.recent }, { peak: 1000, fallDay: addDays(today, -8), recentAvg: 10, recent: [10, 10, 10] });
  // 直近3日の平均が山の5%（50人）を超えていれば入らない
  assert.equal(hallCheckOf(m({ 9: 1000, 8: 300, 3: 60, 2: 60, 1: 60 }), today), null);
  // 落ち始めてから7日たっていなければ入らない
  assert.equal(hallCheckOf(m({ [HALL_FALL_DAYS]: 1000, [HALL_FALL_DAYS - 1]: 300, 1: 1 }), today), null);
  // 落ち始めは、山の半分以下になった最初の日（記録のない日は0人）。山の次の日から3日は半分より上で、6日前に初めて半分以下 → まだ7日たっていない
  const slow = { 10: 1000, 9: 600, 8: 600, 7: 600, 6: 100, 5: 10, 4: 10, 3: 10, 2: 10, 1: 10 };
  assert.equal(hallCheckOf(m(slow), today), null);
  assert.equal(hallCheckOf(m(slow), addDays(today, 1))?.fallDay, addDays(today, -6), "落ち始めから7日たった次の日に入る");
  // 今日の分（取り込み途中）は見ない
  assert.equal(hallCheckOf(m({ 0: 5000, 9: 1000, 8: 300, 1: 1 }), today)?.peak, 1000);
  assert.equal(hallCheckOf(new Map(), today), null);
});

test("殿堂入り: 落ちた当たりだけを殿堂入りにし、当たりの印と育てる段階は残す。外れ・判断待ちのある当たり・戻して7日以内は入れない", () => {
  reset();
  const fell = add();
  fallen(fell, 9, 5);
  const fresh = add();
  fallen(fresh, 3, 5); // 落ち始めて3日
  const miss = add({ hit: false });
  fallen(miss, 9, 5);
  const waiting = add();
  fallen(waiting, 9, 5);
  db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, payload) VALUES (?, 'dev', 'pending', 'p', 'r', '{}')").run(waiting);
  const back = add();
  fallen(back, 9, 5);
  // 前の日に伸びている当たりは入れない（入れても、次の見回りで同じ数字のまま戻すことになる。PR #530 の ai-review の指摘）
  const surging = add();
  fallen(surging, 9, 2);
  db().prepare("UPDATE metrics SET visits = 40 WHERE project_id = ? AND day = ?").run(surging, addDays(today, -1));
  db().prepare("INSERT INTO events (at, project_id, actor, kind, message) VALUES (datetime('now', '-2 days'), ?, 'human', 'hall-return', '戻した')").run(back);
  assert.deepEqual(hallDue(today).map((d) => d.id), [fell]);
  assert.equal(runHallOfFame(today), 1);
  const p = getProject(fell)!;
  assert.equal(p.stage, "hall");
  assert.ok(p.hall_at);
  assert.equal(p.spread_hit, 1);
  assert.equal(p.growth_phase, 1);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'hall'").pluck().get(fell) as string, /殿堂入りにしました: 訪問の山は .* の1000人で/);
  for (const id of [fresh, miss, waiting, back, surging]) assert.equal(getProject(id)!.stage, "live");
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'hall'").pluck().get(fell) as string, /直近3日は 5・5・5人で1日平均5人/);
  // 2回目は何もしない
  assert.equal(runHallOfFame(today), 0);
});

test("殿堂入り: また伸びたら自動で集客に戻す。運営者は手で戻せる。殿堂入りでない案件は戻せない", () => {
  reset();
  const a = add();
  fallen(a, 9, 2);
  const b = add();
  fallen(b, 9, 2);
  runHallOfFame(today);
  assert.equal(getProject(a)!.stage, "hall");
  // 前の日に 40人（その前の7日の平均 2人の5倍以上・20人以上）
  db().prepare("UPDATE metrics SET visits = 40 WHERE project_id = ? AND day = ?").run(a, addDays(today, -1));
  reviveSurging(today);
  assert.equal(getProject(a)!.stage, "live");
  assert.equal(getProject(a)!.hall_at, null);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'hall-return'").pluck().get(a) as string, /殿堂入りの当たりが、前の日に訪問40人/);
  assert.equal(getProject(b)!.stage, "hall", "伸びていない作品はそのまま");
  // 戻したあとの7日は、もう一度殿堂入りにしない
  db().prepare("UPDATE metrics SET visits = 2 WHERE project_id = ? AND day = ?").run(a, addDays(today, -1));
  assert.equal(runHallOfFame(today), 0);
  // 手で戻す。当たりの印だけの作品も、育てる段階に戻す（PR #530 の ai-review の指摘）
  db().prepare("UPDATE projects SET growth_phase = 0 WHERE id = ?").run(b);
  leaveHall(b);
  assert.equal(getProject(b)!.stage, "live");
  assert.equal(getProject(b)!.growth_phase, 1);
  assert.throws(() => leaveHall(b), /殿堂入りの案件ではありません/);
});
