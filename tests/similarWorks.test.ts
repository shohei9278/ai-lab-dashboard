import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { getProject, writeDevDesign } from "../src/lib/loop";
import { DESIGN_CANDIDATES, SIMILAR_NOTICE_LIKES, noticeSimilar, parseSimilar, similarDesignText, similarRule } from "../src/lib/similarWorks";

// 似た話題作と比べる（12/9 に運営者が決めた。#78 石割りガチャのあとに、もっと深く作り込んだ「ジオード割り」が話題になった）

const tool = (title: string, stage: string, solution = "石を3回たたいて割る") =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES (?, 't', 'p', ?, 'h', 'r', ?, 'claude', 'tool', 'spread')").run(title, solution, stage).lastInsertRowid);
const viral = (likes: number, analysis: object, source = "search") =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, analysis) VALUES (?, ?, ?, 'ok', ?, ?)").run(String(Math.random()).slice(2, 14), "https://x.com/a/status/1", source, likes, JSON.stringify({ genre: "g", format: "f", hook: "", visual: "", why: "w", takeaway: "", angle: "", ...analysis })).lastInsertRowid);
const proposals = () => db().prepare("SELECT title, how, status, project_id, ref_id FROM plan_requests WHERE source = 'similar' ORDER BY id").all() as { title: string; how: string; status: string; project_id: number; ref_id: number }[];

beforeEach(() => {
  for (const t of ["plan_requests", "viral_posts"]) db().prepare(`DELETE FROM ${t}`).run();
  db().prepare("UPDATE projects SET stage = 'killed'").run(); // 前のテストの案件は、比べる相手から外す（記録が案件を指しているので消さない）
});

test("まとめの AI には、公開中・お休み中のツールだけを並べ、同じ遊びのものだけ答えさせる。知らない番号・見送った案件は捨てる", () => {
  assert.equal(similarRule(), "");
  const live = tool("石割りガチャ ― その石ころの中に", "live"), hold = tool("お餅", "hold", "箸で餅を引っぱる"), killed = tool("終わった案", "killed");
  const rule = similarRule();
  assert.match(rule, new RegExp(`#${live} 石割りガチャ`));
  assert.match(rule, new RegExp(`#${hold} お餅: 箸で餅を引っぱる`));
  assert.doesNotMatch(rule, /終わった案/);
  assert.match(rule, /同じ題材で、同じ遊び方・使い方のものだけ/);
  assert.deepEqual(parseSimilar([{ id: `#${live}`, gap: " 9種を集める棚 " }, { id: killed, gap: "x" }, { id: 999 }, { id: live, gap: "重なり" }, "x"]), [{ id: live, gap: "9種を集める棚" }]);
  assert.deepEqual(parseSimilar(null), []);
});

test("同じ遊びの話題作が来たら、提案箱で運営者に知らせる。少ないいいね・同じ話題作の2回目は知らせず、いいねの多い話題作が来たら置き換える", () => {
  const id = tool("石割りガチャ ― その石ころの中に", "live");
  const s = [{ id, gap: "標本棚と所持金のやりくり" }];
  assert.equal(noticeSimilar({ id: 1, url: "u", likes: SIMILAR_NOTICE_LIKES - 1, source: "search" }, "石を割る", s), 0);
  const small = viral(1412, {}, "manual");
  assert.equal(noticeSimilar({ id: small, url: "https://x.com/a/status/2", likes: 1412, source: "manual" }, "石を買って割る", s), 1);
  assert.equal(noticeSimilar({ id: small, url: "u", likes: 1412, source: "manual" }, "石を買って割る", s), 0);
  const big = viral(28531, {});
  assert.equal(noticeSimilar({ id: big, url: "https://x.com/a/status/3", likes: 28531, source: "search" }, "石を割って結晶を集める", s), 1);
  const ps = proposals();
  assert.deepEqual(ps.map((p) => [p.status, p.ref_id]), [["declined", small], ["open", big]]);
  assert.match(ps[1].title, new RegExp(`#${id}「石割りガチャ」に似た話題作（いいね2.9万）`));
  assert.match(ps[1].how, /この作品にあって #\d+ にないもの: 標本棚と所持金のやりくり/);
  // 返事待ちの知らせより少ないいいねの話題作では、置き換えない
  assert.equal(noticeSimilar({ id: viral(5000, {}), url: "u", likes: 5000, source: "search" }, "x", s), 0);
  // 公開中・お休み中でない案件には知らせない
  const killed = tool("終わった案", "killed");
  assert.equal(noticeSimilar({ id: viral(9000, {}), url: "u", likes: 9000, source: "search" }, "x", [{ id: killed, gap: "" }]), 0);
});

test("設計書: 比べる相手の候補を、この案件に似た話題作を先に渡し、似た話題作との比べの見出しを書かせる", async () => {
  const id = tool("石割り", "idea");
  for (let i = 0; i < DESIGN_CANDIDATES + 3; i++) viral(100000 - i, { app: `人気の作品${i}` });
  viral(10, { app: "石を割って結晶を集める", similar: [{ id, gap: "棚" }], play: { eye: "真上から石を見る", motion: "チェーンで締める", surface: "", share: "", apply: "", at: "", videos: 0, images: 1, scores: {} } });
  const text = similarDesignText(id);
  assert.match(text.split("\n").find((l) => l.includes("話題作"))!, /石を割って結晶を集める.*チェーンで締める/);
  assert.equal(text.match(/- 話題作/g)?.length, DESIGN_CANDIDATES);
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol" });
  let sent = "";
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent = String(init?.body);
    const out = { moment: { what: "割れる", real: ["a", "b"], how: "平面", checks: ["1", "2", "3"] }, design: "## 一言で\n割る" };
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(out), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await writeDevDesign(getProject(id)!);
    assert.match(sent, /## 似た話題作との比べ/);
    assert.match(sent, /このツールがはっきり勝つ所を1つ/);
    assert.match(sent, /比べる相手の候補/);
    assert.match(sent, /石を割って結晶を集める/);
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});
