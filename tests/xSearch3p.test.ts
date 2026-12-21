import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { TWITTERAPI_PAUSE_MS, TWITTERAPI_PER_CALL_USD, TWITTERAPI_PER_TWEET_USD, fetchReactions, pauseTwitterApi, searchTopPosts, toWebQuery, twitterApiPaused } from "../src/lib/xReactions";
import { X_READ_COST_USD, searchConfigured, searchEach, searchReadCostUsd, searchVia } from "../src/lib/xPost";
import { backfillViralReactions, reactionTargets, readReaction, type ViralAnalysis } from "../src/lib/viralPosts";

// 話題の投稿・「欲しい」の声の検索を、外の読み取りサービスで読む（12/7 に運営者が決めた。鍵がなければ X の公式。12/21 に twitterapi.io から TwitterAPIs に乗り換えた）
// 支払い・鍵の問題（401・402）とサービスの終了（410）で使えないときは、読んだ結果として扱わない（12/7 に、402 を「反応なし」と記録してしまった）

const X_ENV = { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" };
const noSleep = async () => {};
// 止める印を消す（前のテストで止めた分を戻す）
const unpause = () => pauseTwitterApi(Date.now() - TWITTERAPI_PAUSE_MS - 1);
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const raw = (id: string, likes: number) => ({ id, text: `t${id}`, created_at: "Tue Dec 02 07:00:30 +0000 2026", favorite_count: likes, retweet_count: 2, reply_count: 3, quote_count: 1, bookmark_count: 9, view_count: 1000 });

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

test("外の読み取りサービスの検索: 期間を書き方に足し、話題の順に読み、公式と同じ形で返す。費用はページごと。支払い・鍵の問題は投げる", async () => {
  const { f, calls } = fakeFetch((u) => (u.searchParams.get("cursor") ? json({ tweets: [raw("3", 5)], has_next_page: false }) : json({ tweets: [raw("1", 50), raw("2", 20)], has_next_page: true, next_cursor: "c" })));
  const r = await searchTopPosts("q -is:retweet", "2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z", 30, { fetch: f, sleep: noSleep });
  assert.equal(calls[0].pathname, "/twitter/tweet/advanced_search");
  assert.equal(calls[0].searchParams.get("product"), "Top");
  assert.equal(calls[0].searchParams.get("query"), `q -filter:retweets since_time:${Date.parse("2026-12-01T00:00:00Z") / 1000} until_time:${Date.parse("2026-12-03T00:00:00Z") / 1000}`);
  assert.deepEqual(r.posts.map((p) => p.id), ["1", "2", "3"]);
  assert.deepEqual(r.posts[0].public_metrics, { like_count: 50, retweet_count: 2, reply_count: 3, quote_count: 1, bookmark_count: 9, impression_count: 1000 });
  assert.equal(r.posts[0].created_at, "2026-12-02T07:00:30.000Z");
  assert.ok(Math.abs(r.costUsd - 2 * TWITTERAPI_PER_CALL_USD) < 1e-9);
  // 件数の上限（1ページ約20件なので、10件なら1ページだけ）
  const one = fakeFetch(() => json({ tweets: Array.from({ length: 20 }, (_, i) => raw(`a${i}`, i)), has_next_page: true, next_cursor: "c" }));
  assert.equal((await searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 10, { fetch: one.f, sleep: noSleep })).posts.length, 10);
  assert.equal(one.calls.length, 1);
  // 支払いの問題: 投げずに知らせ、それまでに読めた分と費用は返す（PR #348 の ai-review の指摘）
  const mid = fakeFetch((u) => (u.searchParams.get("cursor") ? json({}, 402) : json({ tweets: [raw("1", 5)], has_next_page: true, next_cursor: "c" })));
  const r2 = await searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 40, { fetch: mid.f, sleep: noSleep });
  assert.deepEqual(r2.posts.map((p) => p.id), ["1"]);
  assert.match(r2.unavailable ?? "", /402/);
  assert.ok(r2.costUsd > 0);
});

test("反応を読む: 支払いの問題が起きたら残りの窓口は読まず、読めた分と費用を返す（PR #348 の ai-review の指摘）", async () => {
  const { f, calls } = fakeFetch((u) => (u.pathname === "/twitter/tweet/replies" ? json({ tweets: [{ id: "r1", text: "a", favorite_count: 1 }], has_next_page: false }) : json({}, 402)));
  const got = await fetchReactions("100", "https://example.com", null, { fetch: f, sleep: noSleep });
  assert.deepEqual(got.tweets.map((t) => t.id), ["r1"]);
  assert.match(got.unavailable ?? "", /402/);
  assert.ok(got.costUsd > 0);
  assert.equal(calls.some((u) => u.pathname === "/twitter/tweet/advanced_search"), false, "残りの窓口は読まない");
});

test("読み取り先: TwitterAPIs の鍵があればそれ、なければ X の公式。どちらもなければ検索しない。止めている間は X の公式", () => {
  unpause();
  withEnv({ TWITTERAPIS_KEY: undefined, X_API_KEY: undefined, X_API_SECRET: undefined, X_ACCESS_TOKEN: undefined, X_ACCESS_SECRET: undefined }, () => {
    assert.equal(searchVia(), null);
    assert.equal(searchConfigured(), false);
  });
  withEnv({ TWITTERAPIS_KEY: undefined, ...X_ENV }, () => {
    assert.equal(searchVia(), "x-api");
    assert.equal(searchReadCostUsd(), X_READ_COST_USD);
  });
  withEnv({ TWITTERAPIS_KEY: "k3", ...X_ENV }, () => {
    assert.equal(searchVia(), "twitterapis");
    assert.equal(searchReadCostUsd(), TWITTERAPI_PER_TWEET_USD);
    pauseTwitterApi();
    assert.equal(searchVia(), "x-api");
    unpause();
  });
});

test("検索: TwitterAPIs が支払いの問題で使えなくなったら、そこから先は X の公式で読み、読み取り先ごとに費用を返す。次の検索でも使わない", async () => {
  unpause();
  await withEnv({ TWITTERAPIS_KEY: "k3", ...X_ENV }, async () => {
    let n3p = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if (u.hostname === "api.twitterapis.com") return ++n3p === 1 ? json({ tweets: [raw("1", 40)], has_next_page: false }) : json({}, 402);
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
      assert.ok(by["twitterapis"] > 0);
      assert.equal(by["x-api"], 2 * X_READ_COST_USD);
      // 止める印は、次の検索（英語・「欲しい」の声）でも効く（PR #348 の ai-review の指摘）
      assert.equal(twitterApiPaused(), true);
      const before = n3p;
      const next = await searchEach(["q4"], 10, "2026-12-01T00:00:00Z", () => {}, undefined, { sleep: noSleep });
      assert.equal(n3p, before, "TwitterAPIs は読みに行かない");
      assert.deepEqual(next.costs.map((c) => c.via), ["x-api"]);
    } finally {
      globalThis.fetch = real;
    }
  });
  // X の公式の鍵がなければ、失敗として返す（読めた分は返す）
  unpause();
  await withEnv({ TWITTERAPIS_KEY: "k3", X_API_KEY: undefined }, async () => {
    const r = await searchEach(["q1"], 10, "2026-12-01T00:00:00Z", () => {}, undefined, { fetch: fakeFetch(() => json({}, 402)).f, sleep: noSleep });
    assert.match(r.error ?? "", /TwitterAPIs を使えません/);
  });
});

const add = (n: number, likes: number, extra: Record<string, unknown> = {}) =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, author, text, analysis) VALUES (?, ?, 'search', 'ok', ?, datetime('now', '-1 days'), 1, '@maker', 'できた https://game.example.com', ?)")
    .run(`830000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, JSON.stringify({ genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", ...extra })).lastInsertRowid);
const reactionOf = (id: number) => (JSON.parse((db().prepare("SELECT analysis FROM viral_posts WHERE id = ?").get(id) as { analysis: string }).analysis) as ViralAnalysis).reaction;

test("反応: 支払い・鍵の問題では「なし」と決めずに止め、どの窓口も読めなければ次の日に読み直す。前に失敗を「なし」と記録した投稿はもう1回読む", async () => {
  unpause();
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM events WHERE kind = 'viral-reaction'").run();
  // 前に、読み取りの失敗を「反応0件のなし」と記録した投稿（確かめた印がない）と、読めて少なかったと確かめた投稿
  const legacy = add(1, 9000, { reaction: { at: "", n: 0, none: true } });
  add(2, 8000, { reaction: { at: "", n: 0, none: true, checked: true } });
  const fresh = add(3, 7000);
  assert.deepEqual(reactionTargets(10).map((r) => r.id), [legacy, fresh]);
  await withEnv({ TWITTERAPIS_KEY: "k3", ANTHROPIC_API_KEY: "a" }, async () => {
    // どの窓口も読めない（500）: 「なし」にしない
    const broken = fakeFetch(() => json({}, 500));
    assert.equal(await backfillViralReactions({ fetch: broken.f, sleep: noSleep, call: (async () => ({})) as never }), 0);
    assert.equal("checked" in (reactionOf(legacy) ?? {}), false);
    // 次の日まで待つ（同じ日には選ばない。PR #348 の ai-review の指摘）
    assert.deepEqual(reactionTargets(10).map((r) => r.id), [fresh]);
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.reactionRetryAt', datetime('now', '-1 minutes')) WHERE id = ?").run(legacy);
    assert.deepEqual(reactionTargets(10).map((r) => r.id), [legacy, fresh]);
    // 支払いの問題: 「なし」にせず、しばらく読みに行かない
    const pay = fakeFetch(() => json({}, 402));
    assert.equal(await backfillViralReactions({ fetch: pay.f, sleep: noSleep, call: (async () => ({})) as never }), 0);
    assert.equal(reactionOf(fresh), undefined);
    const again = fakeFetch(() => json({ tweets: [] }));
    assert.equal(await backfillViralReactions({ fetch: again.f, sleep: noSleep }), 0);
    assert.equal(again.calls.length, 0, "止めている間は読みに行かない");
  });
});

test("反応: 一部の窓口だけ読めて少なかったときは「なし」にせず読み直す。まとめに失敗したときは、読めた件数と一緒に「まとめ失敗」と残す（PR #348 の ai-review の指摘）", async () => {
  unpause();
  db().prepare("DELETE FROM viral_posts").run();
  const row = (id: number) => db().prepare("SELECT * FROM viral_posts WHERE id = ?").get(id) as Parameters<typeof readReaction>[0];
  const a = add(11, 9000);
  // 返信は3件読めたが、引用は読めなかった
  const partial = fakeFetch((u) => (u.pathname === "/twitter/tweet/replies" ? json({ tweets: [1, 2, 3].map((i) => ({ id: `r${i}`, text: `返信${i}`, favorite_count: i })), has_next_page: false }) : json({}, 500)));
  await assert.rejects(readReaction(row(a), { fetch: partial.f, sleep: noSleep }), /反応を読めませんでした/);
  assert.equal(reactionOf(a), undefined);
  // 6件読めたが、まとめの AI の答えを読めなかった
  const b = add(12, 9000);
  const six = fakeFetch((u) => (u.pathname === "/twitter/tweet/replies" ? json({ tweets: [1, 2, 3, 4, 5, 6].map((i) => ({ id: `s${i}`, text: `反応${i}`, favorite_count: i })), has_next_page: false }) : json({ tweets: [] })));
  await readReaction(row(b), { fetch: six.f, sleep: noSleep, call: (async () => { throw new Error("読めない"); }) as never });
  const rx = reactionOf(b) as Record<string, unknown>;
  assert.deepEqual([rx.n, rx.none, rx.summaryFailed], [6, true, true]);
});

// 12/19 に twitterapi.io が終わり、どの呼び出しも 410 になった。410 も使えないものとして扱い、検索は X の公式に切り替える（12/21）
test("TwitterAPIs: 鍵は Authorization に付け、最初のページは cursor を送らない。410 は使えない扱い、403 はその投稿だけの失敗", async () => {
  const { f, calls } = fakeFetch(() => json({ tweets: [], next_cursor: "" }));
  const keep = process.env.TWITTERAPIS_KEY;
  process.env.TWITTERAPIS_KEY = "kk";
  let auth: string | null = null;
  const spy: typeof fetch = async (input, init) => { auth = new Headers(init?.headers).get("authorization"); return f(input, init); };
  try {
    await searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 10, { fetch: spy, sleep: noSleep });
  } finally {
    if (keep === undefined) delete process.env.TWITTERAPIS_KEY; else process.env.TWITTERAPIS_KEY = keep;
  }
  assert.equal(auth, "Bearer kk");
  assert.equal(calls[0].hostname, "api.twitterapis.com");
  assert.equal(calls[0].searchParams.has("cursor"), false);
  const gone = await searchTopPosts("q", "2026-12-01T00:00:00Z", undefined, 10, { fetch: fakeFetch(() => json({ error: "service_discontinued" }, 410)).f, sleep: noSleep });
  assert.match(gone.unavailable ?? "", /410/);
  const denied = await fetchReactions("100", null, null, { fetch: fakeFetch(() => json({ error: "forbidden" }, 403)).f, sleep: noSleep });
  assert.equal(denied.unavailable, undefined);
  assert.ok(denied.errors.some((e) => /403/.test(e)));
});

test("TwitterAPIs: 返信・引用は id で頼み、画像・動画は media の並びからも読む。引用は has_more が false なら次を読まない", async () => {
  const media = [{ type: "photo", media_url_https: "https://pbs.twimg.com/media/a.jpg" }];
  const { f, calls } = fakeFetch((u) => (u.pathname === "/twitter/tweet/quotes"
    ? json({ tweets: [{ id: "q1", text: "見て", favorite_count: 4, media }], next_cursor: "c", has_more: false })
    : json({ tweets: [], next_cursor: "" })));
  const got = await fetchReactions("100", null, null, { fetch: f, sleep: noSleep });
  const q = got.tweets.find((t) => t.id === "q1");
  assert.equal(q?.likes, 4);
  assert.equal(q?.media, "image");
  assert.equal(q?.files?.[0]?.url, "https://pbs.twimg.com/media/a.jpg?name=small");
  assert.equal(calls.filter((u) => u.pathname === "/twitter/tweet/quotes").length, 1);
  assert.ok(calls.every((u) => u.pathname === "/twitter/tweet/advanced_search" || u.searchParams.get("id") === "100"));
});

// 混んでいる（503 を待ってやり直しても）・その検索だけ断られた（403）ときも、残りの検索は X の公式で読む。止める印は付けない（PR #509 の ai-review の指摘）
test("検索: TwitterAPIs が混んでいる・断ったら、その回は X の公式で読み続ける（止める印は付けない）", async () => {
  unpause();
  await withEnv({ TWITTERAPIS_KEY: "k3", ...X_ENV }, async () => {
    for (const status of [503, 403]) {
      let n3p = 0;
      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = new URL(String(input instanceof Request ? input.url : input));
        if (u.hostname === "api.twitterapis.com") return ++n3p === 1 ? json({ tweets: [raw("1", 40)], next_cursor: "" }) : json({ error: "x" }, status);
        return json({ data: [{ id: `9${u.searchParams.get("query")}`, text: "x", public_metrics: { like_count: 30, retweet_count: 0, reply_count: 0, quote_count: 0 } }] });
      }) as typeof fetch;
      try {
        const r = await searchEach(["q1", "q2", "q3"], 10, "2026-12-01T00:00:00Z", () => {}, undefined, { sleep: noSleep });
        assert.equal(r.error, undefined, `${status}`);
        assert.equal(r.posts.length, 3, `${status}: q1 は TwitterAPIs、q2・q3 は X の公式`);
        assert.match(r.note ?? "", /2種類目から X の公式/);
        assert.equal(twitterApiPaused(), false);
      } finally {
        globalThis.fetch = real;
      }
    }
  });
});

// 概要だけの並び（media）と詳しい並び（extended_entities.media）が両方あるときも、ファイルを取り出せる方を使う（PR #509 の ai-review の指摘）
test("画像・動画: 先の並びから取り出せなければ、次の並びから読む", async () => {
  const video = { type: "video", video_info: { variants: [{ content_type: "video/mp4", bitrate: 832000, url: "https://video.twimg.com/a.mp4" }] } };
  const { f } = fakeFetch((u) => (u.pathname === "/twitter/tweet/replies"
    ? json({ tweets: [{ id: "r1", text: "見て", favorite_count: 1, media: [{ type: "video" }], extended_entities: { media: [video] } }], next_cursor: "" })
    : json({ tweets: [], next_cursor: "" })));
  const got = await fetchReactions("100", null, null, { fetch: f, sleep: noSleep });
  const r = got.tweets.find((t) => t.id === "r1");
  assert.equal(r?.media, "video");
  assert.deepEqual(r?.files, [{ type: "video", url: "https://video.twimg.com/a.mp4" }]);
});
