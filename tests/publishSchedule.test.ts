import "./setup";
import { atNight } from "./nightClock";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings, splitAutoPublishReasons } from "../src/lib/db";
import { PUBLISH_POST_GAP_MIN, avoidPlannedPosts, nearestFreePublishTime, shiftPostAroundPublishes, checkHumanPublishAt, aiPublishTimeOnDay, fitAiPublishAt, inAiPublishHours, inPublishHours, nextAiPublishWindow, parseJstTime, tonight } from "../src/lib/publishSchedule";
import { autoPublishStats, cancelScheduledPublish, decide, decidePublishTime, getProject, isStuck, jstToday, logAutoPublishScheduled, publishScheduledDue, publishScheduledNow, schedulePublish } from "../src/lib/loop";
import { maskEventsForGuest } from "../src/lib/viewer";
import { scheduledPublishesOn } from "../src/lib/plan";
import { postOnPublish } from "../src/lib/sns";

// 予約公開（12/2 に運営者が決めた）と、公開した直後の宣伝（12/20 からは時刻にかかわらずその場で出す）

const jst = (s: string) => parseJstTime(s)!;

test("予約公開の時刻: 計画の投稿の予定を置いてよい時間（8〜22時）と、時刻の読み取り", () => {
  assert.equal(inPublishHours(jst("2026-12-02 08:00")), true);
  assert.equal(inPublishHours(jst("2026-12-02 21:59")), true);
  assert.equal(inPublishHours(jst("2026-12-02 22:00")), false);
  assert.equal(inPublishHours(jst("2026-12-02 07:59")), false);
  assert.equal(parseJstTime("2026-02-30 10:00"), null);
  assert.equal(parseJstTime("あした"), null);
  assert.equal(parseJstTime("2026-12-03T19:00"), jst("2026-12-03 19:00"));
});

test("予約公開の時刻: 運営者が決めた時刻は、過ぎていない・14日以内。10分以内ならすぐ公開", () => {
  const now = jst("2026-12-02 12:00");
  assert.deepEqual(checkHumanPublishAt("2026-12-02 19:00", now), { at: jst("2026-12-02 19:00") });
  assert.deepEqual(checkHumanPublishAt("2026-12-02 12:05", now), { now: true });
  assert.ok("error" in checkHumanPublishAt("2026-12-02 11:00", now));
  assert.ok("error" in checkHumanPublishAt("2026-12-30 19:00", now));
  assert.ok("error" in checkHumanPublishAt("19時", now));
  // 少しでも過ぎた時刻・文字でない値・うしろに余計な文字がある値は断る（PR #285 の ai-review の指摘）
  assert.ok("error" in checkHumanPublishAt("2026-12-02 12:00", now + 30_000)); // 30秒過ぎた
  assert.ok("error" in checkHumanPublishAt(1733130000000, now));
  assert.ok("error" in checkHumanPublishAt("2026-12-02 19:00 あした", now));
});

test("予約公開の時刻: AI が決めた時刻は、18〜22時・48時間以内に合わせる（12/16 に運営者が夜に狭めた）", () => {
  const now = jst("2026-12-02 12:00");
  assert.equal(inAiPublishHours(jst("2026-12-02 18:00")), true);
  assert.equal(inAiPublishHours(jst("2026-12-02 21:59")), true);
  assert.equal(inAiPublishHours(jst("2026-12-02 17:59")), false);
  assert.equal(inAiPublishHours(jst("2026-12-02 22:00")), false);
  assert.equal(nextAiPublishWindow(jst("2026-12-02 12:00")), jst("2026-12-02 18:00"));
  assert.equal(nextAiPublishWindow(jst("2026-12-02 22:30")), jst("2026-12-03 18:00"));
  const noonNow = fitAiPublishAt("now", now); // 昼の「今すぐ」は、その日の18時
  assert.equal(noonNow.at, jst("2026-12-02 18:00"));
  assert.match(noonNow.adjusted ?? "", /18〜22時/);
  assert.deepEqual(fitAiPublishAt("now", jst("2026-12-02 19:00")), { at: jst("2026-12-02 19:00"), adjusted: null });
  assert.deepEqual(fitAiPublishAt("2026-12-02 19:30", now), { at: jst("2026-12-02 19:30"), adjusted: null });
  assert.equal(fitAiPublishAt("2026-12-02 23:30", now).at, jst("2026-12-03 18:00")); // 時間外 → 次の18時
  assert.equal(fitAiPublishAt("2026-12-03 09:00", now).at, jst("2026-12-03 18:00")); // 朝 → その日の18時
  assert.equal(fitAiPublishAt("2026-12-06 19:00", now).at, jst("2026-12-02 18:00")); // 48時間より先 → 次の18〜22時
  assert.equal(fitAiPublishAt("よさそうな時間", now).at, jst("2026-12-02 18:00"));
  // 次の18時に合わせた結果が48時間より先なら、今から見て次の18〜22時（PR #285 の ai-review の指摘）
  assert.equal(fitAiPublishAt("2026-12-04 22:30", jst("2026-12-02 23:00")).at, jst("2026-12-03 18:00"));
  assert.equal(fitAiPublishAt("now", jst("2026-12-01 23:58")).at, jst("2026-12-02 18:00")); // 夜中の「今すぐ」は次の18時
});

test("AI が公開の時刻を決める: 決まりに合わせ、失敗したら次に投稿してよい時刻", async () => {
  const p = addProject("時刻を決める案件");
  const now = jst("2026-12-02 12:00");
  const ask = (when: string) => (async () => ({ when, why: "通勤の帰りに見てもらう" })) as unknown as Parameters<typeof decidePublishTime>[1];
  assert.deepEqual(await decidePublishTime(getProject(p)!, ask("2026-12-02 19:00"), now), { at: jst("2026-12-02 19:00"), reason: "通勤の帰りに見てもらう" });
  const late = await decidePublishTime(getProject(p)!, ask("2026-12-02 23:00"), now);
  assert.equal(late.at, jst("2026-12-03 18:00"));
  assert.match(late.reason, /18〜22時/);
  const failed = await decidePublishTime(getProject(p)!, (async () => { throw new Error("仮の失敗"); }) as unknown as Parameters<typeof decidePublishTime>[1], jst("2026-12-01 23:58"));
  assert.equal(failed.at, jst("2026-12-02 18:00"));
  assert.match(failed.reason, /決められなかった/);
});

test("公開の時刻（12/5 に運営者が決めた）: 計画の投稿の前後60分は避け、重なったら投稿の60分あとにずらす（22時を過ぎたら次の18時）", () => {
  const h = 3_600_000;
  assert.deepEqual(avoidPlannedPosts(jst("2026-12-02 19:00"), [jst("2026-12-02 12:00")]), { at: jst("2026-12-02 19:00"), moved: null });
  assert.deepEqual(avoidPlannedPosts(jst("2026-12-02 19:00"), [jst("2026-12-02 19:30")]), { at: jst("2026-12-02 20:30"), moved: jst("2026-12-02 19:30") });
  // ずらした先でも重なれば、くり返す
  assert.equal(avoidPlannedPosts(jst("2026-12-02 19:00"), [jst("2026-12-02 19:00"), jst("2026-12-02 20:30")]).at, jst("2026-12-02 21:30"));
  // 22時を過ぎたら次の18時
  assert.equal(avoidPlannedPosts(jst("2026-12-02 21:30"), [jst("2026-12-02 21:00")]).at, jst("2026-12-03 18:00"));
  // ちょうど60分離れていれば重ならない
  assert.equal(avoidPlannedPosts(jst("2026-12-02 19:00"), [jst("2026-12-02 18:00")]).moved, null);
  assert.equal(PUBLISH_POST_GAP_MIN * 60_000, h);
});

test("AI が公開の時刻を決める（12/5 に運営者が決めた）: 計画にある投稿の時刻を AI に渡し、決めた時刻が重なっていたら、あとにずらす", async () => {
  const p = addProject("計画と重ならない案件");
  const plan = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES ('2026-12-02', 'claude', '{}')").run().lastInsertRowid);
  const task = (time: string, status = "pending", kind = "promo") => db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, status) VALUES (?, ?, ?, 'x', ?)").run(plan, time, kind, status);
  task("19:00");
  task("12:30", "done"); // 出し終えた投稿は避けない
  task("15:00", "pending", "improve"); // 投稿でない予定は避けない
  const now = jst("2026-12-02 12:00");
  let seen = "";
  const ask = (when: string) => (async (o: { user: string }) => { seen = o.user; return { when, why: "夜に見てもらう" }; }) as unknown as Parameters<typeof decidePublishTime>[1];
  const r = await decidePublishTime(getProject(p)!, ask("2026-12-02 19:15"), now);
  assert.equal(r.at, jst("2026-12-02 20:00"));
  assert.match(r.reason, /計画の投稿（12\/2 19:00）と重ならないよう、12\/2 20:00にずらした/);
  assert.match(seen, /計画にある投稿の時刻（この前後60分は避ける）: 12\/2 19:00 xの宣伝/);
  assert.doesNotMatch(seen, /12:30|15:00/);
  // 「今すぐ」でも、計画の投稿が近ければずらす（18:40 と 19:00 の投稿があるので、遅いほうの60分あとの 20:00 に）
  task("18:40");
  const r2 = await decidePublishTime(getProject(p)!, ask("now"), jst("2026-12-02 18:10"));
  assert.equal(r2.at, jst("2026-12-02 20:00"));
  // 重ならなければ、そのまま
  assert.equal((await decidePublishTime(getProject(p)!, ask("2026-12-02 21:00"), now)).at, jst("2026-12-02 21:00"));
  db().prepare("DELETE FROM plan_tasks WHERE plan_id = ?").run(plan);
  db().prepare("DELETE FROM daily_plans WHERE id = ?").run(plan);
});

test("計画の投稿の予定（12/5 に運営者が決めた）: 公開の予約の前後60分から、公開の60分あとにずらす。その日の投稿してよい時間を過ぎたら外す", () => {
  const pub = [jst("2026-12-02 19:00")];
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "12:00", pub), { hm: "12:00", moved: false });
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "18:30", pub), { hm: "20:00", moved: true });
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "19:45", pub), { hm: "20:00", moved: true });
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "18:00", pub), { hm: "18:00", moved: false }, "ちょうど60分前は重ならない");
  // 21:30 の公開の前後なら、22時を過ぎるので外す
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "21:00", [jst("2026-12-02 21:30")]), { hm: null, moved: true });
  // ずらした先にも公開があれば、くり返す
  assert.deepEqual(shiftPostAroundPublishes("2026-12-02", "19:00", [jst("2026-12-02 19:00"), jst("2026-12-02 20:30")]), { hm: "21:30", moved: true });
});

test("計画に渡す今日の公開の予約: 作成のまま時刻を待っている案件で、その日のものだけ", () => {
  const a = addProject("今日の予約");
  const b = addProject("明日の予約");
  const c = addProject("公開済み");
  schedulePublish(a, jst("2026-12-02 19:00"), "human", null);
  schedulePublish(b, jst("2026-12-03 10:00"), "ai", "r");
  schedulePublish(c, jst("2026-12-02 20:00"), "human", null);
  db().prepare("UPDATE projects SET stage = 'live' WHERE id = ?").run(c);
  const today = scheduledPublishesOn("2026-12-02");
  assert.ok(today.some((x) => x.at === jst("2026-12-02 19:00") && x.label === `19:00 #${a} 今日の予約`));
  assert.ok(!today.some((x) => x.label.includes("明日の予約") || x.label.includes("公開済み")));
  for (const id of [a, b, c]) db().prepare("UPDATE projects SET publish_at = NULL WHERE id = ?").run(id);
});

function addProject(title: string): number {
  return Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp, lp_version) VALUES (?, 't', 'p', 's', 'h', 'r', 'lp', 'claude-opus-5-5', 'tool', '{\"headline\":\"h\"}', 1)").run(title).lastInsertRowid);
}

test("予約した案件: 時刻までは「作成」のまま待ち（止まった案件と見なさない）、時刻になったら見回りが公開する", async () => {
  const id = addProject("予約の案件");
  schedulePublish(id, jst("2026-12-02 19:00"), "ai", "夜に見てもらう");
  assert.equal(isStuck(getProject(id)!), false);
  assert.equal(await publishScheduledDue(jst("2026-12-02 18:55")), 0);
  assert.equal(getProject(id)!.stage, "lp");
  assert.equal(await publishScheduledDue(jst("2026-12-02 19:00")), 1);
  const p = getProject(id)!;
  assert.equal(p.stage, "live");
  assert.equal(p.publish_at, null);
  assert.equal(p.publish_at_by, null);
});

test("予約した案件: 見回りが読んだあとに予約が入れ直されたら、公開しない（PR #285 の ai-review の指摘）", async () => {
  const id = addProject("入れ直した予約");
  schedulePublish(id, jst("2026-12-03 19:00"), "human", null);
  // 見回りが読んだのは前の時刻（19:00 より前の予約）。今の予約と違うので、何も変えずに false
  assert.equal(await publishScheduledNow(id, "予約した時刻になったので", "2026-12-02 09:00:00"), false);
  assert.equal(getProject(id)!.stage, "lp");
  assert.ok(getProject(id)!.publish_at);
});

test("予約した案件: 今すぐ公開・予約の取り消し（公開の承認待ちに戻す）", async () => {
  const a = addProject("今すぐ公開");
  schedulePublish(a, jst("2026-12-03 19:00"), "human", null);
  await publishScheduledNow(a);
  assert.equal(getProject(a)!.stage, "live");
  await assert.rejects(publishScheduledNow(a), /予約している案件ではありません/);

  const b = addProject("取り消す");
  schedulePublish(b, jst("2026-12-03 19:00"), "ai", "r");
  cancelScheduledPublish(b);
  assert.equal(getProject(b)!.publish_at, null);
  assert.equal(getProject(b)!.stage, "lp");
  assert.ok(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'publish' AND status = 'pending'").get(b));
});

test("公開の承認: 時刻を決めたら予約し、読めない時刻なら承認せずに断る", async () => {
  const id = addProject("承認で予約");
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(id).lastInsertRowid);
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "あした" }), /読めません/);
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: 1733130000000 }), /読めません/); // 文字でない値は、未指定として公開しない
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "pending");
  const future = new Date(Date.now() + 3 * 86_400_000);
  const at = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(future) + " 19:00";
  await decide(ap, "approve", undefined, { publishAt: at });
  const p = getProject(id)!;
  assert.equal(p.stage, "lp");
  assert.equal(p.publish_at_by, "human");
  assert.ok(p.publish_at);
});

test("公開の承認（12/5 に運営者が決めた）: 時刻を AI に任せたら、AI が決めた時刻に予約する（予約した人は human-ai。理由は運営者だけに見える経過に残す）", async () => {
  const id = addProject("AI に任せる");
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(id).lastInsertRowid);
  // 明日の19時（日本時間）なら、いつ走らせても48時間以内で8〜22時の中
  const tomorrow = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() + 86_400_000));
  const ask = (async () => ({ when: `${tomorrow} 19:00`, why: "夜に見てもらう" })) as unknown as Parameters<typeof decidePublishTime>[1];
  await decide(ap, "approve", undefined, { publishAt: "ai", publishAsk: ask });
  const p = getProject(id)!;
  assert.equal(p.stage, "lp", "時刻まで作成のまま待つ");
  assert.equal(p.publish_at_by, "human-ai");
  assert.equal(p.publish_at, new Date(jst(`${tomorrow} 19:00`)).toISOString().slice(0, 19).replace("T", " "));
  assert.equal(p.publish_at_reason, "夜に見てもらう");
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "approved");
  const ev = db().prepare("SELECT kind, message FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string; message: string }[];
  assert.ok(ev.some((e) => e.kind === "publish-scheduled" && /AI が決めた/.test(e.message)));
  assert.ok(ev.some((e) => e.kind === "publish-time" && /夜に見てもらう/.test(e.message)));
  // 取り消しても、全自動で公開した印には触れない（運営者が承認した予約は、全自動の公開ではない。印を立てておいて、消えないことを見る。PR #316 の ai-review の指摘）
  db().prepare("UPDATE projects SET auto_published = 1 WHERE id = ?").run(id);
  cancelScheduledPublish(id);
  assert.equal(getProject(id)!.publish_at, null, "予約は消える");
  assert.equal(getProject(id)!.auto_published, 1, "全自動の印は残る");
});

test("公開の承認（PR #316 の ai-review の指摘）: 時刻を AI に任せて返事を待つ間に、同じ承認がほかの操作で決まったら、上書きも予約もしない", async () => {
  const id = addProject("返事を待つ間に却下");
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(id).lastInsertRowid);
  const tomorrow = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() + 86_400_000));
  // AI の返事を待つ間に、別の操作で却下された
  const ask = (async () => {
    db().prepare("UPDATE approvals SET status = 'rejected', decided_at = datetime('now') WHERE id = ?").run(ap);
    return { when: `${tomorrow} 19:00`, why: "夜に見てもらう" };
  }) as unknown as Parameters<typeof decidePublishTime>[1];
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "ai", publishAsk: ask }), /ほかの操作でもう処理されました/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "rejected", "却下のまま");
  assert.equal(getProject(id)!.publish_at, null, "予約していない");
  assert.equal(getProject(id)!.stage, "lp", "公開していない");
});

test("AI が公開の時刻を決める（PR #316 の ai-review の指摘）: ずらすと48時間を超えるなら、上限の中の近い空き枠にする。返事のあとに計画を読み直す", async () => {
  const p = addProject("48時間の上限");
  const now = jst("2026-12-07 21:00"); // 月曜21時
  const plan = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES ('2026-12-09', 'claude', '{}')").run().lastInsertRowid);
  db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, status) VALUES (?, '21:00', 'promo', 'x', 'pending')").run(plan);
  // 水曜20:30 を選ぶと、21:00 の投稿と重なり、あとにずらすと木曜8時（59時間後）になる → 上限の中で近い空き枠（水曜20:00 より前）にする
  const ask = (async () => ({ when: "2026-12-09 20:30", why: "夜" })) as unknown as Parameters<typeof decidePublishTime>[1];
  const r = await decidePublishTime(getProject(p)!, ask, now);
  assert.ok(r.at <= now + 48 * 3_600_000, "48時間以内");
  assert.equal(r.at, jst("2026-12-09 20:00"));
  assert.match(r.reason, /48時間以内に収まる/);
  // AI の返事を待つ間にできた計画の投稿も避ける
  const plan2 = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES ('2026-12-08', 'claude', '{}')").run().lastInsertRowid);
  const ask2 = (async () => {
    db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, status) VALUES (?, '19:00', 'promo', 'threads', 'pending')").run(plan2);
    return { when: "2026-12-08 19:10", why: "夜" };
  }) as unknown as Parameters<typeof decidePublishTime>[1];
  const r2 = await decidePublishTime(getProject(p)!, ask2, now);
  assert.equal(r2.at, jst("2026-12-08 20:00"));
  for (const id of [plan, plan2]) {
    db().prepare("DELETE FROM plan_tasks WHERE plan_id = ?").run(id);
    db().prepare("DELETE FROM daily_plans WHERE id = ?").run(id);
  }
  assert.equal(nearestFreePublishTime(jst("2026-12-02 12:00"), [], jst("2026-12-02 23:00")), jst("2026-12-03 18:00"), "空いていれば、近い18〜22時の時刻");
});

test("公開の承認: 時刻を AI に任せて、AI がすぐと決めたら、18〜22時ならすぐ公開・外なら次の18時に予約する", async () => {
  const id = addProject("AI がすぐ");
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(id).lastInsertRowid);
  const ask = (async () => ({ when: "now", why: "今が良い" })) as unknown as Parameters<typeof decidePublishTime>[1];
  const inHours = inAiPublishHours(Date.now());
  await decide(ap, "approve", undefined, { publishAt: "ai", publishAsk: ask });
  const p = getProject(id)!;
  if (inHours) {
    assert.equal(p.stage, "live");
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'publish-time' AND message LIKE '%すぐ公開%'").get(id));
  } else {
    assert.equal(p.stage, "lp");
    assert.equal(p.publish_at_by, "human-ai");
  }
});

test("公開した直後の宣伝: 夜中（0時16分）に公開しても、Threads にその場で出す（12/20 に運営者が8〜22時の決まりを外した。前は提案箱 #143 で翌朝に回していた）", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug) VALUES ('夜中の公開', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?)")
    .run(`n${Date.now()}${Math.random()}`.replace(".", "")).lastInsertRowid);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'threads', ?, '夜中に公開した作品です', 'draft', 'ai')").run(id, `n${id}`);
  // Threads の窓口を差し替える（下書きを作る・できたか見る・公開する・リンクを読む）
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  process.env.THREADS_ACCESS_TOKEN = "test-dummy";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    const body = url.includes("fields=status") ? { status: "FINISHED" } : url.includes("fields=permalink") ? { permalink: "https://www.threads.net/@t/post/1" } : { id: "1" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await atNight(() => postOnPublish(id));
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.THREADS_ACCESS_TOKEN;
  }
  assert.ok(urls.some((u) => u.includes("me/threads_publish")), urls.join("\n"));
  assert.equal(db().prepare("SELECT status FROM sns_posts WHERE project_id = ? AND platform = 'threads'").pluck().get(id), "posted");
  assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND message LIKE '%8〜22時%'").pluck().get(id), 0);
});

test("予約した案件: 見回りの途中でも、緊急停止なら公開しない。AI が予約しただけの案件は、全自動で公開した数に入れない（PR #285 の ai-review の指摘）", async () => {
  const id = addProject("緊急停止");
  schedulePublish(id, jst("2026-12-02 19:00"), "ai", "r");
  db().prepare("UPDATE projects SET auto_published = 1 WHERE id = ?").run(id);
  const before = autoPublishStats().published;
  saveSettings({ killSwitch: true });
  assert.equal(await publishScheduledDue(jst("2026-12-02 20:00")), 0);
  assert.equal(getProject(id)!.stage, "lp");
  saveSettings({ killSwitch: false });
  assert.equal(await publishScheduledDue(jst("2026-12-02 20:00")), 1);
  assert.equal(autoPublishStats().published, before + 1); // 公開したら数える
});

test("予約の取り消しと、承認での予約は、承認待ち・予約のどちらかが必ず残る", async () => {
  const id = addProject("取り消しの書き込み");
  schedulePublish(id, jst("2026-12-03 19:00"), "human", null);
  cancelScheduledPublish(id);
  const pending = db().prepare("SELECT id FROM approvals WHERE project_id = ? AND kind = 'publish' AND status = 'pending'").get(id) as { id: number };
  assert.ok(pending);
  assert.equal(getProject(id)!.publish_at, null);
  const future = new Date(Date.now() + 2 * 86_400_000);
  const at = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(future) + " 10:00";
  await decide(pending.id, "approve", undefined, { publishAt: at });
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(pending.id) as { status: string }).status, "approved");
  assert.ok(getProject(id)!.publish_at);
});

test("AI が予約した案件を取り消したら、全自動で公開した印を外す。デモの案件は予約できない（PR #285 の ai-review の指摘）", async () => {
  const id = addProject("AIの予約を取り消す");
  schedulePublish(id, jst("2026-12-03 19:00"), "ai", "r");
  db().prepare("UPDATE projects SET auto_published = 1 WHERE id = ?").run(id);
  cancelScheduledPublish(id);
  assert.equal(getProject(id)!.auto_published, 0);

  const demo = addProject("デモの案件");
  db().prepare("UPDATE projects SET demo = 1 WHERE id = ?").run(demo);
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}')").run(demo).lastInsertRowid);
  const future = new Date(Date.now() + 3 * 86_400_000);
  const at = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(future) + " 19:00";
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: at }), /デモの案件/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "pending");
  assert.equal(getProject(demo)!.publish_at, null);
});

test("AI が公開を予約した経過: 理由は 'publish-time' に分け、来訪者には伏せる（提案箱 #146）", () => {
  const id = addProject("理由を伏せる");
  const reason = "通勤の帰りに見てもらうための理由";
  logAutoPublishScheduled(id, jst("2026-12-02 19:00"), reason);
  const rows = db().prepare("SELECT kind, message FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string; message: string }[];
  const auto = rows.find((e) => e.kind === "auto-publish")!;
  const time = rows.find((e) => e.kind === "publish-time")!;
  assert.ok(!auto.message.includes(reason)); // 来訪者に見せる経過に、AI の理由を入れない
  assert.ok(time.message.includes(reason));
  const guest = maskEventsForGuest(rows, false);
  assert.ok(guest.every((e) => !e.message.includes(reason)));
  assert.equal(guest.find((e) => e.kind === "publish-time")!.message, "（デモ表示）AIが決めた公開の時刻の理由は伏せています");
  assert.equal(guest.find((e) => e.kind === "auto-publish")!.message, auto.message);
  assert.ok(maskEventsForGuest(rows, true).find((e) => e.kind === "publish-time")!.message.includes(reason)); // 運営者には今のまま
});

test("前の形の予約公開の経過は、理由を 'publish-time' に分け直し、来訪者には伏せ、運営者には残す（PR #295 のレビューの指摘）", () => {
  const id = addProject("前の形の経過");
  const reason = "通勤の帰り（19時ごろ）に見てもらう。決まったときには投稿してよい時間を過ぎていたので、次の朝8時にした";
  const head = "全自動のため、人の承認なしで公開を予約しました（AIのチェック: 問題なし）。12/2 19:00に公開します";
  db().prepare("INSERT INTO events (at, project_id, actor, kind, message) VALUES ('2026-12-02 01:00:00', ?, 'system', 'auto-publish', ?)").run(id, `${head}（${reason}）`);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'auto-publish', ?)").run(id, "全自動のため、人の承認なしで公開しました（AIのチェック: 問題なし）");
  splitAutoPublishReasons(db());
  splitAutoPublishReasons(db()); // 2回動いても、経過が増えない
  const rows = db().prepare("SELECT kind, message, at FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string; message: string; at: string }[];
  assert.deepEqual(rows.map((e) => e.kind), ["auto-publish", "auto-publish", "publish-time"]);
  assert.equal(rows[0].message, head);
  assert.equal(rows[1].message, "全自動のため、人の承認なしで公開しました（AIのチェック: 問題なし）"); // 理由のない経過は変えない
  assert.equal(rows[2].message, `公開の時刻: AI が12/2 19:00に公開すると決めました（${reason}）`);
  assert.equal(rows[2].at, "2026-12-02 01:00:00"); // 元の経過と同じ時刻
  assert.ok(maskEventsForGuest(rows, false).every((e) => !e.message.includes(reason)));
  assert.ok(maskEventsForGuest(rows, true).some((e) => e.message.includes(reason)));
});

test("7日目の夜と今夜（PR #449 の ai-review の指摘）: 22時を過ぎた時刻からでも次の日にしない。今夜がもう過ぎていれば次の夜", () => {
  assert.equal(aiPublishTimeOnDay(jst("2026-12-09 22:30")), jst("2026-12-09 18:00"));
  assert.equal(aiPublishTimeOnDay(jst("2026-12-09 03:00")), jst("2026-12-09 18:00"));
  assert.equal(aiPublishTimeOnDay(jst("2026-12-09 19:10")), jst("2026-12-09 19:10"));
  assert.deepEqual(tonight(jst("2026-12-02 12:00")), { start: jst("2026-12-02 18:00"), end: jst("2026-12-02 22:00") });
  assert.deepEqual(tonight(jst("2026-12-02 22:10")), { start: jst("2026-12-03 18:00"), end: jst("2026-12-03 22:00") });
});

test("AI が公開の時刻を決める: 今夜までと決めたときは、次の日を選んでも今夜にする（PR #449 の ai-review の指摘）", async () => {
  const p = addProject("今夜に出す");
  const now = jst("2026-12-02 12:00");
  const ask = (when: string) => (async () => ({ when, why: "夜" })) as unknown as Parameters<typeof decidePublishTime>[1];
  const r = await decidePublishTime(getProject(p)!, ask("2026-12-03 19:00"), now, jst("2026-12-02 22:00"));
  assert.equal(r.at, jst("2026-12-02 18:00"));
  assert.match(r.reason, /今夜/);
  assert.equal((await decidePublishTime(getProject(p)!, ask("2026-12-02 20:30"), now, jst("2026-12-02 22:00"))).at, jst("2026-12-02 20:30"));
});

test("予約した案件: AI が時刻を決めた予約は、時刻を過ぎても18〜22時の外なら待つ。運営者が決めた時刻はそのまま出す（PR #449 の ai-review の指摘）", async () => {
  const day = jstToday();
  const ai = addProject("AI の予約");
  const human = addProject("人の予約");
  schedulePublish(ai, Date.parse(`${day}T19:00:00+09:00`), "ai", "夜に見てもらう");
  schedulePublish(human, Date.parse(`${day}T19:00:00+09:00`), "human", null);
  // 緊急停止などで、23時まで残った
  await publishScheduledDue(Date.parse(`${day}T23:00:00+09:00`));
  assert.equal(getProject(ai)!.stage, "lp");
  assert.equal(getProject(human)!.stage, "live");
  await publishScheduledDue(Date.parse(`${day}T23:00:00+09:00`) + 19.5 * 3_600_000);
  assert.equal(getProject(ai)!.stage, "live");
});
