import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { HIT_SERIES_RULE, OWN_OVERLAP_RULE, askIdeas, existingProjectsText, isHitProject } from "../src/lib/loop";
import { viralFormsText, type CountedForm } from "../src/lib/viralForms";

// 当たった案件は、題材を変えたシリーズを出してよい（12/12 に運営者が決めた）
test("当たり: 「広がる」で当たった・育てる段階・継続の案件に印を付け、題材を変えたシリーズを出してよいと伝える", () => {
  assert.equal(isHitProject({ stage: "live", spread_hit: 1, growth_phase: 0 }), true);
  assert.equal(isHitProject({ stage: "live", spread_hit: null, growth_phase: 1 }), true);
  assert.equal(isHitProject({ stage: "continued", spread_hit: null, growth_phase: 0 }), true);
  assert.equal(isHitProject({ stage: "live", spread_hit: 0, growth_phase: 0 }), false);
  const add = (title: string, stage: string, hit: number | null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, aim, spread_hit) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', 'spread', ?)").run(title, stage, hit).lastInsertRowid);
  const a = add("傘の一生スロット", "live", 1);
  const b = add("外れた案件", "live", 0);
  const lines = existingProjectsText().split("\n");
  assert.match(lines.find((l) => l.startsWith(`- #${a} `))!, /（広がる・集客中・当たり）/);
  assert.doesNotMatch(lines.find((l) => l.startsWith(`- #${b} `))!, /当たり/);
  assert.ok(OWN_OVERLAP_RULE.startsWith(HIT_SERIES_RULE));
  assert.match(HIT_SERIES_RULE, /題材を変えたシリーズは出してよい/);
  const f = { name: "スロット", how: "h", why: "w", works: [[1]], posts: [], people: 3, recent: 2, before: 1, workCount: 2, maxLikes: 2000, latest: "12/11", spreading: true } as CountedForm;
  assert.match(viralFormsText([f]), /「当たり」と付いた案件なら、題材を変えたシリーズにしてよい/);
});

test("重なりは、題材が違っても遊び方・使い方が同じなら重なりとみなすと、アイデア出しに伝える（PR #405 の ai-review の指摘）", async () => {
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
    assert.match(sys, /題名や題材が違っても、遊び方・使い方（何を、どう操作して、どんな形の結果が出るか）が同じなら重なりとみなす。題材を変えただけの案も重なり/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});
