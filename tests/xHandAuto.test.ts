import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { asksFirstChannel } from "../src/lib/loop";
import { X_HAND_NOTE, firstChannelAuto, xWaitsForHand } from "../src/lib/snsApi";

// 動画付きで自動で X に出せる作品は、公開したときに X を運営者の手に回さない（12/17 に運営者が決めた。#102 で X に何も出なかった）

const VIDEO = "#101 の告知を引用して、野球ファンへ8秒の実プレイ動画を届ける";
const IMAGE = "現像写真の画像を添えて投稿する";
const add = (aim: string, kind = "tool") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, ?)").run(kind, aim).lastInsertRowid);
const ask = (pid: number, how: string) => db().prepare("INSERT INTO plan_requests (title, how, why, target, source, scene, project_id) VALUES ('届ける', ?, 'w', 'human', 'plan', '公開', ?)").run(`${X_HAND_NOTE}\n${how}`, pid);
function withBuffer(fn: () => void) {
  process.env.BUFFER_API_KEY = "test-key";
  try { fn(); } finally { delete process.env.BUFFER_API_KEY; }
}

test("最初の届け方が動画を頼み、動画付きで自動で出せる作品は、運営者に回さない。画像だけ・Buffer がないときは今までどおり回す", () => {
  // Buffer がないと動画付きで自動で出せないので、今までどおり頼む
  assert.equal(firstChannelAuto({ kind: "tool", aim: "spread" }, VIDEO), false);
  assert.equal(asksFirstChannel({ kind: "tool", aim: "spread", first_channel: VIDEO }), true);
  withBuffer(() => {
    assert.equal(firstChannelAuto({ kind: "tool", aim: "spread" }, VIDEO), true);
    assert.equal(asksFirstChannel({ kind: "tool", aim: "spread", first_channel: VIDEO }), false);
    // 画像だけを頼む届け方・事前登録のページは、今までどおり運営者に回す
    assert.equal(firstChannelAuto({ kind: "tool", aim: "spread" }, IMAGE), false);
    assert.equal(asksFirstChannel({ kind: "tool", aim: "spread", first_channel: IMAGE }), true);
    assert.equal(firstChannelAuto({ kind: "lp", aim: "spread" }, VIDEO), false);
    // 案件の種類を渡さない呼び方は、今までどおり
    assert.equal(asksFirstChannel({ aim: "spread", first_channel: VIDEO }), true);
  });
});

test("前に入れた「手で出す」お願いが残っていても、動画付きで自動で出せる作品なら、X の自動の宣伝を止めない", () => {
  const play = add("spread");
  ask(play, VIDEO);
  const image = add("spread");
  ask(image, IMAGE);
  // Buffer がなければ、今までどおり待つ
  assert.equal(xWaitsForHand(play), true);
  withBuffer(() => {
    assert.equal(xWaitsForHand(play), false);
    assert.equal(xWaitsForHand(image), true);
  });
  // 画像のお願いのあとに動画のお願いが入っても、画像のお願いが残っていれば待つ（PR #473 の ai-review の指摘）
  const both = add("spread");
  ask(both, IMAGE);
  ask(both, VIDEO);
  withBuffer(() => assert.equal(xWaitsForHand(both), true));
  // お願いがない案件は待たない
  assert.equal(xWaitsForHand(add("spread")), false);
});
