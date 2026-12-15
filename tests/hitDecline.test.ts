import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { SERIES_PEAK_MIN, seriesDue, seriesDueIdeaText, seriesDuePlanText, seriesMadeRecently, seriesParentOf } from "../src/lib/hitSeries";
import { ruleDecision } from "../src/lib/holdReview";
import { aimBlocks, createGate, getProject, jstToday, maybeAutoJudge, slotCounts, spreadJudgeAtMs, spreadMadeToday } from "../src/lib/loop";

// 当たりの扱い（12/15 に運営者が決めた）
// - 当たりの線を超えたら、判定の日を待たずに判定する
// - 当たりの訪問が落ちてきたら、題材を変えたシリーズを1件作るよう知らせ、そのシリーズは「広がる」の上限とは別に作れる
// - 「広がる」のお休みは、利用率だけを理由に決まりで集客へ戻さない

const add = (o: { stage?: string; aim?: string; hit?: boolean; publishedDaysAgo?: number; reason?: string; createdDaysAgo?: number } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, spread_hit, published_at, created_at)
    VALUES ('当たりの遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', ?, ?, datetime('now', '-${o.publishedDaysAgo ?? 10} days'), datetime('now', '-${o.createdDaysAgo ?? 10} days'))`)
    .run(o.reason ?? "r", o.stage ?? "live", o.aim ?? "spread", o.hit ? 1 : null).lastInsertRowid);
const visit = (id: number, day: string, visits: number, plays = 0, shares = 0) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, ?, ?, 0, 'real', 1)").run(id, day, visits, plays, shares);
const reset = () => { db().prepare("DELETE FROM metrics").run(); db().prepare("DELETE FROM projects").run(); };

test("早めの当たり: 当たりの線（遊んだ人・シェア）を超えたら、判定の日を待たずに判定する。超えなければ判定の日まで待つ", async () => {
  reset();
  const s = getSettings();
  const hit = add({ publishedDaysAgo: 1 });
  visit(hit, jstToday(), 500, s.spreadHitPlays, s.spreadHitShares);
  assert.ok(Date.now() < spreadJudgeAtMs(getProject(hit)!)!);
  // テストでは AI のキーがないので、判断の途中で止まる（当たりの印は付く）
  await maybeAutoJudge(hit).catch(() => undefined);
  assert.equal(getProject(hit)!.spread_hit, 1);
  // 遊んだ人もシェアも線に届かなければ、判定の日まで待つ（当たりは、遊んだ人かシェアのどちらかが線以上）
  const near = add({ publishedDaysAgo: 1 });
  visit(near, jstToday(), 500, s.spreadHitPlays - 1, s.spreadHitShares - 1);
  assert.equal(await maybeAutoJudge(near), false);
  assert.equal(getProject(near)!.spread_hit, null);
});

test("落ちてきた当たり: いちばん多い日のあとの3日の1日平均が、いちばん多い日の2割以下になったら知らせる", () => {
  reset();
  const today = jstToday();
  const peakDay = addDays(today, -5);
  const down = add({ hit: true });
  visit(down, peakDay, 1000);
  visit(down, addDays(today, -3), 150);
  visit(down, addDays(today, -2), 100);
  visit(down, addDays(today, -1), 50);
  // まだ多い（1日平均 250人 > 200人）
  const still = add({ hit: true });
  visit(still, peakDay, 1000);
  for (const i of [1, 2, 3]) visit(still, addDays(today, -i), 250);
  // 見る3日に、いちばん多い日が入っている（落ちたかまだ分からない）
  const fresh = add({ hit: true });
  visit(fresh, addDays(today, -2), 1000);
  // ちょうど2割は落ちた。丸めると2割でも、丸める前に超えていれば、まだ（PR #440 の ai-review の指摘）
  const edge = add({ hit: true });
  visit(edge, peakDay, 100);
  for (const [i, v] of [[1, 20], [2, 20], [3, 21]]) visit(edge, addDays(today, -i), v);
  const exact = add({ hit: true });
  visit(exact, peakDay, 100);
  for (const i of [1, 2, 3]) visit(exact, addDays(today, -i), 20);
  // 今日すでに過去最高を超えていれば、まだ落ちていない（PR #440 の ai-review の指摘）
  const again = add({ hit: true });
  visit(again, peakDay, 1000);
  for (const i of [1, 2, 3]) visit(again, addDays(today, -i), 100);
  visit(again, today, 1200);
  // いちばん多い日が少ない
  const small = add({ hit: true });
  visit(small, peakDay, SERIES_PEAK_MIN - 1);
  // 当たりでない
  const plain = add();
  visit(plain, peakDay, 1000);
  // 撤退した当たり
  const killed = add({ hit: true, stage: "killed" });
  visit(killed, peakDay, 1000);
  const due = seriesDue(today);
  assert.deepEqual(due.map((d) => d.id), [down, exact]);
  assert.deepEqual(due[0], { id: down, title: "当たりの遊び", peak: 1000, peakDay, recent: 100 });
  assert.match(seriesDueIdeaText(due), new RegExp(`#${down}「当たりの遊び」（いちばん多い日 ${peakDay.slice(5)} に訪問1000人 → 直近3日の1日平均 100人）`));
  assert.match(seriesDueIdeaText(due), /「広がる」の案のうち1件は、この作品と同じ遊びで題材を変えたシリーズにする/);
  assert.match(seriesDuePlanText(due), /当たりの作品の訪問が落ちてきた/);
  assert.equal(seriesDueIdeaText([]), "");
  // いちばん多い日のあとに、その当たりのシリーズ（reason の最初の #番号）を作ったら、もう知らせない
  add({ reason: `#${down} のシリーズ。外野手のフライ`, createdDaysAgo: 1 });
  assert.deepEqual(seriesDue(today).map((d) => d.id), [exact]);
});

test("シリーズの元: reason の最初の #番号", () => {
  assert.equal(seriesParentOf("#101 のシリーズ。外野手"), 101);
  assert.equal(seriesParentOf("外野手（#101 のシリーズ）と #86"), 101);
  assert.equal(seriesParentOf("シリーズではない"), null);
  // 番号に触れているだけでは、シリーズとみなさない（PR #440 の ai-review の指摘）
  assert.equal(seriesParentOf("#101 を参考に、守備ではなく打撃の遊びにした。シリーズではない"), null);
  assert.equal(seriesParentOf("#101のシリーズ"), 101);
  assert.equal(seriesParentOf("#101 を参考にした別シリーズ"), null);
  assert.equal(seriesParentOf(null), null);
});

test("シリーズの枠: 「広がる」が上限でも、落ちてきた当たりのシリーズだけ、当たり1件につき1件作れる（空き待ちのお休みより先）", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadMaxLive: 1 });
  try {
    const today = jstToday();
    const down = add({ hit: true });
    visit(down, addDays(today, -5), 1000);
    // 当たりは「広がる」の判定で当たったが、まだ育てる段階に入っていない（集客中に数える）ので、上限1件が埋まっている
    assert.match(aimBlocks({ daily: true }).spread ?? "", /集客中の上限（1件）/);
    // 毎日の自動のアイデア出しでは、シリーズのために「広がる」を止めない
    assert.equal(aimBlocks({ daily: true, series: true }).spread, undefined);
    const gate = createGate({ daily: true });
    // シリーズでない案は止める
    assert.match(gate("spread", "新しい遊び") ?? "", /集客中の上限/);
    // ほかの当たりのシリーズを名乗っても通さない
    assert.match(gate("spread", "#9999 のシリーズ") ?? "", /集客中の上限/);
    // 落ちてきた当たりのシリーズは1件だけ通す
    assert.equal(gate("spread", `#${down} のシリーズ。外野手のフライ`), null);
    assert.match(gate("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、今回もう1件作りました/);
    // 運営者が手で出すアイデア出し（毎日の自動でない）では、シリーズを特別扱いしない（PR #440 の ai-review の指摘）
    assert.match(createGate()("spread", `#${down} のシリーズ。外野手のフライ`) ?? "", /集客中の上限/);
    // ふつうの枠に空きがあっても、同じ当たりの2件目のシリーズは作らない。シリーズでない案は空きを使う
    saveSettings({ spreadMaxLive: 5 });
    const roomy = createGate();
    saveSettings({ spreadPerDay: 5 });
    const daily = createGate({ daily: true });
    assert.equal(daily("spread", `#${down} のシリーズ。外野手`), null);
    assert.match(daily("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、今回もう1件作りました/);
    assert.equal(roomy("spread", "新しい遊び"), null);
    // シリーズは「広がる」の1日の上限に数えない（ふつうの新作を止めない。PR #440 の ai-review の指摘）
    saveSettings({ spreadPerDay: 1 });
    add({ reason: `#${down} のシリーズ。外野手`, createdDaysAgo: 0 });
    assert.equal(spreadMadeToday(), 0);
    // 案を選んでから作るまでの間に同じ当たりのシリーズができていたら、ふつうの枠に回さずに止める（PR #440 の ai-review の指摘）
    assert.match(createGate({ daily: true })("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、もう作りました/);
  } finally {
    saveSettings({ spreadMaxLive: s.spreadMaxLive, spreadPerDay: s.spreadPerDay });
  }
});

test("お休みの見直し: 「広がる」は、利用率が目標以上でも、決まりで集客に戻さない（AI が届いたかを見て決める）。ほかのねらいは今までどおり戻す", () => {
  reset();
  const held = (aim: string) => {
    const id = add({ stage: "hold", aim });
    db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, lp_version, source) VALUES (?, '2026-12-01', 21, 11, 0, 1, 'real')").run(id);
    return getProject(id)!;
  };
  assert.equal(ruleDecision(held("spread"), true, false), null);
  assert.equal(ruleDecision(held("useful"), true, false)?.decision, "resume");
});

test("枠の数え方: 判断待ち（人の承認を待つ段階）も、作っている途中と同じく集客中の上限に数える", () => {
  reset();
  add({ stage: "live" });
  add({ stage: "deciding" });
  add({ stage: "deciding", aim: "useful" });
  const c = slotCounts();
  assert.deepEqual([c.spread, c.making.spread, c.normal, c.making.normal], [2, 1, 1, 1]);
  const s = getSettings();
  saveSettings({ spreadMaxLive: 2 });
  try {
    assert.match(aimBlocks().spread ?? "", /集客中1件・作っている途中・判断待ち1件で、集客中の上限（2件）/);
  } finally {
    saveSettings({ spreadMaxLive: s.spreadMaxLive });
  }
});

test("作ったシリーズの判定: まだ作ると決めていない推しは数えず、決めた推しは決めた時刻で数える（PR #440 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  const down = add({ hit: true });
  visit(down, addDays(today, -5), 1000);
  // シリーズの案が推しとして止まっている（運営者がまだ決めていない）間は、知らせを消さず、作る門も止めない
  const oshi = add({ reason: `#${down} のシリーズ。外野手`, createdDaysAgo: 1 });
  db().prepare("UPDATE projects SET oshi = 1 WHERE id = ?").run(oshi);
  assert.deepEqual(seriesDue(today).map((d) => d.id), [down]);
  assert.equal(seriesMadeRecently(down), false);
  // 運営者が作ると決めたら、作ったシリーズとして数える
  db().prepare("UPDATE projects SET oshi = 0, oshi_decided_at = datetime('now') WHERE id = ?").run(oshi);
  assert.deepEqual(seriesDue(today), []);
  assert.equal(seriesMadeRecently(down), true);
});
