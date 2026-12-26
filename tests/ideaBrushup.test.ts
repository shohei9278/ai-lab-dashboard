import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { PLAY_CORE_DESIGN, type Candidate, type Idea } from "../src/lib/loop";
import { BRUSH_MAX, SHELF_BORROW_RULE, WORK_MS, parseSelectResult, queueSelectJob, selectJob, selectNotes, selectRequestText, type SelectCtx } from "../src/lib/selectRoutine";

// 案の磨き込み（12/25 に運営者が決めた。docs/design-play-shelf-and-brushup.md の 2）

const base = { aim: "spread", genre: "ゲーム", target: "飲み会の人", problem: "ハラハラして笑いたい", solution: "コップに1円玉を入れる", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool" };
const cand = (label: string, title: string): Candidate => ({ id: 0, label, author: "gpt-6.2-sol", idea: { ...base, title } as unknown as Idea, explore: false, avg: 7, peerAvg: 7, top: 8 });
const ctx = (): SelectCtx => ({ origin: "manual", theme: "", daily: false, candidates: [cand("A", "満杯のコップに1円玉"), cand("B", "b"), cand("C", "c"), cand("D", "d"), cand("E", "e")], kept: ["A", "B"] });
const idea = (label: string, extra: Record<string, unknown> = {}) => ({ label, score: 7, reason: "理由", findings: "調べたこと", fix: null, check: null, missing: null, ...extra });
const BRUSH = { before: "コップに1円玉を入れていくだけ", after: "順番に1円玉を入れ、水をあふれさせた人の負け。入れた枚数が少なすぎると「チキン！」と出る", borrowed: "見本 #1 の、腕で変わる％の結果", why: "腕と度胸で結果が変わり、負けた瞬間が見せたくなる" };

test("依頼文: 点の高い3案まで磨き、守るのは誰向け・ねらい・芯の気持ちだけ。遊びの芯と棚を渡す", () => {
  db().prepare("DELETE FROM game_refs").run();
  db().prepare("INSERT INTO game_refs (source, url, status, title, tags, note, play_status, play, play_at) VALUES ('manual', 'https://example.com/', 'ok', '氷', '{}', '', 'ok', ?, datetime('now'))").run(JSON.stringify({ rule: "氷を3回だけ切る", result: "入った％", fair: "当たり判定を見た目と同じに", feel: "止め", fail: "割れる", levels: "毎日", compare: "順位", look: "光る板", tech: "three", borrow: "腕で変わる％ <x>" }));
  const id = queueSelectJob(ctx(), { system: "採点の決まり", user: "案" });
  const text = selectRequestText(selectJob(id)!);
  assert.match(text, new RegExp(`点の高い${BRUSH_MAX}案まで、案を土台にして、もっと面白くした版を作る`));
  assert.match(text, /遊び方・ルール・世界観は大きく変えてよい。守るのは「誰向け」「ねらい」と、案の芯の気持ち/);
  assert.doesNotMatch(text, /直すと別の案になるなら直さない/);
  assert.ok(text.includes(PLAY_CORE_DESIGN));
  // #116 の磨き込みは、結局面白くならなかったので手本にしない（12/25 に運営者が決めた）
  assert.doesNotMatch(text, /運営者の磨き込みの手本|満杯のコップに1円玉」の磨き込み/);
  assert.match(text, /<play_reads>\n- 見本 #\d+: 一言のルール 氷を3回だけ切る[\s\S]*借りたい作り 腕で変わる％ ＜x＞\n<\/play_reads>/);
  assert.match(text, /"brush":null（磨かない）または \{"before"/);
  assert.match(text, /磨いて前提が変わった項目は、点を付ける前に、手順2の確かめをやり直す/);
  assert.match(text, /磨いた版で、今ない仕組みが要るかを決め直し、missing を必ず書く/);
  assert.match(text, /solution に磨いた遊び方を必ず書く/);
  assert.match(text, /引き継げるのは磨かない案だけで、磨いた案は要らなくても null を書く/);
  assert.equal(WORK_MS, 90 * 60 * 1000); // 磨き込みで作業が長くなる
  // 棚の見本から借りすぎない: 確かめで棚の見本とも比べ、磨きではルール・操作・結果の形の2つ以上が同じになる借り方をしない（12/26 に運営者が決めた。#119）
  assert.match(text, /材料6の「遊びの作りの棚」の見本とも比べ、見本とルール（何を・何回・どうするか）・操作・結果の形のうち2つ以上が同じなら、似すぎとして減点する/);
  assert.ok(text.includes(`作りの考え方だけ）。${SHELF_BORROW_RULE}`));
  assert.match(SHELF_BORROW_RULE, /「氷を3回だけ切る」見本から「ノミ3発で氷を切る」を作るのは、題材を変えても同じ遊び/);
  assert.match(text, /借りた作り（どの見本 #番号 から何を借り、見本とどこが違うか）/);
  assert.match(text, /fix で遊び方・ルール・結果の形を変えたときも、手順2の似た作品の確かめ（既にある案件・棚の見本との比べ）をやり直し/);
});

test("結果: 磨いた案は fix に磨いた版を書き、problem は変えない。磨くのは3案まで。点は1〜10", () => {
  // 磨いたのに fix がない
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH })], picks: ["A"], oshi: [] }, ctx()), /磨いた版を fix に書いて/);
  // 芯の気持ち（problem）を変えた
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "チキン1円玉", problem: "別の気持ち" } })], picks: ["A"], oshi: [] }, ctx()), /problem（芯の気持ち）を変えないで/);
  // after がない
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: { ...BRUSH, after: "" }, fix: { title: "t" } })], picks: ["A"], oshi: [] }, ctx()), /brush.after/);
  // 磨く前の点がない・今ない仕組みを決め直していない（PR #542 の ai-review の指摘）
  // 題名だけの fix は断る（磨いた遊び方を solution に入れる）
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "t" }, base_score: 5 })], picks: ["A"], oshi: [] }, ctx()), /磨いた遊び方を fix.solution に書いて/);
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "t", solution: "s" } })], picks: ["A"], oshi: [] }, ctx()), /base_score に磨く前の案の点/);
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "t", solution: "s" }, base_score: 5, missing: undefined })], picks: ["A"], oshi: [] }, ctx()), /missing に書いてください（要らなければ null）/);
  // 4案を磨いた
  const four = ["A", "B", "C", "D"].map((l) => idea(l, { brush: BRUSH, fix: { title: `${l}2`, solution: "s" }, base_score: 5 }));
  assert.throws(() => parseSelectResult({ ideas: four, picks: ["A"], oshi: [] }, ctx()), new RegExp(`${BRUSH_MAX}案まで`));
  assert.throws(() => parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "t", solution: "s" }, base_score: 11 })], picks: ["A"], oshi: [] }, ctx()), /base_score は 1〜10/);
  const r = parseSelectResult({ ideas: [idea("A", { brush: BRUSH, fix: { title: "チキン1円玉", solution: "順番に入れて、あふれさせた人の負け" }, score: 8.4, base_score: 6.2 }), idea("B")], picks: ["A", "B"], oshi: [] }, ctx());
  const a = r.ideas.find((x) => x.label === "A")!;
  assert.deepEqual(a.brush, BRUSH);
  assert.equal(a.baseScore, 6.2);
  assert.equal(r.ideas.find((x) => x.label === "B")!.brush, null);
  // 案件に残すメモ（設計書の材料・案件の画面）に、磨き込みで変えたことを残す
  const notes = selectNotes(ctx().candidates[0], a);
  assert.match(notes, /選考の点: 8.4点（3社の平均 7.0点・磨く前の案は 6.2点）/);
  assert.match(notes, /^磨き込み: 元「コップに1円玉を入れていくだけ」→ 後「順番に1円玉を入れ、水をあふれさせた人の負け。.*?」。借りた作り: 見本 #1 の、腕で変わる％の結果。なぜ面白くなるか: 腕と度胸で/m);
  assert.match(notes, /直したこと: titleを「チキン1円玉」に・solutionを「順番に入れて、あふれさせた人の負け」に/);
});

test("結果: 磨かない案（brush なし）は、今までどおり穴を直した fix だけでもよい", () => {
  const r = parseSelectResult({ ideas: [idea("A", { fix: { hypothesis: "直した仮説" } })], picks: ["A"], oshi: [] }, ctx());
  assert.equal(r.ideas[0].brush, null);
  assert.equal(r.ideas[0].baseScore, null);
  assert.doesNotMatch(selectNotes(ctx().candidates[0], r.ideas[0]), /磨き込み/);
});
