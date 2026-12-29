import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { SPREAD_CUTOFF_HOUR, SPREAD_PUBLISH_HOUR, spreadPublishAt, spreadTimeOnDay, toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_FELL, NEXT_WORK_HOLD, PUBLISH_SLOT_WAIT, rebalancePublishSlots, decide, decidePublishTime, expectedPublishes, getProject, jstToday, nextWorkHoldAt, publishScheduledDue, schedulePublish, slotPriority, spreadPublishSlot } from "../src/lib/loop";

// 公開の時刻・枠を見るテスト。公開の前の動画の確かめは、videoBeforePublish.test.ts で見る（12/29）
saveSettings({ videoBeforePublish: false });

// 「広がる」の初めての公開は、毎日19時にそろえる（12/23 に運営者が決めた）。17時より前に決まったものはその日、17時以降は次の日

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "sns_posts", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const jst = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+09:00`);
const add = (o: { aim?: string; publishedAt?: number; reason?: string } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at) VALUES ('遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', ?, ?)")
    .run(o.reason ?? "r", o.publishedAt ? "live" : "lp", o.aim ?? "spread", o.publishedAt ? toDbTime(o.publishedAt) : null).lastInsertRowid);

test("19時にそろえる: 17時より前に決まればその日の19時、17時以降は次の日の19時", () => {
  assert.equal(SPREAD_PUBLISH_HOUR, 19);
  assert.equal(SPREAD_CUTOFF_HOUR, 17);
  const d = "2026-12-23";
  assert.equal(spreadPublishAt(jst(d, "00:10")), jst(d, "19:00"));
  assert.equal(spreadPublishAt(jst(d, "16:59")), jst(d, "19:00"));
  assert.equal(spreadPublishAt(jst(d, "17:00")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadPublishAt(jst(d, "18:30")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadPublishAt(jst(d, "23:50")), jst(addDays(d, 1), "19:00"));
  assert.equal(spreadTimeOnDay(jst(d, "23:50")), jst(d, "19:00"));
  // 当たりの次の作品の7日目も、「広がる」は19時（22時を過ぎた時刻から数えても8日目にしない）。ほかのねらいは今までどおり18〜22時（PR #520 の ai-review の指摘）
  assert.equal(nextWorkHoldAt(jst(d, "22:30"), true), jst(addDays(d, 7), "19:00"));
  assert.equal(nextWorkHoldAt(jst(d, "09:00"), true), jst(addDays(d, 7), "19:00"));
  assert.equal(nextWorkHoldAt(jst(d, "20:30"), false), jst(addDays(d, 7), "20:30"));
  assert.equal(nextWorkHoldAt(jst(d, "09:00"), false), jst(addDays(d, 7), "18:00"));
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

test("19時にそろえる: 元が落ち始めたと分かったその場で、落ち始めた作品の順で枠を見る（7日目の次の作品の枠待ちに並ばない。PR #520 の ai-review の指摘）", async () => {
  reset();
  const today = jstToday();
  const noon = jst(today, "12:00");
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const parent = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  const visit = (day: string, v: number) => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(parent, day, v);
  visit(addDays(today, -3), 1000);
  visit(addDays(today, -1), 300);
  // ほかの当たりの7日目の次の作品が、今日の19時の枠を待っている
  const other = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  const week = add({ reason: `#${other} のシリーズ。外野手` });
  schedulePublish(week, jst(today, "19:00"), "ai", `${PUBLISH_SLOT_WAIT}「広がる」の初めての公開は1日に1件のため｜元の予約: ${NEXT_WORK_HOLD}元の作品 #${other} が落ち始めるか、7日目まで公開を待つ`);
  // 落ち始めを見つける前の次の作品（DB の理由はまだ公開待ち）
  const next = add({ reason: `#${parent} のシリーズ。納豆` });
  schedulePublish(next, noon + 7 * 86_400_000, "ai", `${NEXT_WORK_HOLD}元の作品 #${parent} が落ち始めるか、7日目まで公開を待つ`);
  assert.equal(await publishScheduledDue(noon), 0);
  assert.equal(getProject(next)!.publish_at, toDbTime(jst(today, "19:00")), "7日目の作品の列に並ばず、今日の19時");
  assert.ok(getProject(next)!.publish_at_reason?.startsWith(NEXT_WORK_FELL));
  // 19時の見回りでは、落ち始めた作品が先に出て、7日目の作品は次の日に回る
  assert.equal(await publishScheduledDue(jst(today, "19:05")), 1);
  assert.equal(getProject(next)!.stage, "live");
  assert.equal(getProject(week)!.publish_at, toDbTime(jst(addDays(today, 1), "19:00")));
});

test("重なった予約は、見回りが先に実際に出る日へ回す。運営者が時刻を決めた予約・次の作品の公開待ちは動かさない（12/29 に運営者が決めた）", () => {
  reset();
  const today = jstToday();
  const d1 = addDays(today, 1), d2 = addDays(today, 2), d4 = addDays(today, 4);
  add({ publishedAt: jst(addDays(today, -1), "19:00") });
  const parent = add({ publishedAt: jst(addDays(today, -10), "19:00") });
  // 承認して時刻を任せた作品（#126 の形）と、元が落ち始めて前倒しされた次の作品（#127 の形）が、同じ d1 の19時に並ぶ
  const normal = add();
  schedulePublish(normal, jst(d1, "19:00"), "human-ai", "「広がる」の初めての公開は毎日19時にそろえる");
  const fell = add({ reason: `#${parent} のシリーズ。わたあめ` });
  schedulePublish(fell, jst(d1, "19:00"), "ai", `${NEXT_WORK_FELL}元の作品 #${parent} が落ち始めた`);
  // d2 には運営者が時刻を決めた予約（#123 の形）
  const human = add();
  schedulePublish(human, jst(d2, "19:00"), "human", null);
  // 次の作品の公開待ち（7日目まで、元が落ち始めるのを待つ）も d1 に重なっている
  const parent2 = add({ publishedAt: jst(addDays(today, -3), "19:00") });
  const hold = add({ reason: `#${parent2} のシリーズ。べっこう飴` });
  schedulePublish(hold, jst(d1, "19:00"), "ai", `${NEXT_WORK_HOLD}元の作品 #${parent2} が落ち始めるのを待つ`);
  db().prepare("DELETE FROM events").run();
  const n = rebalancePublishSlots(jst(today, "00:20"));
  assert.equal(n, 1, "動かすのは、承認して時刻を任せた作品だけ");
  // 落ち始めた次の作品が d1、運営者の予約が d2 を使う。公開待ちの予約（枠を使う順がふつうの作品より先）も1日を使うので、ふつうの作品は d4 に回る
  assert.equal(getProject(fell)!.publish_at, toDbTime(jst(d1, "19:00")));
  assert.equal(getProject(human)!.publish_at, toDbTime(jst(d2, "19:00")));
  assert.equal(getProject(human)!.publish_at_by, "human");
  assert.equal(getProject(normal)!.publish_at, toDbTime(jst(d4, "19:00")));
  assert.ok(getProject(normal)!.publish_at_reason!.startsWith(PUBLISH_SLOT_WAIT), "枠待ちの印を付ける（見回りと同じ形）");
  assert.match(getProject(normal)!.publish_at_reason!, /毎日19時にそろえる/, "元の予約の理由は残す");
  assert.equal(getProject(hold)!.publish_at_reason!.startsWith(NEXT_WORK_HOLD), true, "公開待ちの予約は、落ち始めの見張りの印を残す");
  assert.equal(getProject(hold)!.publish_at, toDbTime(jst(d1, "19:00")));
  const ev = db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'publish-time'").pluck().all(normal) as string[];
  assert.equal(ev.length, 1);
  assert.match(ev[0], /先に出る予約で1日1件の枠が埋まるので/);
  // 回した先の日の前の日に出る作品（公開待ちの予約が見込みで使う日）を、理由に出す
  assert.match(ev[0], new RegExp(`前の公開: #${hold} の`));
  // 見込みは、動かしたあとの予約と同じ
  assert.deepEqual(expectedPublishes().filter((x) => x.id === normal).map((x) => [x.at, x.booked]), [[jst(d4, "19:00"), jst(d4, "19:00")]]);
  // 全体の並びも変わらない。ふつうの作品に付けた枠待ちの印で、公開待ちの予約（枠を使う順が先）が後ろへ飛ばない（枠待ちの列は、順が同じか先の予約だけを見る。PR #584 の ai-review の指摘を確かめた）
  assert.deepEqual(expectedPublishes().map((x) => [x.id, x.at]), [[fell, jst(d1, "19:00")], [human, jst(d2, "19:00")], [hold, jst(addDays(today, 3), "19:00")], [normal, jst(d4, "19:00")]]);
  // もう一度見回っても、動かさない（毎回、記録や知らせを積まない）
  assert.equal(rebalancePublishSlots(jst(today, "00:25")), 0);
  // 回した先の時刻がもう過ぎていたら動かさない（その時刻の見回りに任せる）
  const late = add();
  schedulePublish(late, jst(d1, "19:00"), "human-ai", "r");
  assert.equal(rebalancePublishSlots(jst(addDays(today, 30), "12:00")), 0);
  assert.equal(getProject(late)!.publish_at, toDbTime(jst(d1, "19:00")));
});
