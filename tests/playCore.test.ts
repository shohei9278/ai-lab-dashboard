import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { readFileSync } from "node:fs";
import { PLAY_CORE_DESIGN, REPEAT_SCORE, devDesignPrompt, getProject } from "../src/lib/loop";

// 遊びの芯（12/25 に運営者が決めた。伸びたブラウザのゲーム3作の作りを調べた。docs/research-hit-games.md）

const add = (aim: string, kind = "tool") => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('氷', 't', 'p', 's', 'h', 'r', 'lp', 'claude', ?, 1, ?)",
).run(kind, aim).lastInsertRowid);

test("遊びの芯: 一言の数の決まり・腕で変わる数の結果・公平な判定・予告・手ごたえ・失敗のオチ・名前の付いた段を書かせる", () => {
  assert.match(PLAY_CORE_DESIGN, /^ゲーム（遊んで結果が出るもの）なら/);
  assert.match(PLAY_CORE_DESIGN, /ルールは一言で言える数の決まりにする/);
  assert.match(PLAY_CORE_DESIGN, /運で選ばれた1つではなく、腕で変わる数（％・距離・残り・枚数）/);
  assert.match(PLAY_CORE_DESIGN, /見た目の形と当たり判定の形を合わせ、同じ操作なら同じ結果になるようにする/);
  assert.match(PLAY_CORE_DESIGN, /来る前に見せる（予告の線・影・音）/);
  assert.match(PLAY_CORE_DESIGN, /結果が決まるまでの待ちは早送りにする/);
  assert.match(PLAY_CORE_DESIGN, /失敗も、見ていて笑えるオチにする/);
  assert.match(PLAY_CORE_DESIGN, /段に名前を付ける/);
  assert.match(PLAY_CORE_DESIGN, /任意: 日付からお題を決めて、毎日だれでも同じお題にする/);
});

test("くり返しの変化: 設計書に回ごとに変わるものを書かせ、段は中身が変わるものにし、採点・磨き・作った側の確かめでも見る（12/26 に運営者が決めた）", () => {
  assert.match(PLAY_CORE_DESIGN, /くり返しの変化: 1回ごとに変わるもの（その回の条件・お題・注文・相手・出てくる物）を作り、「遊び方・使い方」に「回ごとに変わるもの: …」の1行で書く/);
  assert.match(PLAY_CORE_DESIGN, /段は結果の呼び名だけにせず、上がると遊びの中身（新しい物・難しさ・場面）が変わるようにする/);
  assert.match(REPEAT_SCORE, /2回目からも同じ手順・同じ見た目の繰り返しになる案は減点する/);
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /- \$\{SPOT_SCORE\}\n- \$\{REPEAT_SCORE\}\n/);
  assert.match(readFileSync(new URL("../src/lib/selectRoutine.ts", import.meta.url), "utf8"), /失敗のオチ・回ごとに変わるもの・上がると中身が変わる段）/);
  assert.match(readFileSync(new URL("../src/lib/designRoutine.ts", import.meta.url), "utf8"), /続けて遊んで、回ごとに変わるもの（条件・お題・注文・出てくる物）があるか/);
});

test("遊びの芯は、「広がる」のツールの設計書にだけ渡す（売りの瞬間の決まりの中、形の名前の決まりの前）", () => {
  const spread = devDesignPrompt(getProject(add("spread"))!).system;
  assert.ok(spread.includes(PLAY_CORE_DESIGN));
  assert.ok(spread.indexOf(PLAY_CORE_DESIGN) < spread.indexOf("名前や説明が、スロット・ガチャ・くじなどの遊びの形を名乗るなら"));
  assert.ok(!devDesignPrompt(getProject(add("useful"))!).system.includes(PLAY_CORE_DESIGN));
  assert.ok(!devDesignPrompt(getProject(add("return"))!).system.includes(PLAY_CORE_DESIGN));
});
