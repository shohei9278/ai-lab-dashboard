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
  let input = "";
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    sys = String(b.instructions);
    input = String(b.input);
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] });
    assert.match(sys, /spread 以外の案は、季節や世の中の話題に頼りすぎない。件数のうち半分以上/);
    assert.match(sys, /spread は、当たりの判定が公開から数日なので、その時期だけ面白い題材を使ってよい（季節が終わっても使われる理由は要らない/);
    // 出力の形にも、spread の例外を書く（PR #404 の ai-review の指摘）
    assert.match(sys, /"alternative":"代わりになる既存の無料サービスの名前と、それとの違い（spread は空でよい）"/);
    assert.match(sys, /spread は、どんな投稿・動画で広がるかを書けばよく、手作業の接点はなくてよい/);
    assert.doesNotMatch(sys, /最初の1秒|最初の数秒/);
    // 頼む文の見出しと、違いが言えない案の足切りも、spread にはかけない（PR #404 の ai-review の指摘）
    assert.match(input, /spread 以外の案は、季節もの以外を半分以上にすること/);
    assert.doesNotMatch(input, /季節もの以外のアイデアも半分以上出すこと/);
    assert.match(sys, /- spread 以外の案は、代わりになる既存の無料サービス/);
    assert.match(sys, /spread は、alternative を書かなくてよく、既存の無料サービスとの違いで案を外さない/);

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
  assert.equal(CHOICE_LABEL.confusing, "使い方・遊び方が分からなかった", "道具と遊びの両方で使う選択肢（PR #404 の ai-review の指摘）");
});
