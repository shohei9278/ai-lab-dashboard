import "./setup";
import { saveSettings as setPromoSettings } from "../src/lib/db";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { promoNews, surgeOf } from "../src/lib/promoNews";

// このファイルは、公開のあとの宣伝（計画・新しい話・眠っている作品の枠・更新のお知らせ）の決まりを確かめる。宣伝を公開したときだけにする設定（12/24 から初めはオン）は外して確かめる
setPromoSettings({ promoLaunchOnly: false });

// 宣伝は、新作を公開した日と、新しい話（大きめの更新・人が急に増えた）があるときだけ

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const add = (publishedAgoH: number | null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', ?)")
  .run(publishedAgoH === null ? null : utc(NOW - publishedAgoH * 3_600_000)).lastInsertRowid);
const NOW = Date.parse("2026-12-22T12:00:00+09:00");
const today = "2026-12-22";

test("宣伝の新しい話: 公開から24時間は新作の日。過ぎたら話がない", () => {
  reset();
  assert.equal(promoNews(add(3), NOW)?.kind, "launch");
  assert.equal(promoNews(add(23.9), NOW)?.kind, "launch");
  assert.equal(promoNews(add(25), NOW), null);
  assert.equal(promoNews(add(null), NOW), null);
});

test("宣伝の新しい話: 大きめの更新を出してから24時間", () => {
  reset();
  const id = add(24 * 10);
  db().prepare("INSERT INTO events (at, project_id, actor, kind, message) VALUES (?, ?, 'system', 'hit-update-published', 'x')").run(utc(NOW - 5 * 3_600_000), id);
  assert.equal(promoNews(id, NOW)?.kind, "update");
  assert.equal(promoNews(id, NOW + 20 * 3_600_000), null);
});

test("宣伝の新しい話: 今日か昨日の訪問が、その前の3日の平均の2倍以上で30人以上なら、人が急に増えた", () => {
  const v = (m: Record<string, number>) => (d: string) => m[d] ?? 0;
  const y = addDays(today, -1);
  const before = (n: number) => ({ [addDays(y, -1)]: n, [addDays(y, -2)]: n, [addDays(y, -3)]: n });
  assert.deepEqual(surgeOf(v({ ...before(20), [y]: 40 }), today), { day: y, v: 40, base: 20 });
  assert.equal(surgeOf(v({ ...before(20), [y]: 39 }), today), null, "2倍に届かない");
  assert.equal(surgeOf(v({ ...before(5), [y]: 20 }), today), null, "30人に届かない");
  assert.equal(surgeOf(v({ ...before(10), [today]: 35 }), today)?.day, today);
  // 今日は、今日の前の3日の平均と比べる（0・20・20・29・40 と増え続けているだけなら、急に増えたとしない。PR #514 の ai-review の指摘）
  const rising = { [addDays(today, -4)]: 0, [addDays(today, -3)]: 20, [addDays(today, -2)]: 20, [y]: 29, [today]: 40 };
  assert.equal(surgeOf(v(rising), today), null);
  reset();
  const id = add(24 * 10);
  for (const [d, n] of Object.entries({ ...before(15), [y]: 120 })) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(id, d, n);
  assert.equal(promoNews(id, NOW)?.kind, "surge");
  assert.match(promoNews(id, NOW)!.why, /人が急に増えた（12-21 に訪問120人/);
  // 比べる3日に、公開した日かその前の日が入るときは、急に増えたとしない（公開の前は0で、公開した日は数時間しかないため。12/23 の #107）
  assert.equal(surgeOf(v({ [addDays(y, -1)]: 60, [y]: 63 }), today, addDays(y, -1)), null, "公開2日目");
  assert.equal(surgeOf(v({ [addDays(y, -1)]: 60, [y]: 63 }), today)?.day, y, "公開した日を渡さなければ、前のとおり急に増えたとする");
  assert.equal(surgeOf(v({ ...before(15), [y]: 120 }), today, addDays(y, -3))?.day, undefined, "3日前が公開した日");
  assert.equal(surgeOf(v({ ...before(15), [y]: 120 }), today, addDays(y, -4))?.day, y, "公開した日の次の日から3日たてば見る");
  const fresh = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', ?)").run(utc(NOW - 40 * 3_600_000)).lastInsertRowid);
  for (const [d, n] of Object.entries({ [addDays(y, -1)]: 60, [y]: 63 })) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(fresh, d, n);
  assert.equal(promoNews(fresh, NOW), null, "公開から40時間・2日目の63人は、急に増えたとしない");
  // 試しの数字（simulated）は数えない
  const sim = add(24 * 10);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, 500, 0, 0, 0, 'simulated', 1)").run(sim, y);
  assert.equal(promoNews(sim, NOW), null);
});

test("宣伝の新しい話: 朝の計画の宣伝の予定も、出す時刻に新しい話がなければ見送る（眠っている作品の枠の宣伝は止めない）", async () => {
  const { runTask } = await import("../src/lib/plan");
  const { DORMANT_REASON } = await import("../src/lib/dormant");
  const { NO_NEWS } = await import("../src/lib/promoNews");
  reset();
  const old = add(24 * 10);
  const task = (reason: string | null) => ({ id: 1, plan_id: 1, kind: "promo", platform: "threads", project_id: old, angle: "遊び方", reason, status: "pending", at_time: "19:00" }) as unknown as Parameters<typeof runTask>[0];
  assert.deepEqual(await runTask(task("夜に出す")), { status: "skipped", result: NO_NEWS });
  // 眠っている作品の枠の宣伝は、この決まりでは止めない（ほかの決まりで見送られることはある）
  assert.notEqual((await runTask(task(`${DORMANT_REASON}（週2回）`))).result, NO_NEWS);
});
