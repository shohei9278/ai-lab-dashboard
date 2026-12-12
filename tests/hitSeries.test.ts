import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { HIT_SERIES_RULE, OWN_OVERLAP_RULE, askIdeas, existingProjectsText, isHitProject, OWN_OVERLAP_SCORE, REASON_SCORE_CHARS, reasonForScore } from "../src/lib/loop";
import { readFileSync } from "node:fs";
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

test("採点に渡す説明は、末尾や600字より後ろの #番号 も先に並べる（PR #405 の ai-review の指摘）", () => {
  const long = "あ".repeat(598) + "。傘スロット #123 のシリーズ。";
  const t = reasonForScore(long);
  assert.match(t, /^（説明に出てくる案件の番号: #123）/);
  assert.equal(reasonForScore("#12 と #12 と #7"), "（説明に出てくる案件の番号: #12・#7）#12 と #12 と #7");
  assert.equal(reasonForScore("番号なし"), "番号なし");
  assert.equal(reasonForScore(undefined), "（書かれていない）");
  assert.match(OWN_OVERLAP_RULE, /reason の最初に、どの案件のシリーズか（#番号）を書く/);
});

test("採点は、重なった案件ごとに見て、シリーズでもほかの案件との重なりは許さない（PR #405 の ai-review の指摘）", () => {
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(src, /同じだった案件ごとに、その案件の段階で分けて見る/);
  assert.match(src, /ほかの案件とも同じなら、その案件については、この先の決まりどおりに見る（シリーズでも、ほかの案件との重なりは許さない）/);
  assert.match(src, /reasonForScore\(c\.idea\.reason\)/);
});

test("採点に渡す説明は、番号の一覧も含めて600字に収め、番号の途中では切らない（PR #405 の ai-review の残り）", () => {
  const head = "（説明に出てくる案件の番号: #123）";
  const room = REASON_SCORE_CHARS - head.length;
  for (const at of [room - 3, room - 2, room - 1, room]) {
    const t = reasonForScore("あ".repeat(at) + "#123 のシリーズ。" + "い".repeat(50));
    assert.ok(t.length <= REASON_SCORE_CHARS, `${at}: ${t.length}`);
    assert.ok(t.startsWith(head));
    const body = t.slice(head.length);
    assert.deepEqual(body.match(/#\d+/g) ?? [], body.includes("#123") ? ["#123"] : [], `${at}: ${body.slice(-6)}`);
    assert.ok(!/#$/.test(body));
  }
  // 収まるなら、そのまま
  assert.equal(reasonForScore("#5 のシリーズ"), "（説明に出てくる案件の番号: #5）#5 のシリーズ");
  // 番号がたくさんあっても、一覧は10件まで
  const many = Array.from({ length: 30 }, (_, i) => `#${i + 1}`).join(" ");
  assert.equal((reasonForScore(many).match(/^（[^）]*）/)?.[0].match(/#\d+/g) ?? []).length, 10);
});

test("シリーズとして許すのは元の当たり案件との重なりだけと、案を出す側と採点の両方に書く（PR #405 の ai-review の残り）", () => {
  assert.match(HIT_SERIES_RULE, /シリーズとして許すのは、その当たり案件との重なりだけ（当たり案件の段階は問わない）。ほかの案件とも同じなら、その案件については次の決まりに従う/);
  assert.match(OWN_OVERLAP_RULE, /当たり案件のシリーズでない重なりは（シリーズの案が、ほかの案件と重なる場合も）、重なった案件ごとに次のとおり/);
  assert.match(OWN_OVERLAP_SCORE, /^当たり案件のシリーズとして減点しなかった重なり（その当たり案件との重なり）には、この決まりを使わない/);
});
