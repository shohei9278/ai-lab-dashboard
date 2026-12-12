import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askIdeas } from "../src/lib/loop";

// 「広がる」の案の考え方（12/12 に運営者が決めた）
// AIの採点の点が高い案ほど遊ばれてはおらず、いちばん遊ばれた2件（#86 お餅・#78 石割りガチャ）は、どちらも繰り返し遊ぶ型だった。
// 決まりは「人に見せたくなるか」だけを見ていて「もう1回やりたくなるか」を見ていなかったので足す。遊ぶ長さ（30秒ほど）と「次の作品も見たいか」は外す

test("広がる: 案の考え方に「もう1回やりたくなる仕掛け」を入れ、遊ぶ長さと次の作品の決まりを外す", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] });
    const body = sent[0];
    assert.match(body, /手が止まらずにもう1回やりたくなるか/);
    assert.match(body, /「もう1回やりたくなる仕掛け（運で結果が揺れる/);
    assert.match(body, /遊ぶ長さは決めない/);
    assert.doesNotMatch(body, /30秒ほどで遊べて/);
    assert.doesNotMatch(body, /作った人の次の作品も見たくなる/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});
