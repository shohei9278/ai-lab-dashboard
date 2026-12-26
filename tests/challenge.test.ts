import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askIdeas, logEvent } from "../src/lib/loop";
import { CHALLENGE_MOODS, challengeOf, challengeRounds, challengeText, pickChallenge } from "../src/lib/challenge";
import { db } from "../src/lib/db";
import { readFileSync } from "node:fs";

// 挑戦枠（12/12 に運営者が決めた）: 「広がる」の案を空気を決めて1つ多く出させ、2回に1回は1件目に選ぶ。12/27 から3社すべてに頼む

test("挑戦枠: 3社すべてに、社ごとに別の空気で頼む。空気は回と社の順で回り、選ぶ回は1回おき（12/27 に運営者が決めた）", () => {
  const authors = ["a", "b", "c"];
  const rounds = [0, 1, 2, 3].map((n) => challengeOf(authors, n)!);
  assert.deepEqual(rounds[0].asks.map((x) => x.author), ["a", "b", "c"]);
  assert.deepEqual(rounds.map((r) => r.pickRound), [true, false, true, false], "最初の回は選ぶ回。そのあと1回おき");
  for (const r of rounds) assert.equal(new Set(r.asks.map((x) => x.mood.key)).size, 3, "1回の中で空気は重ならない");
  // 続けて頼めば、全部の空気を回る（8つの空気と3社で、3回で9件 → 全部出る）
  const seen = new Set(rounds.slice(0, 3).flatMap((r) => r.asks.map((x) => x.mood.key)));
  assert.equal(seen.size, CHALLENGE_MOODS.length);
  assert.equal(challengeOf([], 0), null);
});

test("挑戦枠: 空気に「ありえない前提」がある（作品名・キャラクターは出さない）。「広がる」の在庫づくりでも頼む", () => {
  const m = CHALLENGE_MOODS.find((x) => x.key === "absurd")!;
  assert.equal(m.label, "ありえない前提");
  assert.match(m.how, /見た目と手ざわりは本物らしく、本気で作る/);
  assert.match(m.how, /作品名・キャラクターは出さない/);
  assert.match(challengeText(m), /空気「ありえない前提」/);
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /\(!opts\.aim \|\| opts\.aim === "spread"\) && !opts\.deepOnly \? challengeOf\(authors, challengeRounds\(\)\)/);
  assert.match(loop, /const challengeAsk = ch \? ch\.asks\.map/);
  // 採点の候補一覧（選考のルーティンにも渡る）に、空気を書く
  assert.match(loop, /・挑戦枠の空気: \$\{challengeLabel\(c\.idea\.challenge\)/);
});

test("選考のルーティン: 在庫の空きであふれた良い案は、遠慮せず全部推しに出す（12/27 に運営者が決めた）", () => {
  const sel = readFileSync(new URL("../src/lib/selectRoutine.ts", import.meta.url), "utf8");
  assert.match(sel, /作る価値があると見た案は、遠慮せず全部 oshi に入れる（数の上限なし。picks の件数は在庫の空きで決まるだけなので、あふれた良い案を捨てない/);
  assert.match(sel, /挑戦枠の案（空気の付いた案）は、尖っていて点が割れやすいので、作る価値があれば特に oshi に入れる/);
});

test("挑戦枠: 回数は、挑戦枠を頼んだ回を数える（案が出なかった回も数える。PR #398 の ai-review の指摘）", () => {
  db().prepare("DELETE FROM events WHERE kind LIKE 'idea-challenge%'").run();
  assert.equal(challengeRounds(), 0);
  logEvent(null, "system", "idea-challenge-ask", "挑戦枠: 1回目");
  logEvent(null, "system", "idea-challenge", "挑戦枠: 選んだ・選ばなかったの記録は数えない");
  logEvent(null, "system", "idea-challenge-ask", "挑戦枠: 2回目");
  assert.equal(challengeRounds(), 2);
  db().prepare("DELETE FROM events WHERE kind LIKE 'idea-challenge%'").run();
});

test("挑戦枠: 頼みには空気と越えない線を書く", () => {
  const t = challengeText(CHALLENGE_MOODS.find((m) => m.key === "gross")!);
  assert.match(t, /空気「下品」（うんち・おなら/);
  assert.match(t, /無難にまとめず/);
  assert.match(t, /性的なネタはしない/);
  assert.match(t, /事件・事故・災害・病気・死を笑いにしない/);
});

test("挑戦枠: 選ぶのは、挑戦枠の「広がる」の案で、作者ではない会社のAIが8点以上を付けたものだけ。点の高い順に、作れるものを選ぶ", () => {
  const x = (name: string, challenge: boolean, top: number | null, avg = 6, aim = "spread") => ({ name, challenge, top, avg, aim });
  const list = [x("ふだん", false, 10), x("7点", true, 7), x("8点", true, 8, 5), x("9点", true, 9, 4), x("役に立つ", true, 10, 6, "useful")];
  assert.equal(pickChallenge(list, () => true)?.name, "9点");
  assert.equal(pickChallenge(list, (c) => c.name !== "9点")?.name, "8点", "作れない案は飛ばす");
  assert.equal(pickChallenge([x("7点", true, 7), x("点なし", true, null)], () => true), null);
});

test("挑戦枠: 頼んだ回の案にだけ、コードが空気の印を付ける（AIが書いた印は使わない）", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む", challenge: "black" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const mats = { viral: [], wants: [], forms: [] };
    const mood = CHALLENGE_MOODS.find((m) => m.key === "silly")!;
    const got = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats, [], mood);
    assert.equal(got[0].challenge, "silly");
    assert.match(sent[0], /この回は挑戦枠: 「広がる」の案を1件だけ、空気「くだらない」/);
    const plain = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats);
    assert.equal(plain[0].challenge, undefined);
    assert.doesNotMatch(sent.at(-1)!, /挑戦枠/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});
