import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { FUN_TRAITS, funScaleText, parseFunPlace, parsePolish, parseTraits } from "../src/lib/funTraits";
import { VIRAL_AUTO_SHOT_SINCE, analysisTags, backfillViralShots, retagRows } from "../src/lib/viralPosts";

// 話題の投稿の、面白さの置き場・見た目の作り込み・型（12/7 に運営者が決めた。funTraits.ts）

const add = (n: number, likes: number, shot: 0 | 1 | null, extra: Record<string, unknown> = {}) =>
  db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, analysis) VALUES (?, ?, 'manual', 'ok', ?, datetime('now', '-1 days'), ?, ?)")
    .run(`8100000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, shot, JSON.stringify({ genre: `g${n}`, format: "f", hook: "h", visual: "v", why: `w${n}`, takeaway: "t", angle: "a", ...extra }));
const row = (n: number) => db().prepare("SELECT page_shot, analysis FROM viral_posts WHERE tweet_id = ?").get(`8100000000${String(n).padStart(5, "0")}`) as { page_shot: number | null; analysis: string };

test("物差し: 決めた値だけを通す（組み込みの名前・知らない値は落とす）", () => {
  assert.equal(parseFunPlace("look"), "look");
  assert.equal(parseFunPlace("constructor"), null);
  assert.equal(parsePolish("high"), "high");
  assert.equal(parsePolish("unknown"), null);
  assert.deepEqual(parseTraits(["one_verb", "toString", "one_verb", 3, "varies"]), ["one_verb", "varies"]);
  assert.deepEqual(parseTraits("one_verb"), []);
  // AI への説明に、置き場・作り込み・型のすべてのキーが入る
  const text = funScaleText();
  for (const k of ["look", "content", "words", "useful", "high", "mid", "low", ...Object.keys(FUN_TRAITS)]) assert.ok(text.includes(k), k);
});

test("1件ずつの分析: 見た目の作り込みは、実際の画面を見たときだけ残す", () => {
  const v = { fun: "content", polish: "low", traits: ["real", "varies", "nope"] };
  assert.deepEqual(analysisTags(v, true), { fun: "content", polish: "low", traits: ["real", "varies"] });
  assert.deepEqual(analysisTags(v, false), { fun: "content", polish: null, traits: ["real", "varies"] });
  assert.deepEqual(analysisTags({}, true), { fun: null, polish: null, traits: [] });
});

test("付け直しの対象: 画面を撮れていて、見た目の作り込みをまだ記録していない投稿だけ（いいねの多い順・試したものは除く）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(1, 100, 1);
  add(2, 900, 1);
  add(3, 500, 1, { polish: "high" }); // 記録済み
  add(4, 800, 1, { polish: null }); // 画面を見て決められなかった（記録済みとみなす）
  add(5, 700, 1, { tagTried: true }); // 試して撮れなかった
  add(6, 999, 0); // 撮れなかった投稿
  add(7, 999, null); // 撮る前の投稿（撮り直しの側で扱う）
  assert.deepEqual(retagRows(10).map((r) => Number(r.tweet_id.slice(-3))), [2, 1]);
  assert.equal(retagRows(1).length, 1);
});

test("付け直しに失敗しても、画面を撮れた印は残し（アイデア出しに渡せる投稿を減らさない）、もう試さない印だけを付ける", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(11, 100, 1, { fun: "look", traits: ["touch"] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: "NOT_FOUND" }), { status: 404 })) as typeof fetch;
  try {
    const now = Date.parse(`${VIRAL_AUTO_SHOT_SINCE.replace(" ", "T")}Z`) + 86_400_000;
    assert.equal(await backfillViralShots(2, now), 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  const r = row(11);
  assert.equal(r.page_shot, 1);
  const a = JSON.parse(r.analysis) as Record<string, unknown>;
  assert.equal(a.tagTried, true);
  // 前のまとめ（置き場・型を含む）はそのまま
  assert.equal(a.why, "w11");
  assert.equal(a.fun, "look");
  assert.deepEqual(a.traits, ["touch"]);
  assert.equal(retagRows(10).length, 0);
});
