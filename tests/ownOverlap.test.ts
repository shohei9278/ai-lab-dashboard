import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OWN_OVERLAP_RULE, OWN_OVERLAP_SCORE, askIdeas } from "../src/lib/loop";
import { viralFormsText, type CountedForm } from "../src/lib/viralForms";

// 既にある案件と同じ遊びの案は、案件の段階で分けて扱う（12/12 に運営者が決めた）
test("既にある案件との重なり: 動いている案件と同じなら出さず、止めた案件と同じなら上積みと手当てがあれば出してよいと、アイデア出しに渡す", async () => {
  assert.match(OWN_OVERLAP_RULE, /「アイデア・作成・集客中・判断待ち・継続」の案件と同じ案は出さない/);
  assert.match(OWN_OVERLAP_RULE, /「撤退・集客なし・見送り」の案件と同じ案は、前の案件にない上積みと、前の案件が伸びなかった理由/);
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  let sent = "";
  let input = "";
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    sent = String(b.instructions);
    input = String(b.input);
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] });
    assert.ok(sent.includes(OWN_OVERLAP_RULE));
    // 「最近出た案」の言い換えの禁止も、止めた案件の作り直しを除く（PR #403 の ai-review の指摘）
    assert.match(sent, /ただし、止めた案件（撤退・集客なし・見送り）の作り直しで、上の扱いを満たすものは除く/);
    assert.match(input, /最近出た案（選ばれなかったものも含む。同じ題材は出さない。止めた案件の作り直しで、決まりの扱いを満たすものは除く）/);
    assert.match(OWN_OVERLAP_RULE, /何をどう変えるかの具体的な手当て/, "案を出す側にも、具体的な手当てを求める（PR #403 の ai-review の指摘）");
    assert.doesNotMatch(sent, /既にある案件と重複しないこと（撤退・お休みしたものも含む/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
  const f = { name: "割る体感", how: "h", why: "w", works: [[1]], posts: [], people: 3, recent: 2, before: 1, workCount: 2, maxLikes: 2000, latest: "12/11", spreading: true } as CountedForm;
  assert.doesNotMatch(viralFormsText([f]), /既にある案件と重なるものは出さない/, "一律の禁止は残さない（PR #403 の ai-review の指摘）");
  // 採点は、上積みと具体的な手当ての両方を求める
  assert.match(OWN_OVERLAP_SCORE, /上積みと、前の案件が伸びなかった理由.*に対する具体的な手当て.*の両方/);
  assert.match(OWN_OVERLAP_SCORE, /理由に触れているだけで、手当てがないものも欠けているとみなす/);
  assert.match(viralFormsText([f]), /操作と結果の形の両方を変えて別の遊びにするか（案件の段階を問わず、これはよい）/);
  assert.match(viralFormsText([f]), /止めた案件なら、上積みと具体的な手当ての両方があるときだけ/);
});
