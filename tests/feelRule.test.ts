import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { devRequestText, FEEL_RULE } from "../src/lib/loop";

// 気持ちよさ（12/30 に運営者が決めた。#129・#130 の直し18件のほとんどが気持ちよさの直しだった。docs/design-feel-rule.md）
// 前にあった「手ごたえ」「形を名乗るならその形の気持ちよさ」「大きく置く物は見た目に手をかける」・作る側の効果音の一文を、1つにまとめて差し替えた

test("気持ちよさ: 本物どおり・差・見える・重ねる・安っぽくしない、の5つ", () => {
  const items = FEEL_RULE.split("\n").slice(1);
  assert.equal(items.length, 5);
  assert.deepEqual(items.map((x) => x.split(":")[0]), ["1. 本物どおり", "2. 差", "3. 見える", "4. 重ねる", "5. 安っぽくしない"]);
  assert.match(FEEL_RULE, /触った所にだけ、触った分だけ効く/);
  assert.match(FEEL_RULE, /スローは決める直前の溜め（崩れた・決められるようになった瞬間）に使い、決めの動きそのものは速く鋭く見せる/);
  assert.match(FEEL_RULE, /画面の全部（物・粒・カメラ・音）を同じ遅さにする/);
  assert.match(FEEL_RULE, /余韻は0\.3秒以内で切る。続けて鳴らしても音程を上げない/);
  assert.match(FEEL_RULE, /録音した音・人の動きを録った動きの素材があれば、それを先に使う/);
});

test("気持ちよさ: 設計書・作る側の依頼文・磨くルーティンに渡し、前の決まりは残さない", () => {
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  for (const old of ["BIG_THING_RULE", "FORM_NAME_DESIGN", "- 手ごたえ: "]) assert.ok(!loop.includes(old), old);
  const sel = readFileSync(new URL("../src/lib/selectRoutine.ts", import.meta.url), "utf8");
  assert.match(sel, /### 気持ちよさ（設計書を書く側・作る側にも渡している決まり）\n\$\{FEEL_RULE\}/);
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('剣', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')").run().lastInsertRowid);
  const t = devRequestText(id, "## 一言で\n剣", null, true);
  // 作る側の決まりの1行として入り、5つは字下げして続く
  assert.match(t, /\n- 気持ちよさ（売りの瞬間を気持ちよくする。[^\n]*\n {2}1\. 本物どおり: [^\n]*\n {2}2\. 差: [^\n]*\n {2}3\. 見える: [^\n]*\n {2}4\. 重ねる: [^\n]*\n {2}5\. 安っぽくしない: /);
  assert.match(t, /効果音を使うなら、最初は鳴らさず、押したときだけ鳴らす。音は Web Audio API で作る（ファイルは読み込めない。じっくり案件で素材に録音した音があるときだけ、それを使える）/);
  const doc = readFileSync(new URL("../docs/routine-tool-build.md", import.meta.url), "utf8");
  assert.match(doc, /\*\*売りの瞬間が見えて、気持ちよいか\*\*/);
  assert.match(doc, /OfflineAudioContext で描いて、余韻（いちばん大きい所から -40dB に下がるまで）が0\.3秒を超えていないかを測ります/);
});
