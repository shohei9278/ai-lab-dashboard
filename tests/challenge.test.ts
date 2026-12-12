import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askIdeas } from "../src/lib/loop";
import { CHALLENGE_MOODS, challengeOf, challengeRounds, challengeText, pickChallenge } from "../src/lib/challenge";
import { db } from "../src/lib/db";

// 挑戦枠（12/12 に運営者が決めた）: 回ごとに順に、1社に空気を決めて「広がる」の案を1つ多く出させ、2回に1回は1件目に選ぶ

test("挑戦枠: 頼む社・空気・選ぶ回は、挑戦枠を頼んだ回数で順に入れ替わる（日付で回すと、休んだ日の分が飛ばされる。運営者が気づいた）", () => {
  const authors = ["a", "b", "c"];
  const rounds = [0, 1, 2, 3].map((n) => challengeOf(authors, n)!);
  assert.deepEqual(rounds.map((r) => r.author), ["a", "b", "c", "a"]);
  assert.deepEqual(rounds.map((r) => r.pickRound), [true, false, true, false], "最初の回は選ぶ回。そのあと1回おき");
  assert.equal(new Set(Array.from({ length: 7 }, (_, n) => challengeOf(authors, n)!.mood.key)).size, CHALLENGE_MOODS.length, "7回で全部の空気を回る");
  assert.equal(challengeOf([], 0), null);
});

test("挑戦枠: 回数は、挑戦枠の案が出た回だけを数える（見るだけの回・挑戦枠のない回は数えない）", () => {
  db().prepare("DELETE FROM idea_candidates").run();
  const put = (batch: string, payload: object, practice = 0) =>
    db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, practice) VALUES (?, 'A', 'm', 't', ?, ?)").run(batch, JSON.stringify(payload), practice);
  assert.equal(challengeRounds(), 0);
  put("1", { challenge: "silly" }); put("1", {}); put("2", { challenge: "black" });
  put("3", {}); put("4", { challenge: "eerie" }, 1);
  assert.equal(challengeRounds(), 2);
  db().prepare("DELETE FROM idea_candidates").run();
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
