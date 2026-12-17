import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { planPausedForHot } from "../src/lib/plan";
import { designDiffers, redesignWaiting } from "../src/lib/redesign";
import { aimBlocks, announcePublish, asksFirstChannel, pausedDaily, createGate, earlyJudgeDue, getProject, judgePrompt, lastDevDesign, liveCounts, markSpreadBase, maybeAutoJudge, newProjectBlock, resumeProject, slotCounts, spreadJudgeAtMs, spreadMadeToday, spreadResult, spreadRoom, waitingCounts } from "../src/lib/loop";

const add = (opts: { stage?: string; aim?: string | null; publishedDaysAgo?: number; createdDaysAgo?: number } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, created_at)
    VALUES ('t', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'auto', ?, ${opts.publishedDaysAgo === undefined ? "NULL" : `datetime('now', '-${opts.publishedDaysAgo} days')`}, datetime('now', '-${opts.createdDaysAgo ?? 0} days'))`)
    .run(opts.stage ?? "live", opts.aim === undefined ? "spread" : opts.aim).lastInsertRowid);
const metrics = (id: number, visits: number, plays: number, shares: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, date('now'), ?, ?, ?, 0, 'real', 1)").run(id, visits, plays, shares);
const reset = () => db().prepare("DELETE FROM projects").run();
// 結論を付けたときの記録（「広がる」で外れたら撤退にする。12/5 に運営者が決めた）
const concluded = (id: number) => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'conclude' ORDER BY id DESC LIMIT 1").get(id) as { message: string } | undefined)?.message ?? "";

test("広がる: 初めの値は 同時に7件・1日1本・3日で判定・当たりは遊んだ人20人かシェア3件・判定に要る訪問は20人", () => {
  const s = getSettings();
  assert.deepEqual([s.spreadMaxLive, s.spreadPerDay, s.spreadJudgeDays, s.spreadHitPlays, s.spreadHitShares, s.maxLive, s.spreadMinVisits], [7, 1, 3, 20, 3, 2, 20]);
  assert.equal(s.spreadOnPause, true); // 朝会が休む日も「広がる」は作る（12/2 に運営者が決めた）
});

test("広がる: 集客中の上限は、ほかのねらいと別に数える", () => {
  reset();
  add({ aim: "useful" });
  add({ aim: null }); // 前からある案件（ねらいなし）は、ほかのねらいとして数える
  add({ aim: "spread" });
  add({ aim: "spread", stage: "hold" });
  assert.deepEqual(liveCounts(), { normal: 2, spread: 1 });
  // ほかのねらいは上限（2件）なので作らないが、「広がる」は作れる
  const b = aimBlocks();
  assert.ok(b.useful && b.return && b.demand && !b.spread);
  assert.equal(newProjectBlock(), null);
  assert.equal(spreadRoom(), 6);
});

test("広がる: 毎日の自動は1日1本まで（人が頼んだときは1日の上限で止めない）。同時の上限も見る", () => {
  reset();
  add({ aim: "spread", stage: "rejected" }); // 今日作って見送ったものも数える
  assert.equal(spreadMadeToday(), 1);
  assert.match(aimBlocks({ daily: true }).spread ?? "", /今日の「広がる」の案件は、もう1件作りました/);
  assert.equal(aimBlocks().spread, undefined);
  assert.equal(spreadRoom({ daily: true }), 0);
  // 昨日の分は数えない
  reset();
  add({ aim: "spread", createdDaysAgo: 2 });
  assert.equal(spreadMadeToday(), 0);
  assert.equal(spreadRoom({ daily: true }), 1);
  // 同時の上限
  saveSettings({ spreadMaxLive: 1 });
  assert.match(aimBlocks().spread ?? "", /「広がる」の案件が集客中1件で、集客中の上限（1件）/);
  assert.equal(spreadRoom(), 0);
  saveSettings({ spreadMaxLive: 7 });
});

test("広がる: 3日たつまでは判定しない。当たらず、利用率も目標の半分未満なら、承認なしで撤退（結論を付ける。ブラウザだけで動くツールのページは公開のまま。12/5 に運営者が決めた）", async () => {
  reset();
  // 承認なしで撤退にするのは、全自動の自動モードの案件（そうでなければ、撤退の判断を人に回す。conclude.test.ts）
  saveSettings({ fullAuto: true });
  const early = add({ publishedDaysAgo: 2 });
  metrics(early, 50, 3, 0);
  assert.equal(await maybeAutoJudge(early), false);
  assert.equal(getProject(early)!.stage, "live");

  // 遊んだ人9人・訪問80人（利用率11%。目標30%の半分に届かない）
  const miss = add({ publishedDaysAgo: 4 });
  metrics(miss, 80, 9, 2);
  assert.deepEqual(spreadResult(getProject(miss)!), { plays: 9, shares: 2, hit: false });
  assert.equal(await maybeAutoJudge(miss), true);
  const p = getProject(miss)!;
  assert.equal(p.stage, "killed");
  assert.ok(p.end_reason);
  assert.match(concluded(miss), /遊んだ人9人・シェア2件・利用率11%/);
  // 判定の結果を残す（当たりから学ぶ）
  assert.equal(p.spread_hit, 0);
  // 判断待ちは作らない
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM approvals WHERE project_id = ?").get(miss) as { n: number }).n, 0);
});

test("広がる: 当たりの基準に届かなくても、訪問が下限以上で利用率が目標以上なら当たり。目標の半分以上なら撤退にせず AI が判断する（12/5 に運営者が決めた）", async () => {
  saveSettings({ fullAuto: true });
  // 訪問21人・遊んだ人11人（52%）: 当たりとして判断へ（テストでは AI のキーがないので、判断の途中で止まる）
  const high = add({ publishedDaysAgo: 4 });
  metrics(high, 21, 11, 0);
  await maybeAutoJudge(high).catch(() => undefined);
  assert.equal(getProject(high)!.spread_hit, 1);
  assert.equal(getProject(high)!.stage, "live");
  // 訪問80人・遊んだ人19人（24%）: 当たらないが、撤退にせず AI が判断する
  const mid = add({ publishedDaysAgo: 4 });
  metrics(mid, 80, 19, 2);
  await maybeAutoJudge(mid).catch(() => undefined);
  assert.equal(getProject(mid)!.stage, "live");
  assert.equal(getProject(mid)!.spread_hit, 0);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'spread-mid'").get(mid));
  // AI への指示には、撤退と決めずに判断する理由を書く
  assert.match(judgePrompt(getProject(mid)!, "spread-mid").system, /当たりの基準には届かなかったが、利用率が目標の半分（15%）以上ある/);
});

test("広がる: 遊んだ人かシェアのどちらかが基準以上なら当たり", () => {
  const a = add();
  metrics(a, 30, 20, 0);
  assert.equal(spreadResult(getProject(a)!).hit, true);
  const b = add();
  metrics(b, 10, 2, 3);
  assert.equal(spreadResult(getProject(b)!).hit, true);
});

test("広がる: シェアの線を 0 にすると、遊んだ人だけで見る。公開サイトの中でほかの作品から回ってきて遊んだ人は数えない（12/17 に運営者が決めた）", () => {
  const before = getSettings();
  saveSettings({ spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    // シェアが多くても、遊んだ人が300人に届かなければ当たりにしない
    const shared = add();
    metrics(shared, 200, 150, 20);
    assert.deepEqual(spreadResult(getProject(shared)!), { plays: 150, shares: 20, hit: false });
    const many = add();
    metrics(many, 400, 320, 0);
    assert.equal(spreadResult(getProject(many)!).hit, true);
    // 遊んだ人320人のうち、公開サイトの中で回ってきて遊んだ人が40人なら、280人で当たりにしない
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
    db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, 'site', '', 50, 40)").run(many, today);
    assert.deepEqual(spreadResult(getProject(many)!), { plays: 280, shares: 0, hit: false });
  } finally {
    saveSettings({ spreadHitPlays: before.spreadHitPlays, spreadHitShares: before.spreadHitShares });
  }
});

test("広がる: シェアの線が 0 なら、訪問と利用率では当たりにしない（利用率が目標の半分以上なら AI が判断するのは同じ。PR #475 の ai-review の指摘）", async () => {
  const before = getSettings();
  saveSettings({ fullAuto: true, spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    // 訪問21人・遊んだ人11人（52%）: シェアの線があれば当たりだが、遊んだ人だけで見るので当たりにしない
    const high = add({ publishedDaysAgo: 4 });
    metrics(high, 21, 11, 0);
    await maybeAutoJudge(high).catch(() => undefined);
    assert.equal(getProject(high)!.spread_hit, 0);
    assert.equal(getProject(high)!.stage, "live");
    assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'spread-mid'").get(high) as { message: string }).message, /当たりの基準（遊んだ人300人以上）に届かなかった/);
  } finally {
    saveSettings({ fullAuto: before.fullAuto, spreadHitPlays: before.spreadHitPlays, spreadHitShares: before.spreadHitShares });
  }
});

test("広がる: 回ってきて遊んだ人は、遊んだ人と同じ区間で引く（起点と同じ日の、起点より前の分は引かない。PR #475 の ai-review の指摘）", () => {
  const before = getSettings();
  saveSettings({ spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    const id = add({ publishedDaysAgo: 4 });
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
    // 起点の前に、回ってきて40人が遊んだ
    metrics(id, 50, 40, 0);
    db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, 'site', '', 50, 40)").run(id, today);
    db().prepare("UPDATE projects SET judged_at = datetime('now', '-1 minute') WHERE id = ?").run(id);
    markSpreadBase(id);
    // 起点のあと、外から320人が遊んだ（回ってきた人は増えていない）
    db().prepare("UPDATE metrics SET visits = 450, signups = 360 WHERE project_id = ?").run(id);
    assert.deepEqual(spreadResult(getProject(id)!), { plays: 320, shares: 0, hit: true });
    // 起点のあとに回ってきた人は引く
    db().prepare("UPDATE lp_channel_days SET conv = 70 WHERE project_id = ?").run(id);
    assert.deepEqual(spreadResult(getProject(id)!), { plays: 290, shares: 0, hit: false });
  } finally {
    saveSettings({ spreadHitPlays: before.spreadHitPlays, spreadHitShares: before.spreadHitShares });
  }
});

test("広がる（PR #85 の ai-review の指摘）: 集客に戻したら、戻したあとの遊んだ人とシェアだけで次の判定をする", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 80, 9, 2);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(getProject(id)!.stage, "killed");
  // 前の決まりでお休みにしていた案件を、集客に戻したとする
  db().prepare("UPDATE projects SET stage = 'hold' WHERE id = ?").run(id);
  // 戻したあとに1人だけ遊んでも、累計（20人）では当たりにしない
  resumeProject(id);
  metrics(id, 25, 1, 0);
  assert.deepEqual(spreadResult(getProject(id)!), { plays: 1, shares: 0, hit: false });
  // 戻したあと3日たったら、その分だけで判定して、撤退にする
  db().prepare("UPDATE projects SET resumed_at = datetime('now', '-4 days') WHERE id = ?").run(id);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(getProject(id)!.stage, "killed");
  assert.match(concluded(id), /遊んだ人1人・シェア0件/);
});

test("広がる: 初めて公開したときに、最初の届け方を運営者に頼まない（ほかのねらいは今までどおり頼む）", () => {
  assert.equal(asksFirstChannel({ first_channel: "コミュニティに紹介（2か所）", aim: "spread" }), false);
  assert.equal(asksFirstChannel({ first_channel: "コミュニティに紹介（2か所）", aim: "useful" }), true);
  assert.equal(asksFirstChannel({ first_channel: "コミュニティに紹介（2か所）", aim: null }), true);
  assert.equal(asksFirstChannel({ first_channel: null, aim: "useful" }), false);
});

test("広がる（PR #85 の ai-review の指摘）: 案件を作る直前に上限を確かめ直し、作るたびに残りを減らす", () => {
  // 会議の前は「広がる」をあと2件作れた。会議の間に、お休みの1件を集客に戻して、残りは1件になった
  saveSettings({ spreadMaxLive: slotCounts().spread + 2, spreadPerDay: 100 });
  add({ aim: "spread", createdDaysAgo: 3 });
  const gate = createGate({ daily: true });
  assert.equal(gate("spread"), null);
  assert.match(gate("spread") ?? "", /今回作ってよい「広がる」の件数に達しています/);
  // ほかのねらいは、集客中の上限で確かめる
  saveSettings({ maxLive: 0 });
  assert.match(createGate()("useful") ?? "", /「広がる」以外の案件が集客中/);
  saveSettings({ spreadMaxLive: 7, spreadPerDay: 1, maxLive: 2 });
});

test("広がる（提案箱 #105）: 朝会の試しが開いている間は、日数が過ぎても試しの判定日時まで判定しない（延ばしたあとも）", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 30, 1, 0); // 訪問は下限（20人）以上（訪問が少ないときの延長は、提案箱 #106 のテストで見る）
  const trial = db().prepare(`INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits)
    VALUES (1, ?, datetime('now', '-1 hours'), 'Xで紹介すると利用が出るか', 'X夜に紹介', 'conversions', datetime('now', '+71 hours'), 72, 20)`).run(id).lastInsertRowid;
  assert.equal(await maybeAutoJudge(id), false);
  assert.equal(getProject(id)!.stage, "live");
  // 判定日時が過ぎても、延ばした（judge_at が先になった）なら待つ
  db().prepare("UPDATE plan_trials SET judge_at = datetime('now', '+24 hours'), extended = 1 WHERE id = ?").run(trial);
  assert.equal(await maybeAutoJudge(id), false);
  // 閉じた試しは見ない（判定日時がまだ先でも）
  db().prepare("UPDATE plan_trials SET status = 'expired' WHERE id = ?").run(trial);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(getProject(id)!.stage, "killed");
});

test("広がる（提案箱 #105）: 試しの判定日時が過ぎたら、試しが開いたままでも判定する", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 30, 1, 0);
  db().prepare(`INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits)
    VALUES (1, ?, datetime('now', '-73 hours'), 'q', 'c', 'conversions', datetime('now', '-1 hours'), 72, 20)`).run(id);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(getProject(id)!.stage, "killed");
});

test("広がる（PR #225 の ai-review の指摘）: 公開が前回の判断より新しいときは、公開から数える", async () => {
  const id = add({ publishedDaysAgo: 1 });
  db().prepare("UPDATE projects SET judged_at = datetime('now', '-10 days') WHERE id = ?").run(id);
  metrics(id, 10, 1, 0);
  const p = getProject(id)!;
  const at = spreadJudgeAtMs(p)!;
  const published = Date.parse(`${p.published_at!.replace(" ", "T")}Z`);
  assert.equal(at, published + getSettings().spreadJudgeDays * 86_400_000);
  // 前回の判断から日数が過ぎていても、公開から日数がたつまでは判定しない
  assert.equal(await maybeAutoJudge(id), false);
  assert.equal(getProject(id)!.stage, "live");
  // 再開が公開より新しければ、再開から数える
  db().prepare("UPDATE projects SET resumed_at = datetime('now', '-12 hours') WHERE id = ?").run(id);
  const r = getProject(id)!;
  assert.equal(spreadJudgeAtMs(r), Date.parse(`${r.resumed_at!.replace(" ", "T")}Z`) + getSettings().spreadJudgeDays * 86_400_000);
});

test("広がる（PR #225 の ai-review の指摘）: 公開が前回の判断より新しい既存の案件は、遊んだ人・シェアも公開の日から数える", () => {
  const id = add({ publishedDaysAgo: 1 });
  // 前回の判断のときに覚えた累計（公開より前。覚えた日時は判断と同じ）
  db().prepare("UPDATE projects SET judged_at = datetime('now', '-10 days'), spread_base_plays = 2, spread_base_shares = 0, spread_base_at = datetime('now', '-10 days') WHERE id = ?").run(id);
  const ins = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, 10, ?, ?, 0, 'real', 1)");
  const jst = (daysAgo: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() - daysAgo * 86_400_000));
  ins.run(id, jst(12), 2, 0); // 前回の判断より前
  ins.run(id, jst(5), 15, 2); // 前回の判断と公開のあいだ（公開前の数字）
  ins.run(id, jst(0), 4, 1); // 公開のあと
  assert.deepEqual(spreadResult(getProject(id)!), { plays: 4, shares: 1, hit: false });
  // 覚えた日時のない前からの累計も、公開が起点なら数え直す
  db().prepare("UPDATE projects SET spread_base_at = NULL WHERE id = ?").run(id);
  assert.deepEqual(spreadResult(getProject(id)!), { plays: 4, shares: 1, hit: false });
  // 起点のあとに覚えた累計（判断・再開・公開のとき）は、そのまま使う
  db().prepare("UPDATE projects SET spread_base_plays = 20, spread_base_shares = 2, spread_base_at = datetime('now') WHERE id = ?").run(id);
  assert.deepEqual(spreadResult(getProject(id)!), { plays: 1, shares: 1, hit: false });
});

test("広がる（提案箱 #106）: 訪問が少ないうちは外れとせず、判定を1回だけ延ばす。延ばしても届かなければ、外れに数えずにお休み", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 12, 1, 0);
  const at = spreadJudgeAtMs(getProject(id)!)!;
  // 1回目: 延ばして、集客は続ける（判断はしていないので false）
  assert.equal(await maybeAutoJudge(id), false);
  let p = getProject(id)!;
  assert.equal(p.stage, "live");
  assert.equal(p.spread_hit, null);
  assert.equal(spreadJudgeAtMs(p), at + getSettings().spreadJudgeDays * 86_400_000);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'spread-extend'").get(id));
  // 延ばした日数がたつまでは、判定しない
  assert.equal(await maybeAutoJudge(id), false);
  // 延ばした日数がたっても訪問が届かなければ、お休み（理由を書き分け、外れには数えない）
  db().prepare("UPDATE projects SET published_at = datetime('now', '-7 days'), spread_extended = datetime('now', '-7 days') WHERE id = ?").run(id);
  assert.equal(await maybeAutoJudge(id), true);
  p = getProject(id)!;
  assert.equal(p.stage, "hold");
  assert.equal(p.spread_hit, null);
  assert.match(p.hold_reason ?? "", /訪問が少なく（20人未満）判断できなかった/);
});

test("広がる（提案箱 #106）: 延ばしたあと訪問が届いて当たらなければ、外れとして数える", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 12, 1, 0);
  assert.equal(await maybeAutoJudge(id), false);
  db().prepare("UPDATE projects SET published_at = datetime('now', '-7 days'), spread_extended = datetime('now', '-7 days') WHERE id = ?").run(id);
  metrics(id, 15, 2, 0);
  assert.equal(await maybeAutoJudge(id), true);
  const p = getProject(id)!;
  assert.equal(p.spread_hit, 0);
  assert.equal(p.stage, "killed");
  assert.match(concluded(id), /6日で訪問27人・遊んだ人3人/);
});

test("広がる（提案箱 #106）: 下限が0なら延ばさない", async () => {
  saveSettings({ spreadMinVisits: 0 });
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 3, 0, 0);
  assert.equal(await maybeAutoJudge(id), true);
  assert.equal(getProject(id)!.spread_hit, 0);
  saveSettings({ spreadMinVisits: 20 });
});

test("広がる（PR #228 のレビューの指摘）: 前回の判定の結果が残っていても、訪問が少なくて延ばす・お休みにするときは、結果を空に戻す", async () => {
  for (const prev of [1, 0]) {
    const id = add({ publishedDaysAgo: 4 });
    // 前の起点で判定した結果と、前の起点で延ばした記録が残っている（そのあと公開し直して、起点が変わった）
    db().prepare("UPDATE projects SET spread_hit = ?, spread_extended = datetime('now', '-30 days') WHERE id = ?").run(prev, id);
    metrics(id, 12, 1, 0);
    // 延ばすとき
    assert.equal(await maybeAutoJudge(id), false);
    assert.equal(getProject(id)!.stage, "live");
    assert.equal(getProject(id)!.spread_hit, null);
    // 延ばしたあとに結果が入っていても（ほかの経路で書かれても）、延ばしたあとも訪問が届かずにお休みにするときは空にする
    db().prepare("UPDATE projects SET spread_hit = ?, published_at = datetime('now', '-7 days'), spread_extended = datetime('now', '-7 days') WHERE id = ?").run(prev, id);
    assert.equal(await maybeAutoJudge(id), true);
    const p = getProject(id)!;
    assert.equal(p.stage, "hold");
    assert.equal(p.spread_hit, null);
  }
});

test("広がる: 判定の日に遊んだ人もシェアも0なら、延ばさずにお休み（外れには数えない。12/2 に運営者が決めた）", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 12, 0, 0);
  assert.equal(await maybeAutoJudge(id), true);
  const p = getProject(id)!;
  assert.equal(p.stage, "hold");
  assert.equal(p.spread_hit, null);
  assert.match(p.hold_reason ?? "", /遊んだ人0人・シェア0件で、反応がなかった/);
  assert.equal(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'spread-extend'").get(id), undefined);
});

test("反応のない案件の早めの判断: 広がる以外は、日数の目安の半分か3日の短いほうで利用が0なら判断する。利用があれば・最初の届け方を待っていれば・広がる・育てる段階なら待つ（12/2 に運営者が決めた）", () => {
  const id = add({ aim: "useful", publishedDaysAgo: 6 });
  const p = getProject(id)!;
  const since = p.published_at!;
  const now = Date.parse(`${since.replace(" ", "T")}Z`);
  const day = (d: number) => new Date(now + 9 * 3_600_000 + d * 86_400_000).toISOString().slice(0, 10);
  const rows = [{ day: day(0), signups: 0, visits: 0 }, { day: day(3), signups: 0, visits: 0 }];
  // 目安10日なら、半分（5日）より短い3日で判断する（12/5 に運営者が決めた）。目安4日なら半分の2日
  assert.equal(earlyJudgeDue(p, rows, since, 10, now + 2.9 * 86_400_000), false);
  assert.equal(earlyJudgeDue(p, rows, since, 10, now + 3 * 86_400_000), true);
  assert.equal(earlyJudgeDue(p, rows, since, 4, now + 1.9 * 86_400_000), false);
  assert.equal(earlyJudgeDue(p, rows, since, 4, now + 2 * 86_400_000), true);
  // 起点の日からの利用があり、公開からの利用率が目標（30%）の半分以上なら待つ（起点より前の利用は、反応があったかには数えない）
  assert.equal(earlyJudgeDue(p, [...rows, { day: day(2), signups: 1, visits: 2 }], since, 10, now + 5 * 86_400_000), false);
  assert.equal(earlyJudgeDue(p, [...rows, { day: day(-3), signups: 4, visits: 4 }], since, 10, now + 5 * 86_400_000), true);
  // 利用があっても、公開からの利用率が目標の半分（15%）未満なら判断する（12/13 に運営者が決めた。#85 は訪問14人・利用1人で、判断の日の利用1件のために14日待つことになっていた）
  assert.equal(earlyJudgeDue(p, [...rows, { day: day(-3), signups: 0, visits: 10 }, { day: day(0), signups: 1, visits: 4 }], since, 10, now + 5 * 86_400_000), true);
  assert.equal(earlyJudgeDue(p, [...rows, { day: day(-3), signups: 0, visits: 3 }, { day: day(0), signups: 1, visits: 3 }], since, 10, now + 5 * 86_400_000), false, "1/6 は約17%で半分以上");
  // 広がる・育てる段階・起点がないなら、早めには判断しない
  assert.equal(earlyJudgeDue({ ...p, aim: "spread" }, rows, since, 10, now + 9 * 86_400_000), false);
  assert.equal(earlyJudgeDue({ ...p, growth_phase: 1 }, rows, since, 10, now + 9 * 86_400_000), false);
  assert.equal(earlyJudgeDue(p, rows, undefined, 10, now + 9 * 86_400_000), false);
  // 企画で決めた最初の届け方が、まだ（提案箱で開いたまま）なら待つ。やったら判断する
  db().prepare("UPDATE projects SET first_channel = 'X の #個人開発' WHERE id = ?").run(id);
  const req = Number(db().prepare("INSERT INTO plan_requests (project_id, target, source, scene, title, why, status) VALUES (?, 'human', 'plan', '公開', '「t」を、対象の人がいる場所に届ける', 'w', 'open')").run(id).lastInsertRowid);
  const q = getProject(id)!;
  assert.equal(asksFirstChannel(q), true);
  assert.equal(earlyJudgeDue(q, rows, since, 10, now + 5 * 86_400_000), false);
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now') WHERE id = ?").run(req);
  assert.equal(earlyJudgeDue(q, rows, since, 10, now + 5 * 86_400_000), true);
});

test("広がる: 訪問が下限（20人）に届いていて、遊んだ人もシェアも0なら、外れとして数える（訪問が十分あって誰も遊ばなかったため。PR #287 の ai-review の指摘）", async () => {
  const id = add({ publishedDaysAgo: 4 });
  metrics(id, 20, 0, 0);
  assert.equal(await maybeAutoJudge(id), true);
  const p = getProject(id)!;
  assert.equal(p.stage, "killed");
  assert.equal(p.spread_hit, 0);
});

test("早めの判断: AI には、日数での判断と同じく、最初の届け方をやっていない・見送ったなら届け方の問題として扱うと伝える（PR #287 の ai-review の指摘）", () => {
  const id = add({ aim: "useful", publishedDaysAgo: 6 });
  const p = getProject(id)!;
  for (const t of ["early", "slow"] as const) assert.match(judgePrompt(p, t).system, /最初の届け方をまだやっていない（または見送った）なら、需要の問題ではなく届け方の問題として扱い/);
  assert.match(judgePrompt(p, "early").system, /早めに判断する/);
  assert.match(judgePrompt(p, "early").system, /公開（または前回の判断・集客の再開）から/); // 起点には再開も入る（PR #287 の ai-review の指摘）
});

test("朝会が新しい案件を休む日: 設定がオンなら「広がる」以外だけを休み、「広がる」は作る。オフ・当たりの兆し・「広がる」を出せない日は、すべて休む（12/2 に運営者が決めた）", () => {
  const base = { spreadOnPause: true, blocks: {}, used: ["spread", "useful", "return", "demand"] as const, hot: false };
  const r = pausedDaily("届かない", base);
  assert.ok("blocks" in r);
  assert.equal(r.blocks.spread, undefined);
  for (const a of ["useful", "return", "demand"] as const) assert.match(r.blocks[a] ?? "", /新しい案件づくりを休むと決めた/);
  // 先に別の理由で止まっていたねらいは、その理由のまま
  const r2 = pausedDaily("届かない", { ...base, blocks: { useful: "集客中が上限" } });
  assert.ok("blocks" in r2 && r2.blocks.useful === "集客中が上限");
  for (const o of [{ spreadOnPause: false }, { hot: true }, { blocks: { spread: "「広がる」の枠がいっぱい" } }, { used: ["useful"] as const }]) {
    const x = pausedDaily("届かない", { ...base, ...o });
    assert.ok("skip" in x, JSON.stringify(o));
    assert.match(x.skip, /今日の計画で、新しい案件づくりを休むと決めたため休みました（届かない）/);
  }
  // 配分がすべて0は「どのねらいも同じ重さ」の意味（ふだんの日と同じ）なので、「広がる」も作る。「広がる」の配分だけが0なら休む（上の used: ["useful"]）
  assert.ok("blocks" in pausedDaily("届かない", { ...base, used: [] }));
});

test("当たりの兆しで休む日: 毎日の自動実行の時点の数字ではなく、朝会が当たりの兆しで休むと決めたかを見る（PR #289 の ai-review の指摘）", () => {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
  const put = (pauseNew: number, content: object) => {
    db().prepare("DELETE FROM daily_plans WHERE day = ?").run(day);
    db().prepare("INSERT INTO daily_plans (day, model_id, content, pause_new) VALUES (?, 'claude', ?, ?)").run(day, JSON.stringify(content), pauseNew);
  };
  put(1, { pause_reason: "当たりの兆し（#5 x: 昨日跳ねた）。新しい案件づくりを休み、この案件に集中する", pause_hot: true });
  assert.equal(planPausedForHot(), true);
  put(1, { pause_reason: "当たりの兆し（#5 x: 昨日跳ねた）。新しい案件づくりを休み、この案件に集中する" }); // 印のない前の計画
  assert.equal(planPausedForHot(), true);
  put(1, { pause_reason: "ネックは「届かない」" });
  assert.equal(planPausedForHot(), false);
  // 新しい計画は印を必ず残すので、印が false なら、休む理由の書き出しが同じでも当たりの兆しと見ない（PR #289 の ai-review の指摘）
  put(1, { pause_reason: "当たりの兆し（とAIが書いた）", pause_hot: false });
  assert.equal(planPausedForHot(), false);
  put(0, { pause_reason: "", pause_hot: true });
  assert.equal(planPausedForHot(), false);
  db().prepare("DELETE FROM daily_plans WHERE day = ?").run(day);
});

test("当たりの兆しで休む日: 宣伝も直しも予定にない兆しの案件が1件でもある日は、「広がる」までは休まない（12/4 に運営者が決めた）", () => {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
  const clear = () => {
    db().prepare("DELETE FROM plan_tasks WHERE plan_id IN (SELECT id FROM daily_plans WHERE day = ?)").run(day);
    db().prepare("DELETE FROM daily_plans WHERE day = ?").run(day);
  };
  // tasks: [種類, 案件の番号, 状態]
  const put = (tasks: [string, number | null, string][]) => {
    clear();
    const content = { pause_reason: "当たりの兆し（#78 石割り: 昨日跳ねた）。新しい案件づくりを休み、この案件に集中する", pause_hot: true, hot_ids: [78, 64] };
    const id = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content, pause_new) VALUES (?, 'gpt-6.2-sol', ?, 1)").run(day, JSON.stringify(content)).lastInsertRowid);
    for (const [kind, pid, status] of tasks) {
      db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, project_id, angle, reason, status) VALUES (?, '21:00', ?, 'x', ?, 'a', 'r', ?)").run(id, kind, pid, status);
    }
  };
  // 兆しの案件にも何もせず、ほかの案件の宣伝と普通の投稿だけ → 「広がる」は作る
  put([["plain", null, "pending"], ["promo", 99, "pending"]]);
  assert.equal(planPausedForHot(), false);
  // 12/4 の計画: 兆しの #64 には宣伝があるが、いちばん跳ねた #78 には何もしない → 「広がる」は作る
  put([["plain", null, "pending"], ["promo", 64, "pending"]]);
  assert.equal(planPausedForHot(), false);
  // 兆しの案件それぞれに宣伝か直しがある（直しは済んだものも数える）→ 「広がる」も休む
  put([["promo", 64, "pending"], ["improve", 78, "done"]]);
  assert.equal(planPausedForHot(), true);
  // 兆しの案件の宣伝を、運営者が取りやめた → その案件には何もしないので「広がる」は作る
  put([["promo", 64, "pending"], ["promo", 78, "cancelled"]]);
  assert.equal(planPausedForHot(), false);
  // 予定が1件もない
  put([]);
  assert.equal(planPausedForHot(), false);
  // 毎日の自動実行の判定: 兆しで休まない日は、「広がる」以外だけを休む
  const r = pausedDaily("当たりの兆し", { spreadOnPause: true, blocks: {}, used: [], hot: planPausedForHot() });
  assert.ok("blocks" in r && !r.blocks.spread && !!r.blocks.useful);
  clear();
});

// 作っている途中・公開待ちの案件と、空き待ちのお休みも、集客中の上限に数える（12/6 に運営者が決めた。作っている途中の案件が公開されると上限を超えていたため）
test("広がる: 作っている途中・空き待ちのお休みも上限に数え、人の作業待ちで止まっている案件は数えない", () => {
  // 前のテストの案件は消さずに、今の数を土台にして数える
  const base = slotCounts();
  const baseWait = waitingCounts().spread;
  saveSettings({ spreadMaxLive: base.spread + baseWait + 3, spreadPerDay: 100 });
  const ids: number[] = [];
  ids.push(add({ stage: "live" }));
  const making = add({ stage: "lp" });
  ids.push(making);
  // 人の作業待ちで止まっている案件は、枠をふさがない
  const needs = add({ stage: "idea" });
  ids.push(needs);
  db().prepare("UPDATE projects SET needs = '[\"storage\"]', needs_done = 0 WHERE id = ?").run(needs);
  assert.equal(slotCounts().making.spread, base.making.spread + 1);
  assert.equal(slotCounts().spread, base.spread + 2);
  assert.equal(spreadRoom(), 1);
  assert.equal(aimBlocks().spread, undefined);
  // 空き待ちのお休みが1件あると、新しい「広がる」より先に戻すので、作れない
  const waiting = add({ stage: "hold" });
  ids.push(waiting);
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', datetime('now', '-9 days'))").run(waiting);
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold-review-wait', 'm', datetime('now', '-1 days'))").run(waiting);
  assert.equal(waitingCounts().spread, baseWait + 1);
  assert.equal(spreadRoom(), 0);
  assert.match(aimBlocks().spread ?? "", /空きを待っているお休み\d+件で、集客中の上限（\d+件）に達しています（空き待ちのお休みを、新しい案件より先に集客へ戻す）/);
  // お休みにし直した（空き待ちの記録より新しいお休み）ものは、空き待ちに数えない
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', datetime('now', '+1 seconds'))").run(waiting);
  assert.equal(waitingCounts().spread, baseWait);
  // 作っていた案件が公開されても、数は変わらない（公開で上限を超えない）
  db().prepare("UPDATE projects SET stage = 'live' WHERE id = ?").run(making);
  assert.equal(slotCounts().spread, base.spread + 2);
  db().prepare(`DELETE FROM events WHERE project_id IN (${ids.join(",")})`).run();
  db().prepare(`DELETE FROM projects WHERE id IN (${ids.join(",")})`).run();
  saveSettings({ spreadMaxLive: 7, spreadPerDay: 1 });
});

test("広がる: 設計書から作り直した版を公開したら、判定をそこから数え直す（前の版の日数と数字で、すぐお休みにしない。#90・12/8）", async () => {
  const keep = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, fetch: globalThis.fetch, s: getSettings() };
  process.env.SUPABASE_URL = "https://sb.example.org";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
  saveSettings({ autoPost: false, playVideoOnPublish: false });
  let fail = true;
  globalThis.fetch = (async () => new Response(fail ? JSON.stringify({ message: "boom" }) : null, { status: fail ? 400 : 201, headers: { "content-type": "application/json" } })) as typeof fetch;
  // 第4版（公開中）と第5版（新しい版）を、それぞれの設計書の開発待ちから作る
  const old = (design: string) => {
    const id = add({ publishedDaysAgo: 4 });
    db().prepare("UPDATE projects SET lp = '{}', lp_version = 5, public_slug = 'p', public_version = 4, site_category_auto = 'game' WHERE id = ?").run(id);
    for (const [version, d, days] of [[4, "平面", 5], [5, design, 1]] as const) {
      db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, payload, decided_at) VALUES (?, 'dev', 'p', 'r', 'approved', ?, datetime('now', ?))").run(id, JSON.stringify({ design: d }), `-${days} days`);
      db().prepare("INSERT INTO lp_versions (project_id, version, lp, created_at) VALUES (?, ?, '{}', datetime('now', ?, '+5 minutes'))").run(id, version, `-${days} days`);
    }
    metrics(id, 2, 0, 0);
    return id;
  };
  try {
    // 公開に失敗したら、印を残し、判定の起点と数字は変えない。公開できるまでは判定しない（PR #358 の ai-review の指摘）
    const id = old("立体");
    assert.equal(redesignWaiting(getProject(id)!), true);
    const origin = () => { const p = getProject(id)!; return [redesignWaiting(p), p.resumed_at, p.judged_visits, p.spread_base_at, spreadJudgeAtMs(p)]; };
    const was = origin();
    await announcePublish(id);
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'publish-error'").get(id));
    assert.deepEqual(origin(), was);
    assert.equal(await maybeAutoJudge(id), false);
    assert.equal(getProject(id)!.stage, "live");
    fail = false;
    await announcePublish(id);
    const p = getProject(id)!;
    assert.deepEqual([redesignWaiting(p), p.public_version, p.judged_visits], [false, 5, 2]);
    assert.ok(spreadJudgeAtMs(p)! > Date.now() + 2.9 * 86_400_000, "公開から3日後に判定する");
    assert.equal(await maybeAutoJudge(id), false);
    assert.equal(getProject(id)!.stage, "live");
    // 作り直している間に、今の版をもう一度公開しても（イラストの描き直しなど）、数え直さない
    const same = old("立体");
    db().prepare("UPDATE projects SET lp_version = 4 WHERE id = ?").run(same);
    await announcePublish(same);
    assert.equal(getProject(same)!.resumed_at, null);
    // ふつうの直しでは数え直さない（これまでどおり）
    const fix = old("平面");
    await announcePublish(fix);
    assert.ok(spreadJudgeAtMs(getProject(fix)!)! < Date.now());
    assert.equal(await maybeAutoJudge(fix), true);
    assert.equal(getProject(fix)!.stage, "hold");
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ autoPost: keep.s.autoPost, playVideoOnPublish: keep.s.playVideoOnPublish });
    if (keep.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = keep.url;
    if (keep.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = keep.key;
  }
});

test("設計書から作り直した版か: 版ができるまでに最後に入れたツールの設計書で見分ける（見送り・返事待ち・設計書のない版では、作り直しとみなさない）", () => {
  const id = add({ publishedDaysAgo: 9 });
  const dev = (design: string | null, status: string, days: number) => db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, payload, decided_at) VALUES (?, 'dev', 'p', 'r', ?, ?, datetime('now', ?))").run(id, status, JSON.stringify({ design }), `-${days} days`);
  const version = (v: number, days: number, html = `第${v}版`) => db().prepare("INSERT INTO lp_versions (project_id, version, lp, created_at) VALUES (?, ?, ?, datetime('now', ?))").run(id, v, JSON.stringify({ tool: { html } }), `-${days} days`);
  version(1, 9); // 設計書のない版
  dev("平面", "approved", 8); version(2, 7);
  dev("立体A", "rejected", 6); dev("立体B", "revised", 6); dev("平面", "approved", 5); version(3, 4);
  dev("立体", "approved", 3); version(4, 2); version(5, 1, "第4版"); // 第5版は、紹介ページだけの直し
  dev("次", "pending", 0);
  assert.deepEqual([designDiffers(id, 1, 2), designDiffers(id, 2, 3), designDiffers(id, 3, 4), designDiffers(id, 4, 5), designDiffers(id, 5, 2), designDiffers(id, 9, 4)], [false, false, true, false, true, false]);
  db().prepare("UPDATE projects SET lp_version = 4, public_version = 3 WHERE id = ?").run(id);
  assert.equal(redesignWaiting(getProject(id)!), false, "公開していない");
  db().prepare("UPDATE projects SET public_slug = 'p' WHERE id = ?").run(id);
  assert.equal(redesignWaiting(getProject(id)!), true);
  // 立体の版を却下して第3版に戻し、紹介ページだけを直した第6版は、平面のまま（PR #359 の ai-review の指摘）
  version(6, 0, "第3版");
  assert.deepEqual([designDiffers(id, 6, 3), designDiffers(id, 6, 2), designDiffers(id, 6, 4)], [false, false, true]);
  // 戻したあとの小さな直しには、却下した設計書や、返事待ちの設計書ではなく、今の版の設計書を渡す
  const given = (v: number) => { db().prepare("UPDATE projects SET lp_version = @v, lp = (SELECT lp FROM lp_versions WHERE project_id = @id AND version = @v) WHERE id = @id").run({ v, id }); return lastDevDesign(id); };
  assert.deepEqual([given(3), given(6), given(4), given(5)], ["平面", "平面", "立体", "立体"]);
  assert.equal(given(1), null, "設計書のない版では、却下した設計書で代えない（PR #359 の ai-review の指摘）");
  db().prepare("UPDATE projects SET lp = NULL WHERE id = ?").run(id);
  assert.equal(lastDevDesign(id), "次", "まだツールがない案件だけ、いちばん新しい開発待ちのもの");
});
