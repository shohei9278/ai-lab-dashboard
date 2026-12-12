import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { IDEA_COMMENTS_MAX, IDEA_VOICES_MAX, askIdeas } from "../src/lib/loop";
import { outsideText } from "../src/lib/outside";
import { VIRAL_IDEA_ITEM_CHARS, viralIdeaText, type IdeaViral } from "../src/lib/viralPosts";
import { CHALLENGE_MOODS } from "../src/lib/challenge";

// アイデア出しの文を減らす（12/12 に運営者が決めた。頼む文が約5.2万字あり、その多くが過去の教訓・成績・外の声だった）

test("外の声: アイデア出しでは件数を減らす。ほかの場面は今までどおり", () => {
  db().prepare("DELETE FROM external_voices").run();
  for (let i = 0; i < 30; i++) db().prepare("INSERT INTO external_voices (project_id, source, text) VALUES (NULL, 'owner', ?)").run(`声の${i}`);
  const count = (t: string) => (t.match(/【声\d+】/g) ?? []).length;
  assert.equal(count(outsideText(undefined, undefined, { voices: IDEA_VOICES_MAX, comments: IDEA_COMMENTS_MAX })), IDEA_VOICES_MAX);
  assert.equal(count(outsideText()), 30);
  db().prepare("DELETE FROM external_voices").run();
});

test("話題の投稿: 1件の説明に上限を付ける（件数はそのまま）", () => {
  const long = { id: 1, manual: false, app: "作品", genre: "ジャンル", why: "理由".repeat(200), angle: "切り口", hook: "", format: "", visual: "", takeaway: "", type: "launch" } as unknown as IdeaViral;
  const short = { ...long, id: 2, why: "短い理由" } as IdeaViral;
  const lines = viralIdeaText([long, short]).replace(/<\/?external>/g, "").split("\n").filter((l) => l.startsWith("- 【投稿"));
  assert.equal(lines.length, 2);
  assert.ok([...lines[0]].length <= VIRAL_IDEA_ITEM_CHARS + 1 && lines[0].endsWith("…"), lines[0].slice(-20));
  assert.match(lines[1], /短い理由/);
  assert.ok(!lines[1].endsWith("…"));
});

test("挑戦枠の回は、教訓・成績・話題の投稿・外の声を渡さない。ふつうの回は渡す", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(JSON.parse(String(init?.body)).input)); // 頼む文（user）だけを見る（指示（system）には、教訓の扱い方の決まりが書いてある）
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  db().prepare("INSERT INTO external_voices (project_id, source, text) VALUES (NULL, 'owner', 'テストの声')").run();
  try {
    const mats = { viral: [], wants: [], forms: [] };
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats);
    assert.match(sent[0], /過去の教訓（/);
    assert.match(sent[0], /外の声（/);
    await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats, [], CHALLENGE_MOODS[0]);
    const lean = sent.at(-1)!;
    assert.doesNotMatch(lean, /過去の教訓（|外の声（|最近の成績（|宣伝の効いた手/); // 節の見出し（挑戦枠の頼みの「渡していない」の文は除く）
    assert.match(lean, /この回は挑戦枠/);
    assert.match(lean, /過去の教訓・成績・話題の投稿をわざと渡していない/);
    assert.match(lean, /既にある案件/, "重なりを防ぐ一覧は渡す");
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
    db().prepare("DELETE FROM external_voices").run();
  }
});
