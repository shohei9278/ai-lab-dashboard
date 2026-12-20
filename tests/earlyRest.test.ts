import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { EARLY_REST_POST_VISITS, earlyRestReason, getProject, maybeAutoJudge } from "../src/lib/loop";

// 「広がる」で、判定の日より前でも、動画付きの X の投稿で伸びないと分かったら、早めに集客お休みにする（12/14 に運営者が決めた）
// #101 は動画付きの投稿1件で訪問78人（その後270人超）。ふだんの投稿は1件あたり0〜6人で、伸びない作品にも判定の日まで宣伝を続けていた

const add = (publishedDaysAgo = 2) => Number(db().prepare(
  `INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, public_slug)
   VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', datetime('now', '-${publishedDaysAgo} days'), 'p' || abs(random()))`,
).run().lastInsertRowid);
let code = 0;
const post = (pid: number, hoursAgo: number, visits: number, o: { media?: string; platform?: string; status?: string } = {}) =>
  db().prepare(`INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, visits, media) VALUES (?, ?, ?, '本文', ?, 'ai', datetime('now', ?), ?, ?)`)
    .run(pid, o.platform ?? "x", `er-${++code}`, o.status ?? "posted", `-${hoursAgo} hours`, visits, o.media ?? "video");
const metrics = (id: number, visits: number, plays = 0, shares = 0) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, date('now'), ?, ?, ?, 0, 'real', 1)").run(id, visits, plays, shares);
const stage = (id: number) => getProject(id)!.stage;

test("早めの撤退: 動画付きの X の投稿を2回出し、出してから1日たってもどれも訪問5人未満で、起点からの訪問も少なければ、判定の日より前でも撤退にする（12/20 からお休みでなく撤退。全自動でなければ撤退の判断を人に回す）", async () => {
  const id = add(2);
  post(id, 40, 2);
  post(id, 30, EARLY_REST_POST_VISITS - 1);
  metrics(id, 6, 2);
  assert.match(earlyRestReason(getProject(id)!) ?? "", /動画付きの X の投稿を2回出したが、1件あたりの訪問がいちばん多くても4人（5人未満）で、判定の起点からの訪問も6人だった/);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(stage(id), "deciding");
  assert.match(db().prepare("SELECT reason FROM approvals WHERE project_id = ? AND status = 'pending'").pluck().get(id) as string, /「広がる」の早めの判断/);
  assert.equal(getProject(id)!.spread_hit, null); // 外れとは数えない
});

test("早めのお休み: 次のときは見送る（判定の日まで待つ）", async () => {
  // 動画の投稿が1件だけ
  const one = add();
  post(one, 30, 1);
  metrics(one, 1);
  // 1件でも5人以上来た
  const good = add();
  post(good, 40, 1);
  post(good, 30, EARLY_REST_POST_VISITS);
  // 出してから1日たっていない投稿は数えない
  const fresh = add();
  post(fresh, 40, 0);
  post(fresh, 5, 0);
  // 文字だけの投稿・X 以外・下書きは数えない
  const other = add();
  post(other, 40, 0, { media: "none" });
  post(other, 40, 0, { platform: "threads" });
  post(other, 40, 0, { status: "draft" });
  post(other, 40, 0);
  // X 以外から人が来ている（起点からの訪問が判定に要る数以上）
  const elsewhere = add();
  post(elsewhere, 40, 0);
  post(elsewhere, 30, 1);
  metrics(elsewhere, 25, 3);
  // 当たりの数に届いた（シェア3件）。早めのお休みにはせず、判定の日を待たずに当たりとして判断へ回す（12/15 に運営者が決めた。テストでは AI のキーがないので、判断の途中で止まる）
  const shared = add();
  post(shared, 40, 0);
  post(shared, 30, 1);
  metrics(shared, 5, 1, 3);
  // 判定の起点（再開）より前の投稿は数えない
  const resumed = add(10);
  post(resumed, 100, 0);
  post(resumed, 90, 0);
  db().prepare("UPDATE projects SET resumed_at = datetime('now', '-2 days') WHERE id = ?").run(resumed);
  for (const id of [one, good, fresh, other, elsewhere, shared, resumed]) {
    assert.equal(earlyRestReason(getProject(id)!), null, `#${id}`);
    await maybeAutoJudge(id).catch(() => undefined);
    assert.equal(stage(id), "live", `#${id}`);
  }
  assert.equal(getProject(shared)!.spread_hit, 1);
  // 試しが開いている間も見送る
  const trial = add();
  post(trial, 40, 0);
  post(trial, 30, 0);
  const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES ('2026-12-14', 'm', '{}')").run().lastInsertRowid);
  db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'q', 'c', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, trial);
  assert.equal(await maybeAutoJudge(trial), false);
  assert.equal(stage(trial), "live");
});

test("早めのお休み: 判定の日を過ぎていれば、早めのお休みは見ず、ふだんの判定に回す。判定の起点が分からなければ見送る（PR #435 の ai-review の指摘）", async () => {
  // 判定の日（初めの値は公開から3日）を過ぎた作品は、条件がそろっていても早めのお休みにしない
  const past = add(5);
  post(past, 40, 0);
  post(past, 30, 1);
  metrics(past, 3, 1);
  await maybeAutoJudge(past);
  assert.doesNotMatch(getProject(past)!.hold_reason ?? "", /早めの判断/);
  // 公開・判断・再開の日時が分からない作品は見送る（どの投稿が起点のあとか分からない）
  const unknown = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, public_slug) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', 'p' || abs(random()))",
  ).run().lastInsertRowid);
  post(unknown, 40, 0);
  post(unknown, 30, 0);
  assert.equal(earlyRestReason(getProject(unknown)!), null);
});
