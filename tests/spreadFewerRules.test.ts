import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askIdeas } from "../src/lib/loop";
import { CHOICE_LABEL } from "../src/lib/outside";

// 「広がる」の案の縛りを減らす（12/12 に運営者が決めた。道具のための決まりが、遊びの案にもかかっていた）
test("広がる: 季節もの・代わりのサービス・手作業の接点の決まりは、spread 以外にだけかける。「1秒で伝わるか」は投稿・動画で伝わるかにまとめる", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  let sys = "";
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sys = String(JSON.parse(String(init?.body)).instructions);
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] });
    assert.match(sys, /spread 以外の案は、件数のうち半分以上（1件だけなら、その1件）を、季節や話題が過ぎても1年中ある困りごと/);
    assert.match(sys, /spread は、当たりの判定が公開から数日なので、時期の話題を使ってよい/);
    assert.match(sys, /spread は書かなくてよい/);
    assert.match(sys, /spread 以外の案は、自分の投稿だけ/);
    assert.match(sys, /Xの投稿や短い動画を見て、何の遊びか分かるものにする/);
    assert.doesNotMatch(sys, /1秒で伝わるものにする|1秒で分かって触りたくなる入口/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("ひとこと: 遊びのツールの選択肢（面白かった・もう1回やりたい・つまらなかった）を、ダッシュボードでも名前で出す", () => {
  assert.deepEqual([CHOICE_LABEL.fun, CHOICE_LABEL.again, CHOICE_LABEL.boring], ["面白かった", "もう1回やりたい", "つまらなかった"]);
});
