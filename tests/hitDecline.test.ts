import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { toDbTime } from "../src/lib/publishSchedule";
import { NEXT_WORK_HOLD_DAYS, SERIES_PEAK_MIN, SERIES_RETRY_MAX, learnedFromOf, nextWorkParentOf, seriesChain, startedFalling, seriesDue, seriesDueIdeaText, seriesDuePlanText, seriesOnlyIdeaText, seriesMadeRecently, seriesParentOf, seriesRefusal, seriesTookOver } from "../src/lib/hitSeries";
import { postAllowed } from "../src/lib/snsApi";
import { ruleDecision } from "../src/lib/holdReview";
import { NEXT_WORK_FELL, NEXT_WORK_HOLD, SERIES_ONLY_RULE, aimBlocks, askIdeas, continueAfterReview, makeSeriesNow, createGate, getProject, jstToday, maybeAutoJudge, publishScheduledDue, schedulePublish, slotCounts, spreadJudgeAtMs, spreadMadeToday } from "../src/lib/loop";

// 公開の時刻・枠を見るテスト。公開の前の動画の確かめは、videoBeforePublish.test.ts で見る（12/29）
saveSettings({ videoBeforePublish: false });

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
// 当たりの判定で、経過（events）・教訓（lessons）・AI の呼び出しの記録も残るので、案件とつながった行もまとめて消す
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try {
    for (const t of ["metrics", "lessons", "events", "ai_calls", "approvals", "sns_posts", "projects"]) db().prepare(`DELETE FROM ${t}`).run();
  } finally {
    db().pragma("foreign_keys = ON");
  }
};

test("早めの当たり: 当たりの線（遊んだ人・シェア）を超えたら、判定の日を待たずに判定する。超えなければ判定の日まで待つ", async () => {
  reset();
  const s = getSettings();
  const hit = add({ publishedDaysAgo: 1 });
  visit(hit, jstToday(), 500, s.spreadHitPlays, s.spreadHitShares);
  assert.ok(Date.now() < spreadJudgeAtMs(getProject(hit)!)!);
  // テストでは AI のキーがないので、判断の途中で止まる（当たりの印は付く）
  await maybeAutoJudge(hit).catch(() => undefined);
  assert.equal(getProject(hit)!.spread_hit, 1);
  // 遊んだ人・シェアが当たりの線を超えたら、AI の判断を待たずに「続ける」（育てる段階）に決める（12/15 に運営者が決めた。教訓は AI が書く）
  assert.equal(getProject(hit)!.growth_phase, 1);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'spread-hit'").get(hit));
  // 遊んだ人もシェアも線に届かなければ、判定の日まで待つ（当たりは、遊んだ人かシェアのどちらかが線以上）
  const near = add({ publishedDaysAgo: 1 });
  visit(near, jstToday(), 500, s.spreadHitPlays - 1, s.spreadHitShares - 1);
  assert.equal(await maybeAutoJudge(near), false);
  assert.equal(getProject(near)!.spread_hit, null);
});

test("当たりが出たら、落ちるのを待たずに、次の作品（シリーズ）を頼む。撤退した当たりも頼む。ずっと前の当たり・山が小さい当たりは頼まない（12/15 に運営者が決めた）", () => {
  reset();
  const today = jstToday();
  const peakDay = addDays(today, -5);
  const down = add({ hit: true });
  visit(down, peakDay, 1000);
  for (const i of [1, 2, 3]) visit(down, addDays(today, -i), 100);
  // 山が2日前で、まだ伸びている途中でも頼む
  const fresh = add({ hit: true });
  visit(fresh, addDays(today, -2), 1000);
  visit(fresh, addDays(today, -1), 900);
  // いちばん多い日が少ない
  const small = add({ hit: true });
  visit(small, peakDay, SERIES_PEAK_MIN - 1);
  // 当たりでない
  const plain = add();
  visit(plain, peakDay, 1000);
  // 撤退した当たり（育てる段階の判断で撤退になっても、次は作る）
  const killed = add({ hit: true, stage: "killed" });
  visit(killed, peakDay, 1000);
  // ずっと前の当たり（山が14日より前）
  const old = add({ hit: true });
  visit(old, addDays(today, -20), 1000);
  const due = seriesDue(today);
  assert.deepEqual(due.map((d) => d.id), [down, fresh, killed]);
  assert.deepEqual(due[0], { id: down, title: "当たりの遊び", peak: 1000, peakDay, recent: 100, kind: "series" });
  // シリーズは、ふつうのアイデア出しには渡さず、シリーズだけのアイデア出しに渡す（12/15 に運営者が決めた）
  assert.equal(seriesDueIdeaText(due), "");
  const only = seriesOnlyIdeaText(due[0]);
  assert.match(only, new RegExp(`#${down}「当たりの遊び」（いちばん多い日 ${peakDay.slice(5)} に訪問1000人・直近3日の1日平均 100人）`));
  assert.match(only, /当たりの作品のシリーズだけを出す回.*公開は、元の作品が落ち始めてから/);
  assert.match(only, /すべての案を、この作品の当たった芯.*を残したまま、題材を変えたシリーズにする/);
  // 題材ならではの遊びの違いを1つ必ず入れる（12/16 に運営者が決めた。#103 は #86 と操作が同じで、見た目を替えただけだった）
  assert.match(only, /新しい題材ならではの遊びの違いを1つ必ず入れる（操作・勝ち方・結果の形のどれか/);
  assert.match(only, /何を残し、何を題材ならではに変えたかを続ける/);
  assert.match(only, new RegExp(`reason の最初に「#${down} のシリーズ」と書き`));
  assert.match(only, /中身: s/);
  assert.match(seriesDuePlanText(due), /当たりの作品が出た（当たった芯を残して題材を変え、題材ならではの遊びの違いを1つ入れたシリーズを、当たり判定のあと、ふつうのアイデア出しとは別に1件作り始める/);
  assert.equal(seriesDueIdeaText([]), "");
  // その当たりのシリーズを作ったら、もう頼まない（いつ作ったかは問わない。当たり1件につき1件）
  // （作ったばかりのシリーズ。公開から5日たっていないので、当たらなくても区切らない）
  add({ reason: `#${down} のシリーズ。外野手のフライ`, createdDaysAgo: 30, publishedDaysAgo: 0 });
  assert.deepEqual(seriesDue(today).map((d) => d.id), [fresh, killed]);
});

test("元の作品が落ち始めたか: 山のあとの前の日の訪問が、山の半分以下", () => {
  reset();
  const today = jstToday();
  const fell = add({ hit: true });
  visit(fell, addDays(today, -3), 1000);
  visit(fell, addDays(today, -1), 500);
  assert.deepEqual(startedFalling(fell, today), { peak: 1000, peakDay: addDays(today, -3), yesterday: 500 });
  const strong = add({ hit: true });
  visit(strong, addDays(today, -3), 1000);
  visit(strong, addDays(today, -1), 501);
  assert.equal(startedFalling(strong, today), null);
  // 山が昨日なら、まだ落ち始めていない
  const peakYesterday = add({ hit: true });
  visit(peakYesterday, addDays(today, -1), 1000);
  assert.equal(startedFalling(peakYesterday, today), null);
  // 次の作品の元（シリーズ・元にした新作のどちらも）
  assert.equal(nextWorkParentOf("#101 のシリーズ。外野手"), 101);
  assert.equal(nextWorkParentOf("#101 から学んだ。打つ側"), 101);
  assert.equal(nextWorkParentOf("新しい遊び"), null);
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

test("シリーズの枠: 「広がる」が1日の上限でも、落ちてきた当たりのシリーズだけ、当たり1件につき1件作れる（「広がる」の集客中の上限は12/20 になくした）", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadPerDay: 1 });
  try {
    const today = jstToday();
    const down = add({ hit: true });
    visit(down, addDays(today, -5), 1000);
    // 今日もう1件、ふつうの「広がる」を作ったので、1日の上限が埋まっている
    add({ createdDaysAgo: 0 });
    assert.match(aimBlocks({ daily: true }).spread ?? "", /もう1件作りました/);
    // ふつうのアイデア出しは、シリーズのために「広がる」を開けない（シリーズは、シリーズだけのアイデア出しで作る。makeSeriesNow）
    const gate = createGate({ daily: true });
    // シリーズでない案は止める
    assert.match(gate("spread", "新しい遊び") ?? "", /もう1件作りました/);
    // ほかの当たりのシリーズを名乗っても通さない
    assert.match(gate("spread", "#9999 のシリーズ") ?? "", /もう1件作りました/);
    // 落ちてきた当たりのシリーズは1件だけ通す
    assert.equal(gate("spread", `#${down} のシリーズ。外野手のフライ`), null);
    assert.match(gate("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、今回もう1件作りました/);
    // 運営者が手で出すアイデア出し（毎日の自動でない）は、1日の上限でも止めない（「広がる」には集客中の上限もない）
    assert.equal(createGate()("spread", `#${down} のシリーズ。外野手のフライ`), null);
    // 1日の上限に空きがあっても、同じ当たりの2件目のシリーズは作らない。シリーズでない案は空きを使う
    const roomy = createGate();
    saveSettings({ spreadPerDay: 5 });
    const daily = createGate({ daily: true });
    assert.equal(daily("spread", `#${down} のシリーズ。外野手`), null);
    assert.match(daily("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、今回もう1件作りました/);
    assert.equal(roomy("spread", "新しい遊び"), null);
    // シリーズは「広がる」の1日の上限に数えない（ふつうの新作を止めない。PR #440 の ai-review の指摘）
    saveSettings({ spreadPerDay: 1 });
    add({ reason: `#${down} のシリーズ。外野手`, createdDaysAgo: 0, publishedDaysAgo: 0 });
    assert.equal(spreadMadeToday(), 1);
    // 案を選んでから作るまでの間に同じ当たりのシリーズができていたら、ふつうの枠に回さずに止める（PR #440 の ai-review の指摘）
    assert.match(createGate({ daily: true })("spread", `#${down} のシリーズ。捕手`) ?? "", /シリーズは、もう作りました/);
  } finally {
    saveSettings({ spreadPerDay: s.spreadPerDay });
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
  // 「広がる」には集客中の上限がない（12/20 に運営者が決めた）
  assert.equal(aimBlocks().spread, undefined);
});

test("作ったシリーズの判定: まだ作ると決めていない推しは数えず、決めた推しは決めた時刻で数える（PR #440 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  const down = add({ hit: true });
  visit(down, addDays(today, -5), 1000);
  // シリーズの案が推しとして止まっている（運営者がまだ決めていない）間は、知らせを消さず、作る門も止めない
  const oshi = add({ reason: `#${down} のシリーズ。外野手`, createdDaysAgo: 1, publishedDaysAgo: 0 });
  db().prepare("UPDATE projects SET oshi = 1 WHERE id = ?").run(oshi);
  assert.deepEqual(seriesDue(today).map((d) => d.id), [down]);
  assert.equal(seriesMadeRecently(down), false);
  // 運営者が作ると決めたら、作ったシリーズとして数える
  db().prepare("UPDATE projects SET oshi = 0, oshi_decided_at = datetime('now') WHERE id = ?").run(oshi);
  assert.deepEqual(seriesDue(today), []);
  assert.equal(seriesMadeRecently(down), true);
});

test("公開前に見送ったシリーズは数えず、シリーズをもう一度頼む。見送りが2件たまったら、その当たりのシリーズは終える（#104。12/17 に運営者が決めた）", () => {
  reset();
  const today = jstToday();
  const hit = add({ hit: true });
  visit(hit, addDays(today, -5), 1000);
  const first = add({ reason: `#${hit} のシリーズ。卵割り`, createdDaysAgo: 1, stage: "lp" });
  db().prepare("UPDATE projects SET published_at = NULL WHERE id = ?").run(first);
  assert.deepEqual(seriesDue(today), []);
  assert.equal(seriesMadeRecently(hit), true);
  // 運営者が公開前に見送った
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id = ?").run(first);
  assert.deepEqual(seriesDue(today).map((d) => [d.id, d.kind]), [[hit, "series"]]);
  assert.equal(seriesMadeRecently(hit), false);
  // 公開してから撤退したシリーズは、今までどおり数える（伸びなかったかは、区切りの決まりで見る）
  const published = add({ reason: `#${hit} のシリーズ。貝割り`, createdDaysAgo: 1, publishedDaysAgo: 0, stage: "killed" });
  assert.deepEqual(seriesDue(today), []);
  db().prepare("DELETE FROM projects WHERE id = ?").run(published);
  // 公開前の見送りが SERIES_RETRY_MAX 件たまったら、もう頼まない
  assert.equal(SERIES_RETRY_MAX, 2);
  const second = add({ reason: `#${hit} のシリーズ。くるみ割り`, createdDaysAgo: 0, stage: "rejected" });
  db().prepare("UPDATE projects SET published_at = NULL WHERE id = ?").run(second);
  assert.deepEqual(seriesDue(today), []);
  // 上限に達する前に選んだ案も、達したあとは作らない（作る門・ふつうの枠のどちらでも。PR #468 の ai-review の指摘）
  assert.equal(seriesMadeRecently(hit), true);
  assert.match(seriesRefusal(`#${hit} のシリーズ。栗割り`, today) ?? "", /公開前に2件見送ったので終えた/);
  // 公開したシリーズが伸びなかったら、上限に達していても、学んだ新作は今までどおり頼む（PR #468 の ai-review の指摘）
  add({ reason: `#${hit} のシリーズ。貝割り`, createdDaysAgo: 8, publishedDaysAgo: 7, stage: "killed" });
  assert.deepEqual(seriesDue(today).map((d) => [d.id, d.kind]), [[hit, "learn"]]);
});

test("シリーズの区切り: 元の当たりの3割に届かなかったシリーズは、シリーズでなく学んだ新作を頼む。3作目でも3割以上で当たっていればシリーズを続ける（12/15 に運営者が決めた。作品数の上限は 12/18 に外した）", () => {
  reset();
  const today = jstToday();
  const peakDay = addDays(today, -5);
  const declining = (id: number, peak: number) => {
    visit(id, peakDay, peak);
    for (const i of [1, 2, 3]) visit(id, addDays(today, -i), Math.floor(peak * 0.1));
  };
  // 元の当たり → 1作目のシリーズ → 2作目のシリーズ（元を入れて3作目）
  const root = add({ hit: true, stage: "continued" });
  visit(root, addDays(today, -30), 1000);
  db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, certainty) VALUES (?, 'i', 'f', '誰でも知っている題材と本物の数字で、自分の腕を試したくなった', 'mid')").run(root);
  const s1 = add({ hit: true, reason: `#${root} のシリーズ。外野手`, createdDaysAgo: 20 });
  declining(s1, 500);
  const s2 = add({ hit: true, reason: `#${s1} のシリーズ。捕手`, createdDaysAgo: 10 });
  declining(s2, 400);
  // 1作目のシリーズで、元の当たりの3割（300人）に届かなかった
  const weak = add({ hit: true, reason: `#${root} のシリーズ。審判`, createdDaysAgo: 20 });
  declining(weak, 200);
  assert.deepEqual(seriesChain(s2), { root, depth: 2 });
  const due = seriesDue(today);
  const by = new Map(due.map((d) => [d.id, d]));
  // 1作目のシリーズ（s1）は、もう次のシリーズ（s2）を作ったので頼まない
  assert.equal(by.get(s1), undefined);
  // 3作目（s2）でも、元の当たりの3割（300人）以上で当たっていれば、シリーズを続ける（作品数の上限は 12/18 に外した）
  assert.equal(by.get(s2)?.kind, "series");
  assert.equal(by.get(weak)?.kind, "learn");
  assert.match(by.get(weak)?.why ?? "", /元の当たり #\d+（1000人）の30%に届かなかった/);
  const text = seriesDueIdeaText(due);
  assert.match(text, /当たりのシリーズを区切った/);
  assert.match(text, /なぜ当たったか（教訓）: #\d+: 誰でも知っている題材と本物の数字/);
  assert.match(text, /reason の最初に「#番号 から学んだ」と書き/);
  assert.match(seriesDuePlanText(due), /当たりのシリーズを区切った/);
  // 元の当たりとその作品の両方に教訓があれば、両方を渡す（PR #444 の ai-review の指摘）
  db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, certainty) VALUES (?, 'i', 'f', '審判は題材が地味で、動画で見せる瞬間が弱かったかもしれない', 'low')").run(weak);
  assert.equal(seriesDue(today).find((d) => d.id === weak)?.lesson, `#${weak}: 審判は題材が地味で、動画で見せる瞬間が弱かったかもしれない / #${root}: 誰でも知っている題材と本物の数字で、自分の腕を試したくなった`);
  // 学んだ新作を作ったら、もう頼まない
  assert.equal(learnedFromOf(`#${weak} から学んだ。守備でなく打撃で`), weak);
  add({ reason: `#${weak} から学んだ。守備でなく打撃で`, createdDaysAgo: 1 });
  assert.equal(seriesDue(today).find((d) => d.id === weak), undefined);
  // 学んだ新作を作ったあとも、打ち切ったシリーズの続き（weak のシリーズ）は作らない（PR #480 の ai-review の指摘）
  assert.match(seriesRefusal(`#${weak} のシリーズ。線審`, today) ?? "", new RegExp(`#${weak} のシリーズは打ち切り、学んだ新作を作ったため`));
  assert.equal(seriesRefusal(`#${s2} のシリーズ。線審`, today), null);
});

test("シリーズの区切り: 学んだ新作は、ふつうの枠で作る（「広がる」の1日の上限を開けない）", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadPerDay: 1 });
  try {
    const today = jstToday();
    const root = add({ hit: true, stage: "continued" });
    visit(root, addDays(today, -30), 1000);
    const s1 = add({ hit: true, reason: `#${root} のシリーズ`, createdDaysAgo: 20 });
    const s2 = add({ hit: true, reason: `#${s1} のシリーズ`, createdDaysAgo: 10 });
    // 元の当たりの3割（300人）に届かなかったので、学んだ新作を頼む
    visit(s2, addDays(today, -5), 200);
    assert.equal(seriesDue(today).find((d) => d.id === s2)?.kind, "learn");
    // 今日もう1件、ふつうの「広がる」を作ったので、1日の上限が埋まっている
    add({ createdDaysAgo: 0 });
    assert.match(aimBlocks({ daily: true }).spread ?? "", /もう1件作りました/);
    assert.match(createGate({ daily: true })("spread", `#${s2} から学んだ。打撃`) ?? "", /もう1件作りました/);
  } finally {
    saveSettings({ spreadPerDay: s.spreadPerDay });
  }
});

test("シリーズに宣伝を渡す: その当たりのシリーズが公開されたら、元の当たりの自動の宣伝は止める（12/15 に運営者が決めた）", () => {
  reset();
  const hit = add({ hit: true });
  const other = add({ hit: true });
  const allowedBefore = postAllowed("threads", "promo", hit);
  assert.equal(postAllowed("threads", "promo", other), allowedBefore);
  // まだ公開していないシリーズでは止めない
  const series = add({ reason: `#${hit} のシリーズ。外野手`, stage: "lp" });
  db().prepare("UPDATE projects SET public_version = NULL WHERE id = ?").run(series);
  assert.equal(seriesTookOver(hit), null);
  // 公開したら止める（ふつうの投稿は止めない）
  db().prepare("UPDATE projects SET public_version = 1, stage = 'live' WHERE id = ?").run(series);
  assert.equal(seriesTookOver(hit), series);
  assert.equal(postAllowed("threads", "promo", hit), false);
  assert.equal(postAllowed("threads", "promo", other), allowedBefore);
  // シリーズが撤退したら、元の当たりの宣伝に戻す
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id = ?").run(series);
  assert.equal(seriesTookOver(hit), null);
});

test("「#番号」の読み方: 最初の #番号 のすぐあとだけを見る（学んだ新作が、あとで「#番号 のシリーズ」に触れても、シリーズにしない。PR #444 の ai-review の指摘）", () => {
  reset();
  const reason = "#101 から学んだ。#101 のシリーズではなく、打つ側の遊びにした";
  assert.equal(seriesParentOf(reason), null);
  assert.equal(learnedFromOf(reason), 101);
  assert.equal(seriesParentOf("外野手（#101 のシリーズ）と #86"), 101);
  // 「のシリーズ」のあとに打ち消しが続くものも、シリーズとみなさない（PR #444 の ai-review の指摘）
  assert.equal(seriesParentOf("新しい遊びを作る。#101 のシリーズではなく、操作から変える"), null);
  assert.equal(seriesParentOf("#101のシリーズとは別の遊び"), null);
  assert.equal(seriesParentOf("#101 のシリーズにせず、遊び方を変える"), null);
  assert.equal(seriesParentOf("#101 のシリーズにはしない。打つ側の遊び"), null);
  // 「にしながら」は打ち消しでない（PR #446 の ai-review の指摘）
  assert.equal(seriesParentOf("#101 のシリーズにしながら、操作を変える"), 101);
  assert.equal(seriesParentOf("#101 のシリーズにしなかった。別の遊び"), null);
  assert.equal(seriesParentOf("#101 のシリーズにはしなかった。別の遊びにした"), null);
  assert.equal(seriesParentOf("#101 のシリーズを外野手編として続ける"), 101);
  assert.equal(seriesParentOf("#101 のシリーズから外れた遊び"), null);
  assert.equal(seriesParentOf("#101 のシリーズを外して、打つ側の遊び"), null);
  assert.equal(seriesParentOf("#101 のシリーズから外れ、守備でない遊び"), null);
  assert.equal(seriesParentOf("#101 のシリーズ。外野手"), 101);
  // そのような新作が公開されても、元の当たりの宣伝は止めない
  const hit = add({ hit: true });
  add({ reason: `#${hit} から学んだ。#${hit} のシリーズではなく、打つ側の遊び` });
  assert.equal(seriesTookOver(hit), null);
});

test("シリーズの区切り: 当たらなかったシリーズも、公開から5日たって元の当たりの3割に届かなければ区切り、学んだ新作を頼む。作った学んだ新作は日付で絞らずに見る（PR #444 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  const root = add({ hit: true, stage: "continued" });
  visit(root, addDays(today, -10), 1000);
  for (const i of [1, 2, 3]) visit(root, addDays(today, -i), 50);
  // 山のあとに作ったシリーズが、まだ公開から5日たっていない: 待つ
  const fresh = add({ reason: `#${root} のシリーズ。外野手`, createdDaysAgo: 4, publishedDaysAgo: 2 });
  visit(fresh, addDays(today, -1), 40);
  assert.deepEqual(seriesDue(today), []);
  // 公開から6日たって、いちばん多い日が50人（元の1000人の3割に届かない）: 区切って、元の当たりから学んだ新作を頼む
  db().prepare("UPDATE projects SET published_at = datetime('now', '-6 days') WHERE id = ?").run(fresh);
  const due = seriesDue(today);
  assert.equal(due.length, 1);
  assert.equal(due[0].id, root);
  assert.equal(due[0].kind, "learn");
  assert.match(due[0].why ?? "", new RegExp(`シリーズ #${fresh} が、公開から5日たっても、いちばん多い日の訪問40人で、元の当たり #${root}（1000人）の30%に届かなかった`));
  // 打ち切ったシリーズ自身の教訓も、元の当たりの教訓と一緒に渡す（PR #444 の ai-review の指摘）
  db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, certainty) VALUES (?, 'i', 'f', '外野手は見せ場が遠く、動画で伝わりにくかったかもしれない', 'low')").run(fresh);
  db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, certainty) VALUES (?, 'i', 'f', '三塁手の目線の近さが効いた', 'mid')").run(root);
  assert.equal(seriesDue(today)[0].lesson, `#${fresh}: 外野手は見せ場が遠く、動画で伝わりにくかったかもしれない / #${root}: 三塁手の目線の近さが効いた`);
  // 打ち切ったら、元の当たりのシリーズの案は、ふつうの枠でも作らない
  assert.match(seriesRefusal(`#${root} のシリーズ。捕手`, today) ?? "", new RegExp(`#${root} のシリーズは打ち切り`));
  // 学んだ新作をいちばん多い日より前に作っていても、作ったとみなす
  add({ reason: `#${root} から学んだ。打つ側の遊び`, createdDaysAgo: 30 });
  assert.deepEqual(seriesDue(today), []);
});

test("シリーズの区切り: 作品数の上限はない（4作目のシリーズの案も作れる。12/18 に運営者が決めた）。シリーズには100人の下限を当てない（PR #444 の ai-review の指摘）", () => {
  reset();
  const s = getSettings();
  saveSettings({ spreadPerDay: 10 });
  try {
    const today = jstToday();
    const root = add({ hit: true, stage: "continued" });
    visit(root, addDays(today, -30), 1000);
    const s1 = add({ hit: true, reason: `#${root} のシリーズ`, createdDaysAgo: 20 });
    const s2 = add({ hit: true, reason: `#${s1} のシリーズ`, createdDaysAgo: 10 });
    // 3作目（s2）のシリーズ＝4作目も作れる（作品数の上限は外した）
    assert.equal(seriesRefusal(`#${s2} のシリーズ。審判`, today), null);
    assert.equal(seriesRefusal(`#${s1} のシリーズ。捕手`, today), null);
    assert.equal(seriesRefusal("新しい遊び", today), null);
    assert.equal(createGate({ daily: true })("spread", `#${s2} のシリーズ。審判`), null);
    assert.equal(createGate({ daily: true })("spread", "新しい遊び"), null);
    // シェアで当たりになった2作目で、いちばん多い日が80人（100人未満）でも、落ちたら3割を見て区切る
    const low = add({ hit: true, reason: `#${root} のシリーズ。外野手`, createdDaysAgo: 8 });
    visit(low, addDays(today, -5), 80);
    const d = seriesDue(today).find((x) => x.id === low);
    assert.equal(d?.kind, "learn");
    assert.match(d?.why ?? "", /いちばん多い日（訪問80人）が、元の当たり #\d+（1000人）の30%に届かなかった/);
  } finally {
    saveSettings({ spreadPerDay: s.spreadPerDay });
  }
});

test("一度当たった作品: 今の起点で当たりの印が付いていれば、もう一度当たりの線を待たずに「続ける」にする。前の起点の印では続けない（12/15 に運営者が決めた）", async () => {
  reset();
  // 当たりと判定したあと、判断が「改善」になって育てる段階に入らなかった（#101 の形）
  const again = add({ hit: true, publishedDaysAgo: 2 });
  db().prepare("UPDATE projects SET judged_at = datetime('now', '-1 hours') WHERE id = ?").run(again);
  await maybeAutoJudge(again).catch(() => undefined);
  assert.equal(getProject(again)!.growth_phase, 1);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'spread-hit'").get(again) as { message: string }).message, /前に「広がる」の当たりと判定した作品なので/);
  // 印のあとに再開した（起点が変わった）作品は、印だけでは続けない
  const resumed = add({ hit: true, publishedDaysAgo: 2 });
  db().prepare("UPDATE projects SET judged_at = datetime('now', '-2 hours'), resumed_at = datetime('now', '-1 hours') WHERE id = ?").run(resumed);
  await maybeAutoJudge(resumed).catch(() => undefined);
  assert.equal(getProject(resumed)!.growth_phase, 0);
});

test("次の作品の公開待ち: 元の作品が落ち始めたら、予約の時刻より前でも、その日の19時に予約し直して公開する。落ち始めていなければ待つ（12/16 に運営者が決めた。12/23 に19時にそろえた）", async () => {
  reset();
  const today = jstToday();
  const noon = Date.parse(`${today}T12:00:00+09:00`);
  const parent = add({ hit: true });
  visit(parent, addDays(today, -3), 1000);
  visit(parent, addDays(today, -1), 900);
  const next = add({ stage: "lp", reason: `#${parent} のシリーズ。外野手` });
  db().prepare("UPDATE projects SET published_at = NULL, public_slug = NULL WHERE id = ?").run(next);
  schedulePublish(next, noon + NEXT_WORK_HOLD_DAYS * 86_400_000, "ai", `${NEXT_WORK_HOLD}元の作品 #${parent} がまだ落ち始めていないので`);
  // 前の日 900人（山の90%）: まだ待つ
  assert.equal(await publishScheduledDue(noon), 0);
  assert.equal(getProject(next)!.publish_at_reason?.startsWith(NEXT_WORK_HOLD), true);
  // 前の日 400人（山の40%）: 落ち始めたので、昼でもすぐには出さず、その日の19時に予約し直す（17時より前に分かったので今日。AI に聞かない）
  db().prepare("UPDATE metrics SET visits = 400 WHERE project_id = ? AND day = ?").run(parent, addDays(today, -1));
  assert.equal(await publishScheduledDue(noon), 0);
  const p = getProject(next)!;
  assert.equal(p.stage, "lp");
  assert.equal(p.publish_at, toDbTime(Date.parse(`${today}T19:00:00+09:00`)));
  assert.match(p.publish_at_reason ?? "", new RegExp(`^${NEXT_WORK_FELL}元の作品 #${parent} が落ち始めた（いちばん多い日 .* に訪問1000人 → 前の日 400人）`));
  // 予約し直したら、もう聞き直さない
  assert.equal(await publishScheduledDue(noon + 60_000), 0);
  assert.equal(getProject(next)!.publish_at, p.publish_at);
  // 夜の時刻になったら公開し、元の作品の落ち方の教訓を書こうとする（テストでは AI のキーがないので、書けなかったと残る）
  assert.equal(await publishScheduledDue(Date.parse(`${today}T18:05:00+09:00`)), 0);
  assert.equal(await publishScheduledDue(Date.parse(`${today}T19:05:00+09:00`)), 1);
  assert.equal(getProject(next)!.stage, "live");
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'publish-scheduled'").get(next) as { message: string }).message, new RegExp(`元の作品 #${parent} が落ち始めたあと、決めた時刻になったので`));
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind IN ('lesson', 'lesson-error')").get(parent));
});

test("次の作品は当たり1件につき1件: 元にした新作を作った当たりからは、シリーズも頼まない（PR #447 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  const hit = add({ hit: true });
  visit(hit, addDays(today, -2), 1000);
  assert.deepEqual(seriesDue(today).map((d) => [d.id, d.kind]), [[hit, "series"]]);
  add({ reason: `#${hit} から学んだ。操作を変える`, createdDaysAgo: 30 });
  assert.deepEqual(seriesDue(today), []);
});

test("次の作品の公開待ち: 予約の時刻を過ぎても、投稿してよい時間の外なら公開しない（PR #447 の ai-review の指摘）", async () => {
  reset();
  const today = jstToday();
  const parent = add({ hit: true });
  visit(parent, addDays(today, -3), 1000);
  visit(parent, addDays(today, -1), 900);
  const next = add({ stage: "lp", reason: `#${parent} のシリーズ。外野手` });
  db().prepare("UPDATE projects SET published_at = NULL, public_slug = NULL WHERE id = ?").run(next);
  const night = Date.parse(`${today}T23:30:00+09:00`);
  schedulePublish(next, night - 86_400_000, "ai", `${NEXT_WORK_HOLD}元の作品 #${parent} がまだ落ち始めていないので`);
  assert.equal(await publishScheduledDue(night), 0);
  assert.equal(getProject(next)!.stage, "lp");
  // 朝はまだ待ち、夜の公開する時間（18〜22時）になったら公開する（12/16 に運営者が決めた）
  assert.equal(await publishScheduledDue(Date.parse(`${addDays(today, 1)}T09:00:00+09:00`)), 0);
  assert.equal(await publishScheduledDue(Date.parse(`${addDays(today, 1)}T18:30:00+09:00`)), 1);
  assert.equal(getProject(next)!.stage, "live");
});

test("次の作品は当たり1件につき1件: シリーズのシリーズを作ったあと、大元が伸び直して弱いシリーズになっても、元にした新作は頼まない（PR #447 の ai-review の指摘）", () => {
  reset();
  const today = jstToday();
  const root = add({ hit: true, stage: "continued" });
  visit(root, addDays(today, -3), 1000);
  const s1 = add({ hit: true, reason: `#${root} のシリーズ。外野手`, createdDaysAgo: 10 });
  visit(s1, addDays(today, -2), 500);
  add({ reason: `#${s1} のシリーズ。捕手`, createdDaysAgo: 1, publishedDaysAgo: 0 });
  assert.equal(seriesDue(today).find((d) => d.id === s1), undefined);
  // 大元が伸び直して、s1 の山（500人）が大元の3割に届かなくなった
  visit(root, addDays(today, -1), 3000);
  assert.equal(seriesDue(today).find((d) => d.id === s1), undefined);
});

test("シリーズだけのアイデア出し: 当たり判定のあと、ふつうのアイデア出しとは別に、3社にその当たりのシリーズだけを頼む（12/15 に運営者が決めた）", async () => {
  reset();
  const today = jstToday();
  const hit = add({ hit: true });
  visit(hit, addDays(today, -1), 1000);
  const due = seriesDue(today)[0];
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  let body = "";
  const ideas = [{ title: "外野手フライ", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "外野手に変えた", confidence: 0.5, aim: "spread", kind: "tool", genre: "g" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    body = String(init?.body);
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] }, [], undefined, [due], due);
    assert.match(body, /当たりの作品のシリーズだけを出す回/);
    // 決まり（system）の側でも、この当たりと同じ遊びの題材替えは重なりにしない（PR #448 の ai-review の指摘）
    assert.ok(body.includes(SERIES_ONLY_RULE(hit)));
    // 芯は、当たった理由になった所。題材ならではの変更は、芯の変更とみなさない（PR #457 の ai-review の指摘）
    assert.match(SERIES_ONLY_RULE(hit), /当たった理由になった所/);
    assert.match(SERIES_ONLY_RULE(hit), /芯の変更とみなさない/);
    // ふつうのアイデア出しには、シリーズを頼まない
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] }, [], undefined, [due]);
    assert.doesNotMatch(body, /シリーズだけを出す回|この作品と同じ遊びで題材を変えたシリーズ/);
    assert.ok(!body.includes(SERIES_ONLY_RULE(hit)));
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("シリーズだけのアイデア出し: 緊急停止・毎日の自動実行がオフなら動かず、案が出なくても同じ当たりで試すのは1日1回まで", async () => {
  reset();
  const s = getSettings();
  try {
    const today = jstToday();
    const hit = add({ hit: true });
    visit(hit, addDays(today, -1), 1000);
    const tries = () => (db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'series-ideas'").pluck().get(hit) as number);
    saveSettings({ killSwitch: true, dailyEnabled: true });
    assert.deepEqual(await makeSeriesNow(), []);
    saveSettings({ killSwitch: false, dailyEnabled: false });
    assert.deepEqual(await makeSeriesNow(), []);
    assert.equal(tries(), 0);
    // テストでは AI のキーがないので、案が出ずに作れない。試した印が残り、同じ日はもう試さない
    saveSettings({ dailyEnabled: true });
    assert.deepEqual(await makeSeriesNow(), []);
    assert.equal(tries(), 2);
    assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'series-ideas' ORDER BY id DESC").pluck().get(hit) as string), /シリーズの案を作れませんでした/);
    assert.deepEqual(await makeSeriesNow(), []);
    assert.equal(tries(), 2);
  } finally {
    saveSettings({ killSwitch: s.killSwitch, dailyEnabled: s.dailyEnabled });
  }
});

test("シリーズだけのアイデア出し: reason の最初に「#番号 のシリーズ」と書いていない案は、シリーズとして作らない（PR #448 の ai-review の指摘）", async () => {
  reset();
  const st = getSettings();
  const today = jstToday();
  const hit = add({ hit: true });
  visit(hit, addDays(today, -1), 1000);
  saveSettings({ killSwitch: false, dailyEnabled: true });
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const ideas = [{ title: "別の遊び", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "遊び方を変えた", confidence: 0.5, aim: "spread", kind: "tool", genre: "g" }];
  globalThis.fetch = (async () => new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    assert.deepEqual(await makeSeriesNow(), []);
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'series-ideas-skipped'").pluck().get(hit) as string, new RegExp(`「#${hit} のシリーズ」と書いていないため外しました`));
    assert.equal(db().prepare("SELECT COUNT(*) FROM projects WHERE ai_reason = '遊び方を変えた'").pluck().get(), 0);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
    saveSettings({ killSwitch: st.killSwitch, dailyEnabled: st.dailyEnabled });
  }
});

test("次の作品の公開待ち: 予約し直した回も、AI が選んだ時刻まで待つ。元がもう落ちていても、いったん公開待ちに入る（PR #449 の ai-review の指摘）", async () => {
  reset();
  const s = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const today = jstToday();
    const parent = add({ hit: true });
    visit(parent, addDays(today, -3), 1000);
    visit(parent, addDays(today, -1), 400);
    const lp = JSON.stringify({ headline: "h", tool: { html: "<button>押す</button>", shareText: "s" } });
    // 全自動の流れを見るため、ねらいは「役に立つ」にする（「広がる」の初めての公開は、人が遊んで確かめる。funCheck.test.ts）
    const next = add({ stage: "lp", aim: "useful", reason: `#${parent} から学んだ。打撃` });
    db().prepare("UPDATE projects SET published_at = NULL, public_slug = NULL, public_version = NULL, mode = 'auto', lp = ?, lp_version = 1 WHERE id = ?").run(lp, next);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp, review) VALUES (?, 1, ?, ?)").run(next, lp, JSON.stringify({ ok: true, issues: [] }));
    await continueAfterReview(next, 1, true, null);
    assert.ok(getProject(next)!.publish_at_reason?.startsWith(NEXT_WORK_HOLD), "落ちていても、いったん公開待ち");
    // 18:59 の見回りで落ち始めを見つけ、予約し直す（テストでは AI のキーがないので「今すぐ」の扱いで 18:59）。決めた時刻になっているので、その回で出す
    assert.equal(await publishScheduledDue(Date.parse(`${today}T18:59:00+09:00`)), 1);
    assert.equal(getProject(next)!.stage, "live");
  } finally {
    saveSettings({ fullAuto: s.fullAuto });
  }
});
