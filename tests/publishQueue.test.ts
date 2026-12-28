import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_FELL, getProject, jstToday, movePublish, publishQueue, rebalancePublishSlots, schedulePublish, swapPublish } from "../src/lib/loop";

// 公開の予定の並びを、運営者が変える（12/29 に運営者が決めた）。並びを変えた予約は、運営者が決めた予約として固定する

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "sns_posts", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const jst = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+09:00`);
const add = (o: { publishedAt?: number; reason?: string; aim?: string } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', ?, ?)")
    .run(o.reason ?? "r", o.publishedAt ? "live" : "lp", o.aim ?? "spread", o.publishedAt ? toDbTime(o.publishedAt) : null).lastInsertRowid);
const ids = (now: number) => publishQueue(now).map((x) => [x.id, x.at, x.fixed]);

// #127（元が落ち始めた次の作品）・#123（運営者の予約）・#126（時刻を任せた予約）と同じ形
function setup() {
  reset();
  const today = jstToday();
  const d1 = addDays(today, 1), d2 = addDays(today, 2), d3 = addDays(today, 3);
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const parent = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  const fell = add({ reason: `#${parent} のシリーズ` });
  schedulePublish(fell, jst(d1, "19:00"), "ai", `${NEXT_WORK_FELL}元の作品 #${parent} が落ち始めた`);
  const human = add();
  schedulePublish(human, jst(d2, "19:00"), "human", null);
  const normal = add();
  schedulePublish(normal, jst(d1, "19:00"), "human-ai", "「広がる」の初めての公開は毎日19時にそろえる");
  const now = jst(today, "00:30");
  rebalancePublishSlots(now);
  return { today, d1, d2, d3, fell, human, normal, now };
}

test("公開の予定: 実際に出る見込みの順に並び、運営者が決めた予約かどうかが分かる", () => {
  const { d1, d2, d3, fell, human, normal, now } = setup();
  assert.deepEqual(ids(now), [[fell, jst(d1, "19:00"), false], [human, jst(d2, "19:00"), true], [normal, jst(d3, "19:00"), false]]);
  // その日の19時がまだ先か（画面の入れ替えボタンに使う。過ぎた日とは「広がる」どうしで入れ替えられない。手元のレビューの指摘）
  assert.deepEqual(publishQueue(now).map((x) => x.open19), [true, true, true]);
  assert.deepEqual(publishQueue(jst(d1, "18:59")).map((x) => [x.id, x.open19]), [[fell, true], [human, true], [normal, true]]);
  assert.deepEqual(publishQueue(jst(d2, "19:30")).filter((x) => x.at > jst(d2, "19:30")).map((x) => [x.id, x.open19]), [[normal, true]]);
});

test("1つ前へ・1つ後へ: となりと出る日を入れ替え、どちらも運営者が決めた予約として固定する。見回りが元に戻さない", () => {
  const { d1, d2, d3, fell, human, normal, now } = setup();
  // 時刻を任せた作品（d3）を1つ前へ → 運営者の予約（d2）と入れ替わる
  assert.deepEqual(swapPublish(normal, "earlier", human, now), { other: human });
  assert.deepEqual(ids(now), [[fell, jst(d1, "19:00"), false], [normal, jst(d2, "19:00"), true], [human, jst(d3, "19:00"), true]]);
  // さらに1つ前へ → 元が落ち始めた次の作品（d1）と入れ替わる。見回りの「落ち始めた次の作品を先に」でも戻らない
  swapPublish(normal, "earlier", fell, now);
  assert.equal(rebalancePublishSlots(now), 0);
  assert.deepEqual(ids(now), [[normal, jst(d1, "19:00"), true], [fell, jst(d2, "19:00"), true], [human, jst(d3, "19:00"), true]]);
  assert.equal(getProject(normal)!.publish_at_by, "human");
  assert.match(getProject(fell)!.publish_at_reason ?? "", new RegExp(`運営者が #${normal} と公開の日を入れ替えた`));
  const ev = db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'publish-scheduled' ORDER BY id DESC LIMIT 1").pluck().get(normal) as string;
  assert.match(ev, /運営者が決めた予約として固定/);
  // 端では動かせない
  assert.throws(() => swapPublish(normal, "earlier", 0, now), /これより前の予約はありません/);
  assert.throws(() => swapPublish(human, "later", 0, now), /これより後の予約はありません/);
});

test("日付を選ぶ: その日の19時に動かして固定する。AI の予約が重なれば後ろへ回り、運営者の予約が重なれば断る", () => {
  const { today, d1, d2, d3, fell, human, normal, now } = setup();
  // 時刻を任せた作品（d3）を d1 へ → 元が落ち始めた次の作品（AI の予約）は後ろへ回る（d2 は運営者の予約なので d3）
  assert.deepEqual(movePublish(normal, d1, now), { at: jst(d1, "19:00") });
  assert.deepEqual(ids(now), [[normal, jst(d1, "19:00"), true], [human, jst(d2, "19:00"), true], [fell, jst(d3, "19:00"), false]]);
  assert.equal(getProject(fell)!.publish_at, toDbTime(jst(d3, "19:00")), "見回りを待たずに、AI の予約を回す");
  // 運営者の予約がある日へは動かさない（2本出てしまう）
  assert.throws(() => movePublish(fell, d2, now), new RegExp(`は #${human} を運営者が予約しています`));
  assert.throws(() => movePublish(normal, d2, now), new RegExp(`は #${human} を運営者が予約しています`));
  // 読めない日付・過ぎた日・先すぎる日は断る
  assert.throws(() => movePublish(normal, "12/31", now), /日付が読めません/);
  assert.throws(() => movePublish(normal, addDays(today, -1), now), /過ぎています/);
  assert.throws(() => movePublish(normal, addDays(today, 400), now), /日以内にしてください/);
  // 公開の時刻を過ぎて、見回りが出すのを待っている予約は動かさない（一覧からも外れている）
  assert.throws(() => movePublish(normal, d3, jst(d1, "19:05")), /これから公開する予約ではありません/);
});

test("入れ替えは同じ種類の予約どうし: ほかのねらいの予約を飛ばし、「広がる」が19時以外の時刻で固定されない（手元のレビューの指摘）", () => {
  const { d1, d2, d3, fell, human, normal, now } = setup();
  // 役に立つ道具（ほかのねらい）の予約が、d2 の10時に入っている
  const useful = add({ aim: "useful" });
  schedulePublish(useful, jst(d2, "10:00"), "human", null);
  // 並びは見込みの順で、ほかのねらいも混ざる
  assert.deepEqual(publishQueue(now).map((x) => [x.id, x.spread]), [[fell, true], [useful, false], [human, true], [normal, true]]);
  // 運営者の予約（d2 19時）を1つ前へ → ほかのねらいを飛ばして、元が落ち始めた次の作品（d1 19時）と入れ替わる
  assert.deepEqual(swapPublish(human, "earlier", fell, now), { other: fell });
  assert.equal(getProject(human)!.publish_at, toDbTime(jst(d1, "19:00")));
  assert.equal(getProject(fell)!.publish_at, toDbTime(jst(d2, "19:00")));
  // ほかのねらいは、ほかのねらいどうしでしか入れ替えない（となりがない）
  assert.throws(() => swapPublish(useful, "earlier", 0, now), /これより前の予約はありません/);
  assert.throws(() => swapPublish(useful, "later", 0, now), /これより後の予約はありません/);
  // 「広がる」の予約は、どれも19時のまま
  for (const id of [fell, human, normal]) assert.match(getProject(id)!.publish_at!, / 10:00:00$/);
  assert.equal(getProject(normal)!.publish_at, toDbTime(jst(d3, "19:00")));
});

test("入れ替えた先で、ほかの運営者の予約と同じ日になるなら断って、書き換えを戻す", () => {
  const { d2, human, normal, now } = setup();
  // 運営者の予約が同じ d2 にもう1件ある（前からの重なり）
  const extra = add();
  schedulePublish(extra, jst(d2, "19:00"), "human", null);
  const before = [getProject(normal)!.publish_at, getProject(human)!.publish_at];
  assert.throws(() => swapPublish(normal, "earlier", extra, now), /を運営者が予約しています/);
  assert.deepEqual([getProject(normal)!.publish_at, getProject(human)!.publish_at], before, "書き換えは戻る");
});

test("重なりの確かめは、時刻を過ぎて見回りが出すのを待っている運営者の予約も見る（手元のレビューの指摘）", () => {
  const { today, normal } = setup();
  // 今日の15時に運営者が決めた予約が、承認待ちなどでまだ出ていない
  const waiting = add();
  schedulePublish(waiting, jst(today, "15:00"), "human", null);
  // 16時に、ほかの作品を今日の19時へ動かそうとすると断る
  assert.throws(() => movePublish(normal, today, jst(today, "16:00")), new RegExp(`は #${waiting} を運営者が予約しています`));
});

test("画面で見ていたとなりと違えば断る。同じ時刻のとなりとは入れ替えない（手元のレビューの指摘）", () => {
  const { d1, fell, human, normal, now } = setup();
  // 画面では #normal のとなりが #fell に見えていたが、今は #human
  assert.throws(() => swapPublish(normal, "earlier", fell, now), /公開の予定が変わりました/);
  // 入口は、相手の予約がない・数でないときは断る
  const src = readFileSync(new URL("../src/app/api/loop/route.ts", import.meta.url), "utf8");
  assert.match(src, /typeof body\.other !== "number" \|\| !Number\.isSafeInteger\(body\.other\) \|\| body\.other <= 0\) throw new Error\("入れ替える相手の予約が分かりません/);
  assert.equal(getProject(normal)!.publish_at_by, "human-ai", "断ったら書き換えない");
  assert.deepEqual(swapPublish(normal, "earlier", human, now), { other: human });
  // ほかのねらいの予約が同じ時刻に2件
  const u1 = add({ aim: "useful" }), u2 = add({ aim: "useful" });
  schedulePublish(u1, jst(d1, "20:30"), "ai", "AI が決めた");
  schedulePublish(u2, jst(d1, "20:30"), "ai", "AI が決めた");
  assert.throws(() => swapPublish(u2, "earlier", u1, now), /同じ日なので/);
  assert.equal(getProject(u1)!.publish_at_by, "ai");
});

test("「広がる」どうしの入れ替えは、相手の日の19時にそろえる。予約の時刻を過ぎた予約は一覧にも操作にも出さない（手元のレビューの指摘）", () => {
  const { today, d1, d2, fell, human, now } = setup();
  // 運営者が 15時 に決めた予約が今日にある（まだ先）
  const early = add();
  schedulePublish(early, jst(today, "15:00"), "human", null);
  // d1 19時の作品と入れ替えると、今日の19時・d1 の19時になる（15時を引き継がない）
  assert.deepEqual(swapPublish(fell, "earlier", early, now), { other: early });
  assert.equal(getProject(fell)!.publish_at, toDbTime(jst(today, "19:00")));
  assert.equal(getProject(early)!.publish_at, toDbTime(jst(d1, "19:00")));
  // 予約の時刻を過ぎた予約（見回りが回すのを待っている）は、見込みが先でも一覧に出さず、動かさない
  const late = add();
  schedulePublish(late, jst(today, "01:00"), "ai", "AI が決めた");
  assert.ok(!publishQueue(jst(today, "02:00")).some((x) => x.id === late));
  assert.throws(() => movePublish(late, d2, jst(today, "02:00")), /これから公開する予約ではありません/);
  assert.equal(getProject(human)!.publish_at, toDbTime(jst(d2, "19:00")));
});

test("今日の19時を過ぎたあとに残る予約は open19 が false（画面で「広がる」どうしの入れ替えボタンを押せない。手元のレビューの指摘）", () => {
  reset();
  const today = jstToday(), d1 = addDays(today, 1);
  const late = add();
  schedulePublish(late, jst(today, "21:00"), "human", null);
  const next = add();
  schedulePublish(next, jst(d1, "19:00"), "human", null);
  const now = jst(today, "20:00");
  assert.deepEqual(publishQueue(now).map((x) => [x.id, x.open19]), [[late, false], [next, true]]);
  // サーバーも断る（相手の日の19時にそろえると、時刻が過ぎるため）
  assert.throws(() => swapPublish(next, "earlier", late, now));
});

test("日付を選ぶ: いまの予約と同じ日なら断り、時刻も自動の予約のまま（手元のレビューの指摘）", () => {
  const { d1, fell, now } = setup();
  assert.throws(() => movePublish(fell, d1, now), /いまの予約と同じ日です/);
  assert.notEqual(getProject(fell)!.publish_at_by, "human");
  assert.deepEqual(ids(now)[0], [fell, jst(d1, "19:00"), false]);
  // 19時以外の「広がる」の予約でも、同じ日なら19時に変えない
  const odd = add();
  const d5 = addDays(jstToday(), 5);
  schedulePublish(odd, jst(d5, "15:00"), "human-ai", "時刻を任せた");
  const before = getProject(odd)!;
  assert.throws(() => movePublish(odd, d5, now), /いまの予約と同じ日です/);
  assert.equal(getProject(odd)!.publish_at, before.publish_at);
  assert.equal(getProject(odd)!.publish_at_by, before.publish_at_by);
});
