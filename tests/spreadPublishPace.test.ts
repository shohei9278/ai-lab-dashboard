import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { publishesMovedFrom, scheduledPublishesOn } from "../src/lib/plan";
import { addDays } from "../src/lib/dayContext";
import { fromDbTime, toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_FELL, NEXT_WORK_HOLD, PUBLISH_SLOT_WAIT, SPREAD_PUBLISH_EVERY_DAYS, expectedPublishes, getProject, slotAtDecide, jstToday, publishScheduledDue, schedulePublish, slotOriginalReason, slotTime, spreadPublishSlot } from "../src/lib/loop";

// 公開の時刻・枠を見るテスト。公開の前の動画の確かめは、videoBeforePublish.test.ts で見る（12/29）
saveSettings({ videoBeforePublish: false });

// 「広がる」の初めての公開は1日に1件（12/17 に2日に1件にし、その後1日1件にした）
// 前の公開は「今日の朝」に置く（同じ日の夜には出さず、次の日に回る）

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
  const prev = add({ publishedAt: jst(today, "09:00") });
  const b = add();
  schedulePublish(b, jst(today, "19:00"), "ai", "夜の宣伝が効く");
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 0);
  const p = getProject(b)!;
  assert.equal(p.stage, "lp");
  assert.equal(p.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  assert.match(p.publish_at_reason ?? "", new RegExp(`^${PUBLISH_SLOT_WAIT}「広がる」の初めての公開は1日に1件のため（前の公開: #${prev} の .*）｜元の予約: 夜の宣伝が効く$`));
  assert.match(lastEvent(b, "publish-time") ?? "", /「広がる」の初めての公開は1日に1件のため（前の公開: .*）、.*19:00に回しました/);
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
  add({ publishedAt: jst(today, "09:00") });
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
  add({ publishedAt: jst(today, "09:00") });
  const first = add();
  const second = add();
  schedulePublish(first, jst(today, "19:00"), "ai", "一つ目");
  schedulePublish(second, jst(today, "20:00"), "ai", "二つ目");
  // 前の夜に出しているので、今夜はどちらも出さない。二つ目は一つ目のあとに並ぶ
  assert.equal(await publishScheduledDue(jst(today, "20:05")), 0);
  assert.equal(getProject(first)!.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  // 二つ目は、先に枠を待っている一つ目を追い越さない（一つ目が明日の19時を使うので、あさっての19時に並ぶ。12/23 に19時にそろえた）
  assert.equal(getProject(second)!.publish_at, toDbTime(jst(addDays(today, 2), "19:00")));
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
  assert.equal(SPREAD_PUBLISH_EVERY_DAYS, 1);
  add({ publishedAt: jst(today, "09:00") });
  const b = add();
  const r = spreadPublishSlot(b, jst(today, "19:05"));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.day, addDays(today, 1));
  // 回した日の19時（予約していた時刻によらない。12/23 に19時にそろえた）
  assert.equal(slotTime(jst(today, "19:00"), addDays(today, 2)), jst(addDays(today, 2), "19:00"));
  assert.equal(slotTime(jst(today, "12:00"), addDays(today, 2)), jst(addDays(today, 2), "19:00"));
  assert.equal(slotTime(jst(today, "21:30"), addDays(today, 2)), jst(addDays(today, 2), "19:00"));
  assert.equal(fromDbTime(toDbTime(jst(today, "19:00"))), jst(today, "19:00"));
});

test("「広がる」の初めての公開: AI が時刻を決めた時点で枠を当て、予約の画面に本当の公開日を出す（12/18 に運営者が決めた。#103 は「12/18 20:00」と出たまま、20時に12/19へ回されるところだった）", async () => {
  reset();
  const today = jstToday();
  const prev = add({ publishedAt: jst(today, "09:00") });
  // 枠に入らない日なら、出してよい日の19時にずらし、枠待ちの印と元の理由を残す
  const b = add();
  const moved = slotAtDecide(getProject(b)!, jst(today, "20:00"), "夜の宣伝が効く");
  assert.equal(moved.at, jst(addDays(today, 1), "19:00"));
  assert.match(moved.reason ?? "", new RegExp(`^${PUBLISH_SLOT_WAIT}「広がる」の初めての公開は1日に1件のため（前の公開: #${prev} の .*）｜元の予約: 夜の宣伝が効く$`));
  assert.ok(moved.why);
  // 枠に入る日・ほかのねらい・公開したことのある作品は、そのまま
  assert.deepEqual(slotAtDecide(getProject(b)!, jst(addDays(today, 1), "20:00"), "r"), { at: jst(addDays(today, 1), "20:00"), reason: "r", why: null });
  const useful = add({ aim: "useful" });
  assert.deepEqual(slotAtDecide(getProject(useful)!, jst(today, "20:00"), "r"), { at: jst(today, "20:00"), reason: "r", why: null });
  assert.deepEqual(slotAtDecide({ ...getProject(b)!, published_at: "2026-01-01 00:00:00" }, jst(today, "20:00"), "r").why, null);
});

test("「広がる」の初めての公開: 元の作品が落ち始めて時刻を決めたときも、その場で枠を当てる（見回りの時刻を待たない）", async () => {
  reset();
  const today = jstToday();
  const noon = jst(today, "12:00");
  add({ publishedAt: jst(today, "09:00") });
  const parent = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  const visit = (day: string, v: number) => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(parent, day, v);
  visit(addDays(today, -3), 1000);
  visit(addDays(today, -1), 300);
  const next = add({ reason: `#${parent} のシリーズ。納豆` });
  schedulePublish(next, noon + 7 * 86_400_000, "ai", `${NEXT_WORK_HOLD}元の作品 #${parent} がまだ落ち始めていないので`);
  // 落ち始めたので今日の19時にする（17時より前。AI に聞かない）が、前の夜に出しているので、その場で明日の19時にする
  assert.equal(await publishScheduledDue(noon), 0);
  const p = getProject(next)!;
  assert.equal(p.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
  assert.match(p.publish_at_reason ?? "", new RegExp(`^${PUBLISH_SLOT_WAIT}.*｜元の予約: ${NEXT_WORK_FELL}元の作品 #${parent} が落ち始めた`));
  assert.match(lastEvent(next, "publish-time") ?? "", /元の作品 #\d+ が落ち始めたので、.*19:00を選びましたが、「広がる」の初めての公開は1日に1件のため.*、.*19:00にしました/);
  // 今夜の見回りでは出さず、明日の19時に出す（元の作品の落ち方の教訓も書こうとする）
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 0);
  assert.equal(getProject(next)!.publish_at, p.publish_at);
  assert.equal(await publishScheduledDue(jst(addDays(today, 1), "19:05")), 1);
  assert.equal(getProject(next)!.stage, "live");
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind IN ('lesson', 'lesson-error')").get(parent));
});

test("朝会に渡す公開の予定は、1日に1件の枠を当てた見込みの時刻で渡す（12/18 に運営者が決めた。#103 は予約の「今日20:00」のまま計画に入っていた）", () => {
  reset();
  const today = jstToday();
  const tomorrow = addDays(today, 1);
  add({ publishedAt: jst(today, "09:00") });
  // AI が時刻を決めた今日20時の予約: 前の夜に出しているので、明日19時に回る見込み
  const a = add();
  schedulePublish(a, jst(today, "20:00"), "ai", "夜の宣伝が効く");
  // 運営者が時刻を決めた予約は、そのまま今日に出る
  const human = add({ aim: "useful" });
  schedulePublish(human, jst(today, "19:00"), "human", null);
  // 明日19時の AI の予約: 先に枠を待っている a（明日19時）を追い越さず、a が出たのでその次の日（あさって）の19時に回る見込み（見回りと同じ決まり）
  const b = add();
  schedulePublish(b, jst(tomorrow, "19:00"), "human-ai", "r");
  const ex = expectedPublishes();
  assert.deepEqual(ex.map((x) => [x.id, x.at]), [[human, jst(today, "19:00")], [a, jst(tomorrow, "19:00")], [b, jst(addDays(today, 2), "19:00")]]);
  assert.deepEqual(scheduledPublishesOn(today).map((x) => x.at), [jst(today, "19:00")]);
  assert.match(publishesMovedFrom(today)[0], new RegExp(`^#${a} 遊び（予約は.*20:00だが、「広がる」の初めての公開は1日に1件のため.*、.*19:00に回る見込み。今日は出ない）$`));
  const t1 = scheduledPublishesOn(tomorrow);
  assert.deepEqual(t1.map((x) => x.at), [jst(tomorrow, "19:00")]);
  assert.match(t1[0].label, new RegExp(`^19:00 #${a} 遊び（予約は.*20:00だが、.*ここに回る見込み）$`));
  assert.deepEqual(publishesMovedFrom(tomorrow).length, 1);
  // 予約は書き換えない（読むだけ）
  assert.equal(getProject(a)!.publish_at, toDbTime(jst(today, "20:00")));
});

test("朝会に渡す公開の予定: 回した先より前に、運営者が時刻を決めた「広がる」の初めての公開があれば、そちらが先に枠を使う（PR #479 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  add({ publishedAt: jst(today, "09:00") });
  const ai = add();
  schedulePublish(ai, jst(today, "20:00"), "ai", "r");
  const human = add();
  schedulePublish(human, jst(addDays(today, 1), "19:00"), "human", null);
  // AI の予約は明日19時に回るが、同じ明日19時の運営者の予約が先に出て枠を使うので、その次の日の19時に回る見込み
  assert.deepEqual(expectedPublishes().map((x) => [x.id, x.at]), [[human, jst(addDays(today, 1), "19:00")], [ai, jst(addDays(today, 2), "19:00")]]);
  assert.match(publishesMovedFrom(today)[0], /今日は出ない/);
  assert.deepEqual(scheduledPublishesOn(addDays(today, 1)).map((x) => x.at), [jst(addDays(today, 1), "19:00")]);
});
