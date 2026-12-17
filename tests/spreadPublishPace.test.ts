import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { fromDbTime, toDbTime } from "../src/lib/publishSchedule";
import { PUBLISH_SLOT_WAIT, SPREAD_PUBLISH_EVERY_DAYS, getProject, jstToday, publishScheduledDue, schedulePublish, slotOriginalReason, slotTime, spreadPublishSlot } from "../src/lib/loop";

// 「広がる」の初めての公開は2日に1件（12/17 に運営者が決めた）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "sns_posts", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const jst = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+09:00`);
const add = (o: { aim?: string; publishedAt?: number; stage?: string; reason?: string } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', ?, ?)")
    .run(o.reason ?? "r", o.stage ?? (o.publishedAt ? "live" : "lp"), o.aim ?? "spread", o.publishedAt ? toDbTime(o.publishedAt) : null).lastInsertRowid);
const lastEvent = (id: number, kind: string) => db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = ? ORDER BY id DESC").pluck().get(id, kind) as string | undefined;

test("「広がる」の初めての公開: 前の夜に出していたら次の夜は出さず、出してよい日の同じ時刻に回す。その日になったら出す", async () => {
  reset();
  const today = jstToday();
  const prev = add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const b = add();
  schedulePublish(b, jst(today, "19:00"), "ai", "夜の宣伝が効く");
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 0);
  const p = getProject(b)!;
  assert.equal(p.stage, "lp");
  assert.equal(p.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  assert.match(p.publish_at_reason ?? "", new RegExp(`^${PUBLISH_SLOT_WAIT}「広がる」の初めての公開は2日に1件のため（前の公開: #${prev} の .*）｜元の予約: 夜の宣伝が効く$`));
  assert.match(lastEvent(b, "publish-time") ?? "", /「広がる」の初めての公開は2日に1件のため（前の公開: .*）、.*19:00に回しました/);
  // 回した時刻のまま待ち、AI に聞き直さない
  assert.equal(await publishScheduledDue(jst(today, "19:30")), 0);
  assert.equal(getProject(b)!.publish_at, p.publish_at);
  // 出してよい日（前の公開の2日後）の時刻になったら出す
  assert.equal(await publishScheduledDue(jst(addDays(today, 1), "19:05")), 1);
  assert.equal(getProject(b)!.stage, "live");
  assert.match(lastEvent(b, "publish-scheduled") ?? "", /公開の枠が空いた時刻になったので/);
});

test("「広がる」の初めての公開: 運営者が時刻を決めた予約・ほかのねらい・差し替えは止めない", async () => {
  reset();
  const today = jstToday();
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const human = add();
  schedulePublish(human, jst(today, "19:00"), "human", null);
  const useful = add({ aim: "useful" });
  schedulePublish(useful, jst(today, "19:00"), "ai", "r");
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 2);
  assert.equal(getProject(human)!.stage, "live");
  assert.equal(getProject(useful)!.stage, "live");
  // 公開したことのある作品（差し替えなど）は数えない
  const again = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  assert.deepEqual(spreadPublishSlot(again, jst(today, "19:05")).ok, false); // 数え方そのものは同じ。止めるかは publishScheduledDue が初めての公開だけで決める
  db().prepare("UPDATE projects SET stage = 'lp' WHERE id = ?").run(again);
  schedulePublish(again, jst(today, "19:00"), "ai", "r");
  assert.equal(await publishScheduledDue(jst(today, "19:10")), 1);
});

test("「広がる」の初めての公開: 先に枠を待っている予約を追い越さない。枠待ちが2件以上なら、先に待っている予約から1日1件で出す（PR #471 の ai-review の指摘）", async () => {
  reset();
  const today = jstToday();
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const first = add();
  const second = add();
  schedulePublish(first, jst(today, "19:00"), "ai", "一つ目");
  schedulePublish(second, jst(today, "20:00"), "ai", "二つ目");
  // 前の夜に出しているので、今夜はどちらも出さない。二つ目は一つ目のあとに並ぶ
  assert.equal(await publishScheduledDue(jst(today, "20:05")), 0);
  assert.equal(getProject(first)!.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  // 二つ目は、先に枠を待っている一つ目の1分あとに並ぶ（追い越さない）
  assert.equal(getProject(second)!.publish_at, toDbTime(jst(addDays(today, 1), "19:00") + 60_000));
  assert.match(lastEvent(second, "publish-time") ?? "", /先に枠を待っている予約のあとに並べた/);
  // 次の夜: 枠待ちが2件たまっているので1日1件。先に待っていた一つ目を出し、二つ目は回す
  assert.equal(await publishScheduledDue(jst(addDays(today, 1), "20:05")), 1);
  assert.equal(getProject(first)!.stage, "live");
  assert.equal(getProject(second)!.stage, "lp");
  // 回し直しても、枠待ちの説明は積み重ならず、元の予約の理由が残る
  const r = getProject(second)!.publish_at_reason ?? "";
  assert.equal(r.split(PUBLISH_SLOT_WAIT).length, 2);
  assert.match(r, /｜元の予約: 二つ目$/);
  assert.equal(slotOriginalReason(r), "二つ目");
  assert.equal(slotOriginalReason("ふつうの理由"), "ふつうの理由");
});

test("「広がる」の初めての公開: 時刻の回し方と、間隔の日数", () => {
  reset();
  const today = jstToday();
  assert.equal(SPREAD_PUBLISH_EVERY_DAYS, 2);
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const b = add();
  const r = spreadPublishSlot(b, jst(today, "19:05"));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.day, addDays(today, 1));
  // 同じ時刻のまま日を進める。夜の外なら、その日の18時
  assert.equal(slotTime(jst(today, "19:00"), addDays(today, 2)), jst(addDays(today, 2), "19:00"));
  assert.equal(slotTime(jst(today, "12:00"), addDays(today, 2)), jst(addDays(today, 2), "18:00"));
  assert.equal(fromDbTime(toDbTime(jst(today, "19:00"))), jst(today, "19:00"));
});
