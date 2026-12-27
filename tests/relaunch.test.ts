import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { finishHitUpdates } from "../src/lib/hitUpdate";
import { getProject, maybeAutoJudge } from "../src/lib/loop";
import { fromDbTime, toDbTime } from "../src/lib/publishSchedule";
import { RELAUNCH_GIVE_UP_DAYS, lastRelaunchCard, pastSpreadMid, relaunchDue, relaunchHourOk, relaunchPostAt, relaunchPosted, relaunchWaiting, startRelaunch } from "../src/lib/relaunch";
import type { callJson } from "../src/lib/ai";

// 集客中の「広がる」の作品の出し直し（12/27 に運営者が決めた。relaunch.ts）

const JST = 9 * 3_600_000;
// 日本時間の y-m-d h:00 の時刻（UTC のミリ秒）
const jst = (ymd: string, h: number) => Date.parse(`${ymd}T00:00:00Z`) + h * 3_600_000 - JST;
const add = (opts: { publishedDaysAgo?: number; slug?: boolean } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, public_slug, public_version, lp_version)
    VALUES ('二塁手30回連続ゲッツー', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', datetime('now', '-${opts.publishedDaysAgo ?? 4} days'), ?, 3, 3)`)
    .run(opts.slug === false ? null : "p-test").lastInsertRowid);
const metrics = (id: number, visits: number, plays: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, date('now', '-1 day'), ?, ?, 0, 0, 'real', 3)").run(id, visits, plays);
const events = (id: number, kind: string) => db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = ? ORDER BY id").pluck().all(id, kind) as string[];
const IDEA = { skip: null, title: "守備位置の変更モード", why: "別の守備位置でも遊べると、もう一度来る", instruction: "1. 結果画面に「遊撃手で遊ぶ」を足す。2. 今の遊び方は残す。", announce: "遊撃手モード", check: { why: "w", metric: "遊んだ人", min_visits: 30, days: 7 } };
const askWith = (answer: unknown) => (async () => answer) as unknown as typeof callJson;

beforeEach(() => {
  db().prepare("DELETE FROM approvals").run();
  db().prepare("DELETE FROM events").run();
  // 前の試しの作品は消さずに（ほかの表が参照している）、出し直しの枠の予定だけ外す
  db().prepare("UPDATE projects SET relaunch_post_at = NULL, stage = 'killed' WHERE stage = 'live'").run();
});

test("出し直し: AI が足すものを決めたら、当たりの大きめの更新と同じ形の開発待ちにし、待っている間は判定と集客の期限を止める", async () => {
  const id = add({ publishedDaysAgo: 9 }); // 集客の期限（7日）を過ぎていても、待っている間は撤退にしない
  const r = await startRelaunch(id, "3日で訪問137人・遊んだ人120人", "結果まで行った10人", askWith(IDEA));
  assert.equal(r.kind, "started");
  const a = db().prepare("SELECT kind, status, payload, reason FROM approvals WHERE project_id = ?").get(id) as { kind: string; status: string; payload: string; reason: string };
  assert.equal(a.kind, "dev");
  const payload = JSON.parse(a.payload) as { instruction: string; update: { trigger: string; title: string; announce: string } };
  assert.equal(payload.update.trigger, "relaunch");
  assert.equal(payload.update.title, "守備位置の変更モード");
  assert.match(payload.instruction, /^大きめの更新「守備位置の変更モード」を足す（出し直しの前に遊び方を足す。今の遊び方/);
  assert.match(a.reason, /出し直しの枠（1日1件）で、すぐに動画付きで投稿し/);
  const p = getProject(id)!;
  assert.ok(p.relaunch_at && !p.relaunched_at);
  assert.equal(relaunchWaiting(p), true);
  // 開発待ちを片付けても（差し替えの承認待ち・枠の時刻待ちの間）、出し直しが終わるまでは判定しない
  db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ?").run(id);
  metrics(id, 137, 120);
  assert.equal(await maybeAutoJudge(id), false);
  assert.equal(getProject(id)!.stage, "live");
  assert.equal(lastRelaunchCard(id)?.announce, "遊撃手モード");
});

test("出し直し: 足す値打ちがないと AI が答えたら、出し直しを使ったことにして撤退の流れに渡す。考えられなかったら印を付けない", async () => {
  const id = add();
  const r = await startRelaunch(id, "m", "", askWith({ skip: "題材に人が集まらない" }));
  assert.deepEqual(r, { kind: "skipped", why: "題材に人が集まらない" });
  const p = getProject(id)!;
  assert.ok(p.relaunch_at && p.relaunched_at);
  assert.equal(relaunchWaiting(p), false);
  assert.equal(db().prepare("SELECT COUNT(*) FROM approvals WHERE project_id = ?").pluck().get(id), 0);
  const e = add();
  // 考えている間に、同じ作品のほかの判定が出し直しを始めていたら、二重に頼まない
  const race = add();
  const slow = (async () => { db().prepare("UPDATE projects SET relaunch_at = datetime('now') WHERE id = ?").run(race); return IDEA; }) as unknown as typeof callJson;
  assert.deepEqual(await startRelaunch(race, "m", "", slow), { kind: "busy" });
  // AI が失敗しても、ほかの判定がもう始めていれば何もしない
  const race2 = add();
  const slowFail = (async () => { db().prepare("UPDATE projects SET relaunch_at = datetime('now') WHERE id = ?").run(race2); throw new Error("落ちた"); }) as unknown as typeof callJson;
  assert.deepEqual(await startRelaunch(race2, "m", "", slowFail), { kind: "busy" });
  assert.equal(db().prepare("SELECT COUNT(*) FROM approvals WHERE project_id = ?").pluck().get(race), 0);
  const err = await startRelaunch(e, "m", "", (async () => { throw new Error("落ちた"); }) as unknown as typeof callJson);
  assert.equal(err.kind, "error");
  assert.equal(getProject(e)!.relaunch_at, null);
});

test("出し直し: 承認したらすぐ投稿する。夜中は朝8時、新作の19時の投稿の前後は20時まで待つ。1日1件なので、ほかの作品が入っている日は次の日の朝に回す（新作の枠とは別。12/27 に運営者が決めた）", () => {
  const a = add();
  const b = add();
  const m = 60_000;
  assert.equal(relaunchPostAt(jst("2027-03-10", 10) + 7 * m, a), jst("2027-03-10", 10) + 7 * m);
  assert.equal(relaunchPostAt(jst("2027-03-10", 23) - m, a), jst("2027-03-10", 23) - m);
  assert.equal(relaunchPostAt(jst("2027-03-10", 18) + 30 * m, a), jst("2027-03-10", 20));
  assert.equal(relaunchPostAt(jst("2027-03-10", 19), a), jst("2027-03-10", 20));
  assert.equal(relaunchPostAt(jst("2027-03-10", 23) + 30 * m, a), jst("2027-03-11", 8));
  assert.equal(relaunchPostAt(jst("2027-03-10", 5), a), jst("2027-03-10", 8));
  db().prepare("UPDATE projects SET relaunch_post_at = ? WHERE id = ?").run(toDbTime(jst("2027-03-10", 9)), b);
  assert.equal(relaunchPostAt(jst("2027-03-10", 15), a), jst("2027-03-11", 8));
  assert.equal(relaunchPostAt(jst("2027-03-10", 5), a), jst("2027-03-11", 8));
  // 自分の予定は数えない
  assert.equal(relaunchPostAt(jst("2027-03-10", 15), b), jst("2027-03-10", 15));
  // 前の日の予定を遅れて今日出した作品があれば、今日は埋まっている（緊急停止を朝に解いた など）
  db().prepare("UPDATE projects SET relaunch_post_at = ?, relaunched_at = ? WHERE id = ?").run(toDbTime(jst("2027-03-14", 21)), toDbTime(jst("2027-03-15", 9)), b);
  assert.equal(relaunchPostAt(jst("2027-03-15", 12), a), jst("2027-03-16", 8));
  db().prepare("UPDATE projects SET relaunch_post_at = NULL, relaunched_at = NULL WHERE id = ?").run(b);
  // 出せない時刻の直前でも、次に出せる時刻ちょうどにする（見回りが少し前に来ても、遅らせない）
  assert.equal(relaunchPostAt(jst("2027-03-10", 8) - 30_000, a), jst("2027-03-10", 8));
  assert.equal(relaunchPostAt(jst("2027-03-10", 20) - 30_000, a), jst("2027-03-10", 20));
  // 出せる時刻か
  assert.deepEqual([7, 8, 17, 18, 19, 20, 22, 23].map((h) => relaunchHourOk(jst("2027-03-10", h))), [false, true, true, false, false, true, true, false]);
});

test("出し直し: 差し替わったら、お知らせを出さずに出し直しの枠に入れる。見送られたら出し直しを終えて元の流れに戻す", async () => {
  const id = add();
  await startRelaunch(id, "m", "", askWith(IDEA));
  const dev = db().prepare("SELECT id FROM approvals WHERE project_id = ?").pluck().get(id) as number;
  db().prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(dev);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, lp_version, decided_at) VALUES (?, 'publish', 'x', 'r', 'approved', 4, datetime('now'))").run(id);
  db().prepare("UPDATE projects SET public_version = 4, lp_version = 4 WHERE id = ?").run(id);
  const notes: string[] = [];
  const posts: string[] = [];
  const swapped = jst("2027-03-12", 10);
  await finishHitUpdates({ now: () => swapped, notify: (t) => notes.push(t), post: async (_id, pl) => { posts.push(pl); return null; }, draft: async () => { posts.push("draft"); } });
  assert.equal(posts.length, 0);
  assert.equal(notes.length, 0);
  const p = getProject(id)!;
  // 出せる時刻なら、すぐ（見回りの relaunchDue が投稿する）
  assert.equal(fromDbTime(p.relaunch_post_at!), swapped);
  assert.match(events(id, "relaunch-scheduled")[0], /すぐに出し直しの投稿をして/);
  assert.equal(events(id, "relaunch-scheduled").length, 1);
  // 2回目の見回りでは何もしない
  await finishHitUpdates({ notify: (t) => notes.push(t), post: async () => null, draft: async () => undefined });
  assert.equal(events(id, "relaunch-scheduled").length, 1);

  // 見送られた
  const r = add();
  await startRelaunch(r, "m", "", askWith(IDEA));
  db().prepare("UPDATE approvals SET status = 'rejected' WHERE project_id = ?").run(r);
  db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ?").run(r);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, decided_at) VALUES (?, 'publish', 'x', 'r', 'rejected', datetime('now'))").run(r);
  await finishHitUpdates({ notify: () => undefined, post: async () => null, draft: async () => undefined });
  const q = getProject(r)!;
  assert.ok(q.relaunched_at);
  assert.equal(q.relaunch_post_at, null);
  assert.equal(relaunchWaiting(q), false);
});

test("出し直し: 時刻が来たら投稿して、判定をそこから数え直す。緊急停止中は待つ。頼んでから長く差し替わらない出し直しはあきらめる", async () => {
  const id = add({ publishedDaysAgo: 9 });
  await startRelaunch(id, "m", "", askWith(IDEA));
  db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ?").run(id);
  db().prepare("UPDATE projects SET relaunch_post_at = datetime('now', '-1 minute'), spread_hit = 0 WHERE id = ?").run(id);
  // 試しは、いつ動かしても出せる時刻として扱う（時刻の決まりは上の試しで見る）
  const hourOk = () => true;
  const before = getSettings().killSwitch;
  const posted: [number, string][] = [];
  const post = async (pid: number, announce: string) => { posted.push([pid, announce]); return ["Bluesky", "X（動画付き）"]; };
  saveSettings({ killSwitch: true });
  try {
    assert.equal(await relaunchDue({ post, notify: () => undefined, hourOk }), 0);
  } finally {
    saveSettings({ killSwitch: before });
  }
  // 設定の「大きめの更新」をオフにしている間も待つ
  const hu = getSettings().hitUpdate;
  saveSettings({ hitUpdate: false });
  try {
    assert.equal(await relaunchDue({ post, notify: () => undefined, hourOk }), 0);
  } finally {
    saveSettings({ hitUpdate: hu });
  }
  assert.equal(getProject(id)!.relaunched_at, null);
  assert.equal(await relaunchDue({ post, notify: () => undefined, hourOk }), 1);
  assert.deepEqual(posted, [[id, "遊撃手モード"]]);
  const p = getProject(id)!;
  assert.ok(p.relaunched_at && p.resumed_at);
  assert.equal(p.spread_hit, null);
  assert.equal(relaunchWaiting(p), false);
  assert.match(events(id, "relaunch")[0], /Bluesky・X（動画付き）に投稿しました。判定はここから数え直します/);
  // 2回は出さない
  assert.equal(await relaunchDue({ post, notify: () => undefined, hourOk }), 0);
  assert.equal(posted.length, 1);
  // 出し直しの投稿は1日1件: 今日もう別の作品を出し直したので、次の枠に回す
  const f = add();
  await startRelaunch(f, "m", "", askWith(IDEA));
  db().prepare("UPDATE projects SET relaunch_post_at = datetime('now', '-1 minute') WHERE id = ?").run(f);
  const fail = async () => { throw new Error("Buffer が落ちた"); };
  assert.equal(await relaunchDue({ post: fail, notify: () => undefined, hourOk }), 0);
  assert.equal(getProject(f)!.relaunched_at, null);
  assert.ok(fromDbTime(getProject(f)!.relaunch_post_at!) > Date.now());
  // 次の日になった（前の出し直しは昨日）: 投稿に失敗しても、判定は数え直す
  db().prepare("UPDATE projects SET relaunched_at = datetime('now', '-2 days'), relaunch_post_at = datetime('now', '-2 days') WHERE id = ?").run(id);
  db().prepare("UPDATE projects SET relaunch_post_at = datetime('now', '-1 minute') WHERE id = ?").run(f);
  assert.equal(await relaunchDue({ post: fail, notify: () => undefined, hourOk }), 1);
  assert.ok(getProject(f)!.resumed_at);
  assert.match(events(f, "relaunch")[0], /投稿はできませんでした（Buffer が落ちた）/);
  // 今が出せない時刻（夜中・新作の19時の投稿の前後。緊急停止を解いたのが夜中 など）なら、出さずに次に出せる時刻に回す
  db().prepare("UPDATE projects SET relaunched_at = datetime('now', '-2 days'), relaunch_post_at = datetime('now', '-2 days') WHERE id = ?").run(f);
  const late = add();
  await startRelaunch(late, "m", "", askWith(IDEA));
  // 今日の日本時間18時30分（新作の19時の投稿の前後）に見回ったとする
  const todayJst = new Date(Date.now() + JST).toISOString().slice(0, 10);
  const lateNow = jst(todayJst, 18) + 30 * 60_000;
  db().prepare("UPDATE projects SET relaunch_post_at = ? WHERE id = ?").run(toDbTime(lateNow - 60_000), late);
  assert.equal(await relaunchDue({ post, notify: () => undefined, now: () => lateNow }), 0);
  assert.equal(getProject(late)!.relaunched_at, null);
  assert.equal(fromDbTime(getProject(late)!.relaunch_post_at!), jst(todayJst, 20));
  assert.match(events(late, "relaunch-scheduled").at(-1)!, /今は出せない時刻/);
  // 前の日の分が残っていても（緊急停止で止めていた など）、今日の予定が入っている別の作品から枠を取らず、次の日に回す
  const old = add();
  const planned = add();
  await startRelaunch(old, "m", "", askWith(IDEA));
  await startRelaunch(planned, "m", "", askWith(IDEA));
  db().prepare("UPDATE projects SET relaunch_post_at = NULL WHERE id = ?").run(late);
  db().prepare("UPDATE projects SET relaunch_post_at = datetime('now', '-1 day') WHERE id = ?").run(old);
  const dueNow = Date.now();
  const day = (ms: number) => new Date(ms + JST).toISOString().slice(0, 10);
  db().prepare("UPDATE projects SET relaunch_post_at = ? WHERE id = ?").run(toDbTime(dueNow + 3_600_000), planned);
  if (day(dueNow) === day(dueNow + 3_600_000)) {
    assert.equal(await relaunchDue({ post, notify: () => undefined, hourOk, now: () => dueNow }), 0);
    assert.equal(getProject(old)!.relaunched_at, null);
    assert.ok(day(fromDbTime(getProject(old)!.relaunch_post_at!)) > day(dueNow));
    assert.match(events(old, "relaunch-scheduled").at(-1)!, /予定が入っている/);
  }
  db().prepare("UPDATE projects SET relaunch_post_at = NULL WHERE id IN (?, ?)").run(old, planned);
  // 出し直しの開発待ちそのものが見送られたら、7日を待たずに終える
  const d = add();
  await startRelaunch(d, "m", "", askWith(IDEA));
  db().prepare("UPDATE approvals SET status = 'rejected' WHERE project_id = ? AND kind = 'dev'").run(d);
  // 見送ったあとに依頼した同じ作品の別件（開発待ち）は閉じない
  const otherDev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', '別件', 'r', '{}')").run(d).lastInsertRowid);
  await relaunchDue({ post, notify: () => undefined, hourOk });
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(otherDev), "pending");
  assert.ok(getProject(d)!.relaunched_at);
  assert.equal(relaunchWaiting(getProject(d)!), false);
  assert.match(events(d, "relaunch-end")[0], /開発待ちが見送られた/);
  // 頼んでから RELAUNCH_GIVE_UP_DAYS 日たっても差し替わらない: あきらめ、まだ作っていない出し直しの開発待ちも見送りにする
  const s = add();
  await startRelaunch(s, "m", "", askWith(IDEA));
  db().prepare(`UPDATE projects SET relaunch_at = datetime('now', '-${RELAUNCH_GIVE_UP_DAYS} days', '-1 minute') WHERE id = ?`).run(s);
  await relaunchDue({ post, notify: () => undefined, hourOk });
  assert.ok(getProject(s)!.relaunched_at);
  assert.match(events(s, "relaunch-end")[0], /差し替わらなかった/);
  assert.equal(db().prepare("SELECT status FROM approvals WHERE project_id = ? AND kind = 'dev'").pluck().get(s), "rejected");
  // 作り終えて差し替えの判断待ちになっていても、あきらめたら、いつもの却下と同じ処理で閉じる（判定が止まったままにならないように）
  const w = add();
  await startRelaunch(w, "m", "", askWith(IDEA));
  db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ? AND kind = 'dev'").run(w);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'x', 'r', '{}')").run(w);
  // 同じ作品の別件の判断待ち（あとからできたもの）は閉じない
  const other = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'decision', '別件', 'r', '{}')").run(w).lastInsertRowid);
  db().prepare(`UPDATE projects SET relaunch_at = datetime('now', '-${RELAUNCH_GIVE_UP_DAYS} days', '-1 minute') WHERE id = ?`).run(w);
  await relaunchDue({ post, notify: () => undefined, hourOk });
  assert.deepEqual(db().prepare("SELECT id FROM approvals WHERE project_id = ? AND status = 'pending'").pluck().all(w), [other]);
  // あとの見回りが、閉じた判断待ちを見つけても、記録を重ねない
  await finishHitUpdates({ notify: () => undefined, post: async () => null, draft: async () => undefined });
  assert.equal(events(w, "relaunch-end").length, 1);
  // あきらめたあとに差し替わっても、出し直しの枠は当てない
  db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ? AND kind = 'dev'").run(s);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, lp_version, decided_at) VALUES (?, 'publish', 'x', 'r', 'approved', 4, datetime('now'))").run(s);
  db().prepare("UPDATE projects SET public_version = 4, lp_version = 4 WHERE id = ?").run(s);
  await finishHitUpdates({ notify: () => undefined, post: async () => null, draft: async () => undefined });
  assert.equal(getProject(s)!.relaunch_post_at, null);
});

test("出し直し: 実際に出し直したかは、枠の予定と終わった日時の両方で見る（見送った・あきらめた・足さないと決めたものは出し直していない）", () => {
  assert.equal(relaunchPosted({ relaunch_post_at: "2026-12-28 12:00:00", relaunched_at: "2026-12-28 12:00:00" }), true);
  assert.equal(relaunchPosted({ relaunch_post_at: null, relaunched_at: "2026-12-28 12:00:00" }), false);
  assert.equal(relaunchPosted({ relaunch_post_at: "2026-12-28 12:00:00", relaunched_at: null }), false);
});

test("出し直し: 見送った出し直しのあとに、また当たらず利用率が目標の半分以上なら、もう頼まずに今までどおり AI が判断する", async () => {
  const before = getSettings();
  saveSettings({ fullAuto: true, spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    const id = add({ publishedDaysAgo: 4 });
    db().prepare("UPDATE projects SET relaunch_at = datetime('now', '-5 days'), relaunched_at = datetime('now', '-4 days'), relaunch_post_at = NULL WHERE id = ?").run(id);
    metrics(id, 80, 40);
    await maybeAutoJudge(id).catch(() => undefined);
    assert.equal(db().prepare("SELECT COUNT(*) FROM approvals WHERE project_id = ? AND kind = 'dev'").pluck().get(id), 0);
    assert.match(events(id, "spread-mid")[0] ?? "", /撤退と決めずにAIが判断します/);
  } finally {
    saveSettings({ fullAuto: before.fullAuto, spreadHitPlays: before.spreadHitPlays, spreadHitShares: before.spreadHitShares });
  }
});

test("出し直し: 出し直しを使ったあと、また当たらず利用率が目標の半分以上でも、もう出し直さずに撤退の流れに渡す", async () => {
  const before = getSettings();
  saveSettings({ fullAuto: true, spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    const id = add({ publishedDaysAgo: 4 });
    db().prepare("UPDATE projects SET relaunch_at = datetime('now', '-5 days'), relaunched_at = datetime('now', '-4 days'), relaunch_post_at = datetime('now', '-4 days') WHERE id = ?").run(id);
    metrics(id, 80, 40);
    await maybeAutoJudge(id).catch(() => undefined);
    assert.equal(db().prepare("SELECT COUNT(*) FROM approvals WHERE project_id = ? AND kind = 'dev'").pluck().get(id), 0);
    assert.equal(events(id, "spread-mid").length, 0);
    const p = getProject(id)!;
    assert.notEqual(p.stage, "live");
  } finally {
    saveSettings({ fullAuto: before.fullAuto, spreadHitPlays: before.spreadHitPlays, spreadHitShares: before.spreadHitShares });
  }
});

test("出し直し: 前に「当たらないがよく遊ばれた」と判定された作品は、そのあとの判定で訪問が少なくても出し直しを試す（#107。12/27 に運営者が決めた）", async () => {
  // 前の判定の文から、判定の数字だけを取り出す
  const id = add({ publishedDaysAgo: 8 }); // 集客の期限（7日）を過ぎている
  assert.equal(pastSpreadMid(id), null);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'spread-mid', ?)").run(id, "「広がる」の判定: 3日で訪問137人・遊んだ人120人で、当たりの基準に届かなかったが、利用率が目標の半分以上あるので、撤退と決めずにAIが判断します（深さ）");
  assert.equal(pastSpreadMid(id), "「広がる」の判定: 3日で訪問137人・遊んだ人120人で、当たりの基準に届かなかった");
  db().prepare("UPDATE projects SET judged_at = datetime('now', '-4 days') WHERE id = ?").run(id);
  metrics(id, 5, 1); // 判定のあとは訪問が少ない
  // 試しの中では AI に聞けないので、出し直しを試した印（考えられなかった記録）が残り、今までどおりの流れ（集客の期限で撤退）に戻る
  await maybeAutoJudge(id).catch(() => undefined);
  assert.equal(events(id, "relaunch-error").length, 1);
  assert.equal(getProject(id)!.relaunch_at, null);
  // 今までどおりの流れ（集客の期限で撤退。全自動でなければ撤退の判断を人に回す）に戻っている
  assert.ok(getProject(id)!.stage !== "live" || !!db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'decision' AND status = 'pending'").get(id));
  // 前の判定がない作品は試さない
  const n = add({ publishedDaysAgo: 8 });
  metrics(n, 5, 1);
  await maybeAutoJudge(n).catch(() => undefined);
  assert.equal(events(n, "relaunch-error").length, 0);
  // もう出し直しを使った作品も試さない
  const used = add({ publishedDaysAgo: 8 });
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'spread-mid', 'x')").run(used);
  db().prepare("UPDATE projects SET relaunch_at = datetime('now', '-9 days'), relaunched_at = datetime('now', '-8 days') WHERE id = ?").run(used);
  metrics(used, 5, 1);
  await maybeAutoJudge(used).catch(() => undefined);
  assert.equal(events(used, "relaunch-error").length, 0);
});
