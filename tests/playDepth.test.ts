import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "../src/lib/freePage";
import { db } from "../src/lib/db";
import { funnel, playDepth as depthOf, playText, spreadPlayNote } from "../src/lib/funnel";
import { funnelPeople } from "../src/lib/publish";
import { pickChampion, pickWithChampion } from "../src/lib/aims";
import { scoreChecks, type HitRow } from "../src/lib/hits";
import { depthValueOk, playDepth, type DepthEvent } from "../lp-site/src/lp/playDepth";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// 運営者の問い（ゲーム系は別の軸で測ったほうがいいか）から、遊び系のツールの「遊びの深さ」を測ることにした（まずは見るだけ）
// 同じ問いで、アイデアを平均点だけで選ぶと尖った案が残らないので、推し枠と、採点の答え合わせを作った（運営者が「両方」と決めた）

test("遊びの深さ: 触ってから10秒のあいだ、画面に出ている秒数を遊んだ時間として数え、区切りを超えたら1度だけ知らせる", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  let now = 0;
  const run = (secs: number, visible = true) => { for (let i = 0; i < secs; i++) { now += 1000; d.tick(now, visible); } };
  run(20); // 触っていなければ数えない
  assert.deepEqual(got, []);
  d.active(now); // 初めて触ったら、遊び始めた（0秒）と、結果の0回（結果まで行った割合の分母。PR #260 のレビューの指摘）を知らせる
  assert.deepEqual(got, [{ name: "play_time", value: 0 }, { name: "results", value: 0 }]);
  run(10); // 触ってから10秒は数える
  run(5); // そのあとは数えない
  assert.equal(got.length, 2);
  for (let i = 0; i < 30; i++) { d.active(now); run(1); } // 触り続けると数える（10+30=40秒）
  assert.deepEqual(got, [{ name: "play_time", value: 0 }, { name: "results", value: 0 }, { name: "play_time", value: 15 }, { name: "play_time", value: 30 }]);
  d.active(now);
  run(5, false); // 画面に出ていない間は数えない
  run(5);
  assert.equal(got.length, 4);
});

test("遊びの深さ: 合図が間引かれても、画面に出ていた実際の経過時間で数える（PR #123 の ai-review の指摘）", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  d.tick(0, true);
  d.active(0);
  d.tick(5000, true); // 合図が5秒あいても、5秒と数える
  d.tick(20000, true); // 触ってから10秒をすぎた分は数えない（ここまでで10秒）
  assert.deepEqual(got, [{ name: "play_time", value: 0 }, { name: "results", value: 0 }]);
  d.active(20000);
  d.tick(26000, true); // 16秒
  assert.deepEqual(got.at(-1), { name: "play_time", value: 15 });
  d.active(26000);
  d.tick(30000, false); // 隠れていた間は数えない（出る・隠れるが変わったときにも区切る）
  d.tick(31000, true); // 17秒
  d.active(31000);
  d.tick(44000, true); // 27秒
  assert.equal(got.length, 3);
  d.active(44000);
  d.tick(47000, true); // 30秒
  assert.deepEqual(got.at(-1), { name: "play_time", value: 30 });
});

test("遊びの深さ: 振った動き（持っているだけの揺れでなく）は、遊んでいるとみなす", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  let now = 0;
  d.motion(now, 0, -9.8, 0);
  for (let i = 0; i < 20; i++) { now += 1000; d.motion(now, 0.3, -9.6, 0.2); d.tick(now, true); } // 持っているだけ
  assert.deepEqual(got, []);
  for (let i = 0; i < 20; i++) { now += 1000; d.motion(now, i % 2 ? 12 : -12, -9.8, 0); d.tick(now, true); } // 振る
  assert.deepEqual(got, [{ name: "play_time", value: 0 }, { name: "results", value: 0 }, { name: "play_time", value: 15 }]);
});

test("遊びの深さ: labShare と labResult が組で続けて来たら1回、同じ種類が続いたら別の回と数える。結果の番号は種類の数を知らせる（PR #123 の ai-review の指摘）", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  d.result(0, "share"); d.result(100, "result", 4); // 組で続けて来たので1回
  d.result(5000, "result", 4); // 2回目（同じ種類の結果）
  d.result(5300, "result", 7); // 3回目（同じ種類の知らせが続いたので別の回・新しい種類）
  d.result(5500, "share"); // 直前の labResult と組なので数えない
  d.result(5700, "share"); // 4回目（直前はもう組になった）
  d.result(5800, "share"); // 5回目（同じ種類が続いた）
  assert.deepEqual(got, [
    { name: "results", value: 0 }, // 触らずに結果が来ても、結果の0回（分母）を先に知らせる（PR #260 のレビューの指摘）
    { name: "results", value: 1 }, // 結果まで行った（提案箱 #127）
    { name: "result_kinds", value: 1 },
    { name: "results", value: 2 },
    { name: "results", value: 3 },
    { name: "result_kinds", value: 2 },
    { name: "results", value: 5 },
  ]);
});

test("遊びの深さ: 公開サイトの受け口と集計で、ありえない値を外す（PR #123 の ai-review の指摘）", () => {
  assert.equal(depthValueOk("play_time", "0"), true);
  assert.equal(depthValueOk("play_time", "30"), true);
  assert.equal(depthValueOk("play_time", "31"), false);
  assert.equal(depthValueOk("results", "5"), true);
  assert.equal(depthValueOk("results", "4"), false);
  assert.equal(depthValueOk("results", "1"), true); // 結果まで行った（提案箱 #127）
  assert.equal(depthValueOk("results", "0"), true); // 1回を数える版の画面で、遊び始めた（結果まで行った割合の分母。PR #260 のレビューの指摘）
  assert.equal(depthValueOk("results", "6"), false);
  assert.equal(depthValueOk("result_kinds", "100"), true);
  assert.equal(depthValueOk("result_kinds", "999999"), false);
  assert.equal(depthValueOk("result_kinds", "0"), false);
  assert.equal(depthValueOk("result_kinds", "1.5"), false);
  assert.equal(depthValueOk("section_view", "tool"), true); // 遊びの深さでない記録は確かめない
  const d = depthOf([{ name: "play_time", detail: "0", visitors: 2 }, { name: "result_kinds", detail: "999999", visitors: 1 }, { name: "result_kinds", detail: "2", visitors: 1 }]);
  assert.deepEqual(d.kinds, [{ mark: 2, visitors: 1 }]);
});

test("遊びの深さ: 結果の知らせだけでは、遊んだ時間を数えない（時間で勝手に結果を出すツールのため。PR #123 の ai-review の指摘）", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  let now = 0;
  for (let i = 0; i < 30; i++) { now += 1000; d.result(now, "result", i); d.tick(now, true); }
  assert.equal(got.filter((e) => e.name === "play_time").length, 0);
});

test("遊びの深さ: 枠の中で触ったことを、1秒に1回まで active で知らせる", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe id="f" sandbox="allow-scripts" style="width:300px;height:200px"></iframe><script>
      window.got = 0;
      addEventListener("message", function (e) { if (e.data && e.data.__lab === "active") window.got++; });
    </script>`);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml("<p>遊び</p>"));
    await page.waitForTimeout(300);
    for (let i = 0; i < 5; i++) await page.mouse.click(100, 100);
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate("window.got"), 1);
    await page.waitForTimeout(1100);
    await page.mouse.click(100, 100);
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate("window.got"), 2);
  } finally {
    await browser.close();
  }
});

test("遊びの深さ: 取り込みで、別の日にまた来た人を数え、案件の画面に区切りごとの人数と半分の人が遊んだ時間を出す", () => {
  const people = funnelPeople(
    [{ version: 2, visitor_id: "a", name: "play_time", detail: "15" }, { version: 2, visitor_id: "a", name: "play_time", detail: "15" }],
    [{ version: 2, visitor_id: "a", day: "2026-11-20" }, { version: 2, visitor_id: "a", day: "2026-11-21" }, { version: 2, visitor_id: "b", day: "2026-11-21" }, { version: 1, visitor_id: "b", day: "2026-11-20" }],
  );
  assert.deepEqual([...people.get("2|play_time|15")!], ["a"]);
  assert.deepEqual([...people.get("2|revisit|")!], ["a"]);
  assert.equal(people.get("1|revisit|"), undefined);

  const d = depthOf([
    { name: "play_time", detail: "0", visitors: 10 }, // 遊び始めた人が分母（ボタンを押していない、ドラッグだけの人も入る）
    { name: "play_time", detail: "15", visitors: 8 }, { name: "play_time", detail: "30", visitors: 5 }, { name: "play_time", detail: "60", visitors: 2 },
    { name: "results", detail: "2", visitors: 4 }, { name: "result_kinds", detail: "1", visitors: 6 }, { name: "result_kinds", detail: "3", visitors: 2 },
    { name: "revisit", detail: "", visitors: 3 },
  ]);
  assert.equal(d.users, 10);
  assert.equal(d.halfTime, 30); // 10人のうち5人が30秒以上
  assert.deepEqual(d.kinds, [{ mark: 1, visitors: 6 }, { mark: 3, visitors: 2 }]);
  assert.deepEqual(d.results.map((x) => x.mark), [2, 3, 5, 10]); // 結果の0回の記録がない（1回を数え始める前の）版では、1回以上を未計測として出さない
  assert.equal(d.resultBase, 0);
  assert.equal(d.results[0].visitors, 4);
  assert.equal(d.revisit, 3);
  assert.equal(d.hasData, true);
  assert.equal(depthOf([{ name: "play_time", detail: "0", visitors: 10 }, { name: "play_time", detail: "15", visitors: 1 }]).halfTime, null);
  assert.deepEqual(d.time.map((x) => x.mark), [15, 30, 60, 120, 300, 600]); // 0秒（遊び始めた）は区切りの一覧に出さない

  // 動くツールの案件だけに出す。また来た人だけの記録では、ページの中の動きの記録があるとは言わない
  const add = (kind: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?)").run(kind).lastInsertRowid);
  const tool = add("tool");
  const lp = add("lp");
  for (const id of [tool, lp]) db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, 'revisit', '', 2)").run(id);
  const p = (id: number) => db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Parameters<typeof funnel>[0];
  assert.equal(funnel(p(tool), 1).play?.revisit, 2);
  assert.equal(funnel(p(tool), 1).hasEvents, false);
  assert.equal(funnel(p(lp), 1).play, null);
});

test("推し枠: 平均で漏れた案のうち、作者ではない会社のAIが8点以上を付けた案を選ぶ（点が同じなら評価の割れた案）", () => {
  const x = (name: string, top: number | null, avg: number) => ({ name, top, avg });
  assert.equal(pickChampion([x("a", 7, 6), x("b", null, 9)]), null); // 8点以上がない
  assert.equal(pickChampion([x("a", 8, 7.5), x("b", 9, 5), x("c", 9, 6)])?.name, "b"); // 9点で、平均との差が大きい方
  assert.equal(pickChampion([x("a", 9, 5), x("b", 8, 5)], (c) => c.name !== "a")?.name, "b"); // 作ってよい件数などで外れた案は飛ばす
});

test("推し枠: 平均点なら最後の1件に選ばれる案は、推し枠の候補から外す（PR #123 の ai-review の指摘）", () => {
  const x = (name: string, avg: number, top: number | null) => ({ name, aim: "spread" as const, avg, author: name, top });
  const list = [x("a", 8, 8), x("b", 7, 10), x("c", 6, 9), x("d", 5, 6)];
  const peeked: string[] = [];
  const r = pickWithChampion(list, 2, ["spread"], 0, () => true, (c) => { peeked.push(c.name); return true; });
  // b は平均点でも2件目に選ばれるので、推し枠にはせず、平均では漏れた c を推し枠にする
  assert.deepEqual(r.picked.map((c) => c.name), ["a", "c"]);
  assert.equal(r.champion?.name, "c");
  assert.deepEqual(peeked, ["b"]); // 平均点の案は、件数を減らさずに確かめるだけ
  // 推し枠に当てはまる案がなければ、平均点で選ぶ
  const none = pickWithChampion([x("a", 8, 8), x("b", 7, 10), x("d", 5, 6)], 2, ["spread"], 0, () => true, () => true);
  assert.deepEqual(none.picked.map((c) => c.name), ["a", "b"]);
  assert.equal(none.champion, null);
  // 作ってよいねらいでない案・平均点が下限より低い案は、推し枠にしない（ねらいの配分は当てない）
  const y = (name: string, aim: "spread" | "useful" | "demand", avg: number, top: number) => ({ name, aim, avg, author: name, top });
  const ruled = pickWithChampion([y("a", "spread", 8, 8), y("b", "spread", 7, 7), y("c", "demand", 6, 10), y("d", "spread", 4, 10), y("e", "useful", 5, 9)], 2, ["spread", "useful"], 5, () => true, () => true);
  assert.equal(ruled.champion?.name, "e");
  // 1件だけ選ぶときは、推し枠を作らない
  assert.deepEqual(pickWithChampion(list, 1, ["spread"], 0, () => true, () => true).picked.map((c) => c.name), ["a"]);
});

test("採点の答え合わせ: 作者以外のAIが付けた点を、当たった案と当たらなかった案に分け、推し枠と平均の当たりを数える", () => {
  const conn = db();
  const project = () => Number(conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const [p1, p2, p3] = [project(), project(), project()];
  const cand = (pid: number | null, kind: string | null, author: string, practice = 0) =>
    Number(conn.prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, project_id, pick_kind, practice) VALUES ('b', 'A', ?, 't', '{}', ?, ?, ?)").run(author, pid, kind, practice).lastInsertRowid);
  const score = (c: number, model: string, s: number) => conn.prepare("INSERT INTO idea_scores (candidate_id, scorer_model, score) VALUES (?, ?, ?)").run(c, model, s);
  const c1 = cand(p1, "average", "gpt");
  const c2 = cand(p2, "champion", "gpt");
  const c3 = cand(p3, "average", "gpt");
  const c4 = cand(null, null, "gpt", 1);
  score(c1, "claude", 8); score(c1, "gpt", 10); // 作者の点は数えない
  score(c2, "claude", 4);
  score(c3, "claude", 9); // 当たりがまだ分からない案件は数えない
  score(c4, "claude", 1); // 仮テストは数えない
  const row = (id: number, hit: boolean | null): HitRow => ({ id, title: "t", aim: "spread", genre: null, publishedDay: "2026-11-20", visits: 0, plays: 0, shares: 0, hit, followersGain: null });
  const r = scoreChecks([row(p1, true), row(p2, false), row(p3, null)]);
  const claude = r.scorers.find((s) => s.model === "claude")!;
  assert.deepEqual(claude, { model: "claude", hitN: 1, hitAvg: 8, missN: 1, missAvg: 4 });
  assert.equal(r.scorers.find((s) => s.model === "gpt"), undefined);
  assert.deepEqual(r.picks, [{ kind: "average", count: 2, judged: 1, hits: 1 }, { kind: "champion", count: 1, judged: 1, hits: 0 }, { kind: "challenge", count: 0, judged: 0, hits: 0 }]);
});

test("遊びの深さ: 結果まで行った人（1回以上）は、1回を数える版の画面の人（結果の0回）を分母にし、その記録がなければ出さない（提案箱 #127・PR #260 のレビューの指摘）", () => {
  // 同じ版に、数える前の画面の80人（40人が結果まで、うち2回以上が5人）と、数える版の画面の20人（10人が結果まで、うち2回以上が2人）がいる
  const mixed = depthOf([
    { name: "play_time", detail: "0", visitors: 100 },
    { name: "results", detail: "0", visitors: 20 }, { name: "results", detail: "1", visitors: 10 }, { name: "results", detail: "2", visitors: 7 },
  ]);
  assert.equal(mixed.users, 100);
  assert.equal(mixed.resultBase, 20);
  assert.deepEqual(mixed.results.slice(0, 2), [{ mark: 1, visitors: 10 }, { mark: 2, visitors: 7 }]);
  const text = playText({ kind: "tool", aim: "spread" }, mixed);
  assert.match(text, /1回以上 10人（50%。1回を数え始めたあとの20人に対して）/); // 100人に対する10%と出さない
  assert.match(text, /2回以上 7人（7%）/);
  // 結果の0回の記録がない版は、1回以上を出さない（未計測）
  const old = depthOf([{ name: "play_time", detail: "0", visitors: 10 }, { name: "results", detail: "1", visitors: 2 }, { name: "results", detail: "2", visitors: 3 }]);
  assert.equal(old.results.find((x) => x.mark === 1), undefined);
  assert.doesNotMatch(playText({ kind: "tool", aim: "spread" }, old), /1回以上/);
  // 数えている版で、誰も結果まで行かなかったときは、0人（0%）と出す（未計測と区別する）
  const none = depthOf([{ name: "play_time", detail: "0", visitors: 20 }, { name: "results", detail: "0", visitors: 20 }]);
  assert.match(playText({ kind: "tool", aim: "spread" }, none), /1回以上 0人（0%。1回を数え始めたあとの20人に対して）/);
});

test("遊びの深さ: 最初の結果で1回を知らせ、同じ結果の組では2度知らせない（提案箱 #127）", () => {
  const got: DepthEvent[] = [];
  const d = playDepth((e) => got.push(e));
  d.result(0, "share"); d.result(200, "result", 0);
  assert.deepEqual(got, [{ name: "results", value: 0 }, { name: "results", value: 1 }, { name: "result_kinds", value: 1 }]);
  d.active(300); // あとから触っても、結果の0回は2度知らせない
  assert.deepEqual(got.slice(3), [{ name: "play_time", value: 0 }]);
});

test("「広がる」の判定の記録: 結果まで行った割合は、1回を数え始めたあとの人に対して書き、記録がなければ未計測と書く（PR #260 のレビューの指摘）", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 1)").run().lastInsertRowid);
  const p = () => db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Parameters<typeof spreadPlayNote>[0];
  const put = (detail: string, name: string, visitors: number) => db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, ?, ?, ?)").run(id, name, detail, visitors);
  put("0", "play_time", 100); put("1", "results", 10); put("2", "results", 7);
  assert.match(spreadPlayNote(p()), /結果まで行った人は未計測/);
  put("0", "results", 20);
  const note = spreadPlayNote(p());
  assert.match(note, /結果まで行った10人（1回を数え始めたあとの20人の50%）/);
  assert.match(note, /2回以上結果を出した7人（遊び始めた100人とは別に数えるので、割合は出さない）/);
  assert.doesNotMatch(note, /7%/);
});

test("「広がる」の判定の記録: 操作した人としていない人が混じっても、2回以上結果を出した人の割合を遊び始めた人に対して出さない（PR #260 のレビューの指摘）", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 1)").run().lastInsertRowid);
  const p = () => db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Parameters<typeof spreadPlayNote>[0];
  const put = (detail: string, name: string, visitors: number) => db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, ?, ?, ?)").run(id, name, detail, visitors);
  // 操作せずに2回以上結果を出した3人と、結果を出さずに操作した1人
  put("0", "results", 4); put("1", "results", 3); put("2", "results", 3); put("0", "play_time", 1);
  const note = spreadPlayNote(p());
  assert.match(note, /2回以上結果を出した3人（遊び始めた1人とは別に数えるので、割合は出さない）/);
  assert.doesNotMatch(note, /300%|のうち、2回以上/);
  assert.match(note, /結果まで行った3人（1回を数え始めたあとの4人の75%）/);
});

test("「広がる」の判定の記録: 操作より先に結果が届き、遊び始めた人が0人でも、結果まで行った割合を書く（PR #260 のレビューの指摘）", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 1)").run().lastInsertRowid);
  const p = () => db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as Parameters<typeof spreadPlayNote>[0];
  const put = (detail: string, name: string, visitors: number) => db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, ?, ?, ?)").run(id, name, detail, visitors);
  assert.equal(spreadPlayNote(p()), "");
  put("0", "results", 8); put("1", "results", 8); put("2", "results", 3);
  const note = spreadPlayNote(p());
  assert.match(note, /結果まで行った8人（1回を数え始めたあとの8人の100%）/);
  assert.match(note, /2回以上結果を出した3人（遊び始めた0人とは別に数えるので、割合は出さない）/);
  assert.doesNotMatch(note, /NaN|Infinity/);
});

test("推し枠: 最後の1枠も、同じ点ならまだ選んでいない作者の案を先にする（PR #281 の ai-review の指摘）", () => {
  const x = (name: string, author: string, avg: number, top: number | null) => ({ name, aim: "spread" as const, avg, author, top });
  // A の8点を選んだあと、A と B の7点が残る。推し枠に当たる案はない → 最後は B
  const none = pickWithChampion([x("a8", "A", 8, 7), x("a7", "A", 7, 7), x("b7", "B", 7, 7)], 2, ["spread"], 0, () => true, () => true);
  assert.deepEqual(none.picked.map((c) => c.name), ["a8", "b7"]);
  assert.equal(none.champion, null);
  // 推し枠の候補からは、平均点なら最後に選ばれる B の7点を外し、A の7点（他社が9点）を推し枠にする
  const champ = pickWithChampion([x("a8", "A", 8, 7), x("a7", "A", 7, 9), x("b7", "B", 7, 9)], 2, ["spread"], 0, () => true, () => true);
  assert.deepEqual(champ.picked.map((c) => c.name), ["a8", "a7"]);
  assert.equal(champ.champion?.name, "a7");
});
