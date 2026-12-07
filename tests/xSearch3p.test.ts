import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { TWITTERAPI_MIN_CALL_USD, TWITTERAPI_PER_TWEET_USD, TwitterApiUnavailable, searchTopPosts, toWebQuery } from "../src/lib/xReactions";
import { X_READ_COST_USD, searchConfigured, searchEach, searchReadCostUsd, searchVia } from "../src/lib/xPost";
import { backfillViralReactions, reactionTargets, type ViralAnalysis } from "../src/lib/viralPosts";

// 話題の投稿・「欲しい」の声の検索を、twitterapi.io で読む（12/7 に運営者が決めた。鍵がなければ X の公式）
// 支払い・鍵の問題（401・402・403）で使えないときは、読んだ結果として扱わない（12/7 に、402 を「反応なし」と記録してしまった）

const X_ENV = { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" };
const noSleep = async () => {};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const raw = (id: string, likes: number) => ({ id, text: `t${id}`, createdAt: "Tue Dec 02 07:00:30 +0000 2026", likeCount: likes, retweetCount: 2, replyCount: 3, quoteCount: 1, bookmarkCount: 9, viewCount: 1000 });

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const keep: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    keep[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  const restore = () => { for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } };
  try {
    const r = fn();
    return r instanceof Promise ? r.finally(restore) : (restore(), r);
  } catch (e) {
    restore();
    throw e;
  }
}
// 呼ばれた URL を残す fetch（host と path で答えを決める）
function fakeFetch(route: (u: URL) => Response) {
  const calls: URL[] = [];
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    calls.push(u);
    return route(u);
  }) as typeof fetch;
  return { f, calls };
}

test("検索の書き方: X の公式の -is:retweet・-is:reply を、ウェブ検索の書き方に直す（ほかはそのまま）", () => {
  assert.equal(toWebQuery('(a OR "b c" OR url:pages.dev OR #x) -is:retweet -is:reply lang:ja'), '(a OR "b c" OR url:pages.dev OR #x) -filter:retweets -filter:replies lang:ja');
});

test("twitterapi.io の検索: 期間を書き方に足し、話題の順に読み、公式と同じ形で返す。費用はページごと。支払い・鍵の問題は投げる", async () => {
  const { f, calls } = fakeFetch((u) => (u.searchParams.get("cursor") ? json({ tweets: [raw("3", 5)], has_next_page: false }) : json({ tweets: [raw("1", 50), raw("2", 20)], has_next_page: true, next_cursor: "c" })));
  const r = await searchTopPosts("q -is:retweet", "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z", 30, { fetch: f, sleep: noSleep });
  assert.equal(calls[0].pathname, "/twitter/tweet/advanced_search");
  assert.equal(calls[0].searchParams.get("queryType"), "Top");
  assert.equal(calls[0].searchParams.get("query"), `q -filter:retweets since_time:${Date.parse("2026-12-01T00:00:00Z") / 1000} until_time:${Date.parse("2026-12-03T00:00:00Z") / 1000}`);
  assert.deepEqual(r.posts.map((p) => p.id), ["1", "2", "3"]);
  assert.deepEqual(r.posts[0].public_metrics, { like_count: 50, retweet_count: 2, reply_count: 3, quote_count: 1, bookmark_count: 9, impression_count: 1000 });
  assert.equal(r.posts[0].created_at, "2026-12-02T07:00:30.000Z");
  assert.ok(Math.abs(r.costUsd - (2 * TWITTERAPI_PER_TWEET_USD + Math.max(TWITTERAPI_PER_TWEET_USD, TWITTERAPI_MIN_CALL_USD))) < 1e-9);
  // 件数の上限（1ページ約20件なので、10件なら1ページだけ）
  const one = fakeFetch(() => json({ tweets: Array.from({ length: 20 }, (_, i) => raw(`a${i}`, i)), has_next_page: true, next_cursor: "c" }));
  assert.equal((await searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 10, { fetch: one.f, sleep: noSleep })).posts.length, 10);
  assert.equal(one.calls.length, 1);
  // 支払いの問題
  await assert.rejects(searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 10, { fetch: fakeFetch(() => json({}, 402)).f, sleep: noSleep }), TwitterApiUnavailable);
});

test("読み取り先: twitterapi.io の鍵があればそれ、なければ X の公式。どちらもなければ検索しない", () => {
  withEnv({ TWITTERAPI_IO_KEY: undefined, X_API_KEY: undefined, X_API_SECRET: undefined, X_ACCESS_TOKEN: undefined, X_ACCESS_SECRET: undefined }, () => {
    assert.equal(searchVia(), null);
    assert.equal(searchConfigured(), false);
  });
  withEnv({ TWITTERAPI_IO_KEY: undefined, ...X_ENV }, () => {
    assert.equal(searchVia(), "x-api");
    assert.equal(searchReadCostUsd(), X_READ_COST_USD);
  });
  withEnv({ TWITTERAPI_IO_KEY: "k3", ...X_ENV }, () => {
    assert.equal(searchVia(), "twitterapi-io");
    assert.equal(searchReadCostUsd(), TWITTERAPI_PER_TWEET_USD);
  });
});

test("検索: twitterapi.io が支払いの問題で使えなくなったら、そこから先は X の公式で読み、読み取り先ごとに費用を返す", async () => {
  await withEnv({ TWITTERAPI_IO_KEY: "k3", ...X_ENV }, async () => {
    let n3p = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if (u.hostname === "api.twitterapi.io") return ++n3p === 1 ? json({ tweets: [raw("1", 40)], has_next_page: false }) : json({}, 402);
      return json({ data: [{ id: "9", text: "x", public_metrics: { like_count: 30, retweet_count: 0, reply_count: 0, quote_count: 0 } }] });
    }) as typeof fetch;
    try {
      let read = 0;
      const r = await searchEach(["q1", "q2", "q3"], 10, "2026-12-01T00:00:00Z", (n) => { read += n; }, undefined, { sleep: noSleep });
      assert.deepEqual(r.posts.map((p) => p.id).sort(), ["1", "9"]);
      assert.equal(r.error, undefined);
      assert.equal(read, 3);
      assert.match(r.note ?? "", /2種類目から X の公式/);
      const by = Object.fromEntries(r.costs.map((c) => [c.via, c.usd]));
      assert.ok(by["twitterapi-io"] > 0);
      assert.equal(by["x-api"], 2 * X_READ_COST_USD);
    } finally {
      globalThis.fetch = real;
    }
  });
  // X の公式の鍵がなければ、失敗として返す（読めた分は返す）
  await withEnv({ TWITTERAPI_IO_KEY: "k3", X_API_KEY: undefined }, async () => {
    const r = await searchEach(["q1"], 10, "2026-12-01T00:00:00Z", () => {}, undefined, { fetch: fakeFetch(() => json({}, 402)).f, sleep: noSleep });
    assert.match(r.error ?? "", /twitterapi\.io を使えません/);
  });
});

const add = (n: number, likes: number, extra: Record<string, unknown> = {}) =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, author, text, analysis) VALUES (?, ?, 'search', 'ok', ?, datetime('now', '-1 days'), 1, '@maker', 'できた https://game.example.com', ?)")
    .run(`830000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, JSON.stringify({ genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", ...extra })).lastInsertRowid);
const reactionOf = (id: number) => (JSON.parse((db().prepare("SELECT analysis FROM viral_posts WHERE id = ?").get(id) as { analysis: string }).analysis) as ViralAnalysis).reaction;

test("反応: 支払い・鍵の問題では「なし」と決めずに止め、どの窓口も読めなければ次の日に読み直す。前に失敗を「なし」と記録した投稿はもう1回読む", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM events WHERE kind = 'viral-reaction'").run();
  // 前に、読み取りの失敗を「反応0件のなし」と記録した投稿（確かめた印がない）と、読めて少なかったと確かめた投稿
  const legacy = add(1, 9000, { reaction: { at: "", n: 0, none: true } });
  add(2, 8000, { reaction: { at: "", n: 0, none: true, checked: true } });
  const fresh = add(3, 7000);
  assert.deepEqual(reactionTargets(10).map((r) => r.id), [legacy, fresh]);
  await withEnv({ TWITTERAPI_IO_KEY: "k3", ANTHROPIC_API_KEY: "a" }, async () => {
    // どの窓口も読めない（500）: 「なし」にしない
    const broken = fakeFetch(() => json({}, 500));
    assert.equal(await backfillViralReactions({ fetch: broken.f, sleep: noSleep, call: (async () => ({})) as never }), 0);
    assert.equal("checked" in (reactionOf(legacy) ?? {}), false);
    // 支払いの問題: 「なし」にせず、しばらく読みに行かない
    const pay = fakeFetch(() => json({}, 402));
    assert.equal(await backfillViralReactions({ fetch: pay.f, sleep: noSleep, call: (async () => ({})) as never }), 0);
    assert.equal(reactionOf(fresh), undefined);
    const again = fakeFetch(() => json({ tweets: [] }));
    assert.equal(await backfillViralReactions({ fetch: again.f, sleep: noSleep }), 0);
    assert.equal(again.calls.length, 0, "止めている間は読みに行かない");
  });
});
