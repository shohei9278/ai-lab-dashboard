import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { SPREAD_CUTOFF_HOUR, SPREAD_PUBLISH_HOUR, spreadPublishAt, spreadTimeOnDay, toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_FELL, NEXT_WORK_HOLD, PUBLISH_SLOT_WAIT, decide, decidePublishTime, expectedPublishes, getProject, jstToday, nextWorkHoldAt, publishScheduledDue, schedulePublish, slotPriority, spreadPublishSlot } from "../src/lib/loop";

// 「広がる」の初めての公開は、毎日19時にそろえる（12/23 に運営者が決めた）。17時までに決まったものはその日、それより後は次の日

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "sns_posts", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const jst = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+09:00`);
const add = (o: { aim?: string; publishedAt?: number; reason?: string } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', ?, ?)")
    .run(o.reason ?? "r", o.publishedAt ? "live" : "lp", o.aim ?? "spread", o.publishedAt ? toDbTime(o.publishedAt) : null).lastInsertRowid);

test("19時にそろえる: 17時より前に決まればその日の19時、17時からあとは次の日の19時", () => {
  assert.equal(SPREAD_PUBLISH_HOUR, 19);
  assert.equal(SPREAD_CUTOFF_HOUR, 17);
  const d = "2026-12-23";
  assert.equal(spreadPublishAt(jst(d, "00:10")), jst(d, "19:00"));
  assert.equal(spreadPublishAt(jst(d, "16:59")), jst(d, "19:00"));
  assert.equal(spreadPublishAt(jst(d, "17:00")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadPublishAt(jst(d, "18:30")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadPublishAt(jst(d, "23:50")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadTimeOnDay(jst(d, "23:50")), jst(d, "19:00"));
  // 当たりの次の作品の7日目も19時（22時を過ぎた時刻から数えても8日目にしない）
  assert.equal(nextWorkHoldAt(jst(d, "22:30")), jst(addDays(d, 7), "19:00"));
  assert.equal(nextWorkHoldAt(jst(d, "09:00")), jst(addDays(d, 7), "19:00"));
});

test("19時にそろえる: 「広がる」の初めての公開を承認して時刻を任せたら、AI に聞かずに19時に予約する。ほかのねらいは今までどおり AI が決める", async () => {
  reset();
  const id = add();
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(id).lastInsertRowid);
  let asked = 0;
  const ask = (async () => { asked++; return { when: "now", why: "x" }; }) as unknown as Parameters<typeof decidePublishTime>[1];
  const before = Date.now();
  await decide(ap, "approve", undefined, { publishAt: "ai", publishAsk: ask });
  const p = getProject(id)!;
  assert.equal(asked, 0, "AI に時刻を聞かない");
  assert.equal(p.stage, "lp");
  assert.equal(p.publish_at_by, "human-ai");
  assert.equal(p.publish_at, toDbTime(spreadPublishAt(before)));
  assert.match(p.publish_at_reason ?? "", /毎日19時にそろえる/);
  // ほかのねらいは、AI に聞く
  const useful = add({ aim: "useful" });
  const ap2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(useful).lastInsertRowid);
  const tomorrow = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() + 86_400_000));
  const ask2 = (async () => { asked++; return { when: `${tomorrow} 20:30`, why: "夜" }; }) as unknown as Parameters<typeof decidePublishTime>[1];
  await decide(ap2, "approve", undefined, { publishAt: "ai", publishAsk: ask2 });
  assert.equal(asked, 1);
  assert.equal(getProject(useful)!.publish_at, toDbTime(jst(tomorrow, "20:30")));
});

test("19時にそろえる: 同じ19時に重なったら、元が落ち始めた次の作品が先に枠を使い、ふつうの作品は次の日に回る。枠待ちの列にも並ばない", async () => {
  reset();
  const today = jstToday();
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const parent = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  // ふつうの作品は、先に今日の19時の枠を待っていた
  const normal = add();
  schedulePublish(normal, jst(today, "19:00"), "human-ai", `${PUBLISH_SLOT_WAIT}「広がる」の初めての公開は1日に1件のため｜元の予約: r`);
  const fell = add({ reason: `#${parent} のシリーズ。納豆` });
  schedulePublish(fell, jst(today, "19:00"), "ai", `${NEXT_WORK_FELL}元の作品 #${parent} が落ち始めた`);
  assert.deepEqual([slotPriority(getProject(fell)!.publish_at_reason), slotPriority(getProject(normal)!.publish_at_reason), slotPriority(`${NEXT_WORK_HOLD}x`)], [0, 2, 1]);
  // 落ち始めた次の作品は、ふつうの作品の枠待ちに並ばない
  assert.equal(spreadPublishSlot(fell, jst(today, "19:05")).ok, true);
  // 見込みの計算も、見回りと同じ順
  assert.deepEqual(expectedPublishes().map((x) => [x.id, x.at]), [[fell, jst(today, "19:00")], [normal, jst(addDays(today, 1), "19:00")]]);
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 1);
  assert.equal(getProject(fell)!.stage, "live");
  assert.equal(getProject(normal)!.stage, "lp");
  assert.equal(getProject(normal)!.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  assert.equal(await publishScheduledDue(jst(addDays(today, 1), "19:05")), 1);
  assert.equal(getProject(normal)!.stage, "live");
});
