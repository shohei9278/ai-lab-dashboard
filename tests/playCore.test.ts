import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { readFileSync } from "node:fs";
import { FEEL_RULE, PLAY_CORE_DESIGN, REPEAT_SCORE, devDesignPrompt, getProject } from "../src/lib/loop";

// 遊びの芯（12/25 に運営者が決めた。伸びたブラウザのゲーム3作の作りを調べた。docs/research-hit-games.md）

const add = (aim: string, kind = "tool") => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('氷', 't', 'p', 's', 'h', 'r', 'lp', 'claude', ?, 1, ?)",
).run(kind, aim).lastInsertRowid);

test("遊びの芯: 必ず書くのは型ごとの楽しさ・失敗のオチ・回ごとの変化。数の決まり・予告・段・日付のお題は、題材に合うときだけ使う道具（12/27 に運営者が決めた。手ごたえは 12/30 に気持ちよさの決まりへ移した）", () => {
  assert.match(PLAY_CORE_DESIGN, /^ゲーム（遊んで結果が出るもの）なら/);
  assert.match(PLAY_CORE_DESIGN, /面白さは題材との掛け合わせで決まるので、下の「必ず書く」に挙げたもののほかは/);
  const [must, tools] = PLAY_CORE_DESIGN.split("題材に合うときだけ使う道具");
  assert.ok(tools, "道具の見出しがある");
  // 必ず書く
  assert.match(must, /必ず書く:/);
  assert.match(must, /運で選ばれた1つではなく、腕で変わる数（％・距離・残り・枚数）/);
  assert.match(must, /見た目の形と当たり判定の形を合わせ、同じ操作なら同じ結果になるようにする/);
  assert.match(must, /失敗がある遊びなら、失敗も見ていて笑えるオチにする/);
  // 失敗を作らない遊び（まったり・集める）は「なし」でよい。失敗を足して重くしない（PR #561 の ai-review の指摘）
  assert.match(must, /失敗を作らない遊びなら「失敗のオチ: なし（失敗を作らない）」と書けばよい（失敗を足して重くしない）/);
  assert.match(must, /くり返しの変化:/);
  // 道具（全部入れなくてよい）
  assert.match(tools, /全部入れなくてよい。題材の面白さを曲げてまで入れない/);
  assert.match(tools, /一言で言える数の決まり/);
  assert.match(tools, /来る前に見せる（予告の線・影・音）/);
  assert.doesNotMatch(tools, /手ごたえ/);
  assert.match(FEEL_RULE, /結果が決まるまでの待ちは早送りにする（運試しの期待の時間は別）/);
  assert.match(tools, /段と、段の名前/);
  assert.match(tools, /日付からお題を決めて、毎日だれでも同じお題にする/);
  assert.doesNotMatch(must, /数の決まり|予告の線|段の名前/);
});

test("くり返しの変化: 設計書に回ごとに変わるものを書かせ、段は中身が変わるものにし、採点・磨き・作った側の確かめでも見る（12/26 に運営者が決めた）", () => {
  assert.match(PLAY_CORE_DESIGN, /くり返しの変化: 1回ごとに変わるもの（その回の条件・お題・注文・相手・出てくる物）を作り、「遊び方・使い方」に「回ごとに変わるもの: …」の1行で書く/);
  assert.match(PLAY_CORE_DESIGN, /段は結果の呼び名だけにせず、上がると遊びの中身（新しい物・難しさ・場面）が変わるようにする/);
  assert.match(REPEAT_SCORE, /2回目からも同じ手順・同じ見た目の繰り返しになる案は減点する/);
  // 一発勝負そのものが売りなら、理由を書けば変化なしでよく、採点でも減点しない（12/27 に運営者が決めた）
  assert.match(PLAY_CORE_DESIGN, /回ごとに変わるもの: なし（一発勝負。そう作る理由: …）/);
  assert.match(REPEAT_SCORE, /一発勝負そのものが売りで、そう作る理由が立っている案は、回ごとに変わるものがないことでは減点しない（その場で続けて挑めない案は、一発勝負でも減点する）/);
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /- \$\{SPOT_SCORE\}\n- \$\{REPEAT_SCORE\}\n/);
  assert.match(readFileSync(new URL("../src/lib/selectRoutine.ts", import.meta.url), "utf8"), /「必ず書く」（型ごとの楽しさ・失敗の扱い・回ごとに変わるもの・何回でも遊べる量）が足りなければ足す（失敗を作らない遊びに、失敗を足さない。まったり・集めるなどは「失敗のオチ: なし」でよい）。道具（一言の数の決まり・予告・手ごたえ・段・日付のお題）は、題材に合うときだけ借りる/);
  assert.match(readFileSync(new URL("../src/lib/designRoutine.ts", import.meta.url), "utf8"), /続けて遊んで、回ごとに変わるもの（条件・お題・注文・出てくる物）があるか/);
});

test("遊びの芯は、「広がる」のツールの設計書にだけ渡す（売りの瞬間の決まりの中、気持ちよさの決まりの前）", () => {
  const spread = devDesignPrompt(getProject(add("spread"))!).system;
  assert.ok(spread.includes(PLAY_CORE_DESIGN));
  assert.ok(spread.includes(FEEL_RULE));
  assert.ok(spread.indexOf(PLAY_CORE_DESIGN) < spread.indexOf(FEEL_RULE));
  assert.ok(!devDesignPrompt(getProject(add("useful"))!).system.includes(PLAY_CORE_DESIGN));
  assert.ok(!devDesignPrompt(getProject(add("return"))!).system.includes(PLAY_CORE_DESIGN));
});

test("何回でも遊べる量: 日付で1日1回分しか遊べない作りにせず、日付のお題は本編に足すおまけにする（12/28 に運営者が決めた）", () => {
  const [must, tools] = PLAY_CORE_DESIGN.split("題材に合うときだけ使う道具");
  assert.match(must, /何回でも遊べる量: 初めて来た人が、その場で続けて何回でも遊べるようにする。日付で決まる1日1回分（1ステージ・1問・1つの机）しか遊べない作りにしない/);
  assert.match(must, /何回でも遊べる本編とは別に「今日のお題」を足す/);
  assert.match(tools, /使うなら、何回でも遊べる本編に足すおまけにする（今日のお題だけにしない）/);
  assert.match(REPEAT_SCORE, /日付で決まる1日1回分（1ステージ・1問）しか遊べず、初めて来た人がその場で続けて遊べない案も減点する/);
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /初めて来た人が今日のお題のあとも続けて遊べる（前の日のお題・練習など）ようにする/);
});
