import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { TWITTERAPI_MIN_CALL_USD, TWITTERAPI_PER_TWEET_USD, fetchReactions, shareKeyOf } from "../src/lib/xReactions";
import { VIRAL_REACTIONS_PER_DAY, VIRAL_REACTION_MIN_LIKES, backfillViralReactions, parseReaction, reactionLines, reactionTargets, reactionText, readReaction, type ViralAnalysis } from "../src/lib/viralPosts";

// 伸びた投稿への反応を、外の読み取りサービス（twitterapi.io）で読んでまとめる（12/7 に運営者が決めた）

const noSleep = async () => {};
const tw = (id: string, text: string, likes = 0, media?: "video" | "photo") => ({ id, text, likeCount: likes, ...(media ? { extendedEntities: { media: [{ type: media }] } } : {}) });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

// 窓口ごとに答えを決めた fetch（呼ばれた URL を残す）
function fakeFetch(routes: Record<string, (u: URL) => Response>) {
  const calls: URL[] = [];
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    calls.push(u);
    const r = routes[u.pathname];
    return r ? r(u) : json({ tweets: [] });
  }) as typeof fetch;
  return { f, calls };
}

test("反応を読む: 返信・引用・作品のリンクを含む投稿を読み、同じ投稿は1つにし、混んでいたら待ってやり直す", async () => {
  let quoteTries = 0;
  const { f, calls } = fakeFetch({
    "/twitter/tweet/replies": (u) => (u.searchParams.get("cursor") ? json({ tweets: [tw("r2", "二枚目")], has_next_page: false }) : json({ tweets: [tw("r1", "復活演出きた", 5, "video"), tw("100", "本人")], has_next_page: true, next_cursor: "c1" })),
    "/twitter/tweet/quotes": () => (++quoteTries === 1 ? json({ detail: "busy" }, 503) : json({ tweets: [tw("q1", "オパール出た", 3, "photo"), tw("r1", "復活演出きた")], has_next_page: false })),
    "/twitter/tweet/advanced_search": () => json({ tweets: [tw("s1", "1億いった")], has_next_page: false }),
  });
  const got = await fetchReactions("100", "https://geode-wari.pages.dev/", "EKotobaMuseum", { fetch: f, sleep: noSleep });
  assert.deepEqual(got.tweets.map((t) => [t.id, t.kind, t.media]), [["r1", "reply", "video"], ["r2", "reply", null], ["q1", "quote", "image"], ["s1", "share", null]]);
  assert.deepEqual(got.errors, []);
  assert.equal(quoteTries, 2);
  const search = calls.find((u) => u.pathname === "/twitter/tweet/advanced_search")!;
  assert.equal(search.searchParams.get("query"), 'url:"geode-wari.pages.dev" -from:EKotobaMuseum');
  assert.ok(got.costUsd > 0);
});

test("反応を読む: 検索の書き方に入るホスト名・名前は決まった文字だけ。読めなかった窓口は、そこまでの分で進める", async () => {
  const { f, calls } = fakeFetch({
    "/twitter/tweet/replies": () => json({ error: "bad" }, 400),
    "/twitter/tweet/quotes": () => json({ tweets: [tw("q1", "a")], has_next_page: false }),
  });
  const got = await fetchReactions("100", 'evil" OR from:x', "a b", { fetch: f, sleep: noSleep });
  assert.equal(calls.some((u) => u.pathname === "/twitter/tweet/advanced_search"), false);
  assert.deepEqual(got.tweets.map((t) => t.id), ["q1"]);
  assert.equal(got.errors.length, 1);
  // 名前がおかしければ、本人を外す書き方は付けない
  const s = fakeFetch({});
  await fetchReactions("100", "https://example.com", "a b", { fetch: s.f, sleep: noSleep });
  assert.equal(s.calls.find((u) => u.pathname === "/twitter/tweet/advanced_search")!.searchParams.get("query"), 'url:"example.com"');
});

test("反応を読む: 画像・動画の情報が変な形でも止めず、画像・動画なしとして扱う（PR #347 の ai-review の指摘）", async () => {
  const { f } = fakeFetch({
    "/twitter/tweet/replies": () => json({ tweets: [
      { id: "m1", text: "ふつう", likeCount: 1, extendedEntities: { media: [{ type: "video" }] } },
      { id: "m2", text: "配列でない", likeCount: 1, extendedEntities: { media: "x" } },
      { id: "m3", text: "null が混ざる", likeCount: 1, extendedEntities: { media: [null, { type: "photo" }] } },
      { id: "m4", text: "入れ物が null", likeCount: 1, extendedEntities: null },
    ], has_next_page: false }),
  });
  const got = await fetchReactions("100", null, null, { fetch: f, sleep: noSleep });
  assert.deepEqual(got.tweets.map((t) => [t.id, t.media]), [["m1", "video"], ["m2", null], ["m3", "image"], ["m4", null]]);
  assert.deepEqual(got.errors, []);
});

test("シェアを探す文字列: ホスト名とパスまで（同じサイトのほかの作品を混ぜない）。おかしな文字なら探さない（PR #347 の ai-review の指摘）", () => {
  assert.equal(shareKeyOf("https://geode-wari.pages.dev/"), "geode-wari.pages.dev");
  assert.equal(shareKeyOf("https://www.ekotobagames.com/games/geode/?ref=x#top"), "ekotobagames.com/games/geode");
  assert.equal(shareKeyOf("https://example.com/a%22b"), null);
  assert.equal(shareKeyOf('evil" OR from:x'), null);
  assert.equal(shareKeyOf(null), null);
});

test("反応を読む: 費用は読めたページごとに（最低料金も）。形の崩れたページで止めても、読めた分と費用は残す（PR #347 の ai-review の指摘）", async () => {
  const twenty = Array.from({ length: 20 }, (_, i) => tw(`a${i}`, `返信${i}`));
  const { f } = fakeFetch({
    "/twitter/tweet/replies": (u) => (u.searchParams.get("cursor") ? json({ tweets: "x" }) : json({ tweets: twenty, has_next_page: true, next_cursor: "c" })),
  });
  const got = await fetchReactions("100", "https://example.com", null, { fetch: f, sleep: noSleep });
  assert.equal(got.tweets.length, 20);
  assert.equal(got.errors.length, 1);
  // 返信: 20件のページ + 崩れたページ（最低料金）、引用: 空のページ（最低料金）、シェア: 空のページ（最低料金）
  const want = 20 * TWITTERAPI_PER_TWEET_USD + 3 * TWITTERAPI_MIN_CALL_USD;
  assert.ok(Math.abs(got.costUsd - want) < 1e-9, `${got.costUsd} != ${want}`);
});

test("反応の文: 同じ文は1つにし、リンク・宛先を消し、いいねの多い順に並べる。画像・動画の数を数える", () => {
  const { lines, media } = reactionLines([
    { id: "1", text: "@a 脳汁 https://x.com/1", likes: 1, kind: "reply", media: null },
    { id: "2", text: "脳汁", likes: 9, kind: "quote", media: "video" },
    { id: "3", text: "オパール", likes: 5, kind: "share", media: "image" },
    { id: "4", text: "@b", likes: 50, kind: "reply", media: null },
    // 本文がなくても、画像・動画付きなら残す（PR #347 の ai-review の指摘）
    { id: "5", text: "https://game.example.com", likes: 7, kind: "share", media: "image" },
    { id: "6", text: "", likes: 3, kind: "quote", media: "video" },
    { id: "6", text: "", likes: 3, kind: "quote", media: "video" },
  ]);
  // 同じ文なら、いいねの多い方（引用・動画付き）を残す
  assert.deepEqual(lines, ["1. [引用・動画付き・いいね9] 脳汁", "2. [シェア・画像付き・いいね7] （本文なし）", "3. [シェア・画像付き・いいね5] オパール", "4. [引用・動画付き・いいね3] （本文なし）"]);
  assert.deepEqual(media, { video: 2, image: 2 });
});

test("反応のまとめ: 形の違う所は捨て、長さを切る。アイデア出しには、語られた瞬間の上位3つとシェアの形を渡す", () => {
  const rx = parseReaction({
    moments: [null, { what: "復活演出", count: 7, examples: ["脳汁", 3] }, { what: "大当たり", count: 18 }, { what: "" }, { what: "1億", count: -1 }, { what: "そろった", count: 5 }],
    tips: "x", wants: [{ what: "保存が消える", count: 3 }], share_form: "数字入りの定型文と画像", takeaway: 1,
  }, 120, { video: 2, image: 83 });
  assert.ok(!("none" in rx));
  if ("none" in rx) return;
  // 件数の多い順に並べる（PR #347 の ai-review の指摘）
  assert.deepEqual(rx.moments.map((m) => [m.what, m.count, m.examples]), [["大当たり", 18, []], ["復活演出", 7, ["脳汁"]], ["そろった", 5, []], ["1億", 0, []]]);
  // 9件目以降に件数の多い瞬間があっても落とさない
  const many = parseReaction({ moments: [...Array.from({ length: 9 }, (_, i) => ({ what: `m${i}`, count: 1 })), { what: "最多", count: 50 }] }, 10, { video: 0, image: 0 });
  if (!("none" in many)) assert.deepEqual([many.moments.length, many.moments[0].what], [8, "最多"]);
  assert.deepEqual(rx.tips, []);
  assert.equal(rx.takeaway, "");
  assert.equal(reactionText(rx), " / 反応で語られた瞬間: 大当たり（18件）・復活演出（7件）・そろった（5件） / シェアの形: 数字入りの定型文と画像");
  assert.equal(reactionText({ at: "", n: 2, none: true }), "");
  assert.equal(reactionText(undefined), "");
});

const add = (n: number, likes: number, daysAgo = 1, extra: Record<string, unknown> = {}) =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, author, text, analysis) VALUES (?, ?, 'search', 'ok', ?, datetime('now', ?), 1, '@maker', 'できた https://game.example.com', ?)")
    .run(`820000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, `-${daysAgo} days`, JSON.stringify({ genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", app: "石を割るゲーム", fun: "look", ...extra })).lastInsertRowid);
const analysisOf = (id: number) => JSON.parse((db().prepare("SELECT analysis FROM viral_posts WHERE id = ?").get(id) as { analysis: string }).analysis) as ViralAnalysis;

test("反応を読む対象: いいねが多く、取り込んで30日以内で、まだ読んでいない投稿を、いいねの多い順に", () => {
  db().prepare("DELETE FROM viral_posts").run();
  const a = add(1, VIRAL_REACTION_MIN_LIKES);
  const b = add(2, VIRAL_REACTION_MIN_LIKES * 10);
  add(3, VIRAL_REACTION_MIN_LIKES - 1);
  add(4, VIRAL_REACTION_MIN_LIKES * 20, 31);
  add(5, VIRAL_REACTION_MIN_LIKES * 30, 1, { reaction: { at: "", n: 0, none: true, checked: true } }); // 読めて少なかったと確かめた投稿
  assert.deepEqual(reactionTargets(10).map((r) => r.id), [b, a]);
});

test("反応を読んでまとめる: まとめに書き足し（ほかの項目は触らない）、読み取りの費用を残す。反応がほとんどなければ AI を呼ばない", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  const id = add(11, 9000);
  const r = db().prepare("SELECT * FROM viral_posts WHERE id = ?").get(id) as Parameters<typeof readReaction>[0];
  const many = Array.from({ length: 8 }, (_, i) => tw(`t${i}`, `反応${i}`, i, i === 0 ? "video" : undefined));
  const { f } = fakeFetch({ "/twitter/tweet/replies": () => json({ tweets: many, has_next_page: false }) });
  let asked = "";
  const call = (async (o: { user: string }) => { asked = o.user; return { moments: [{ what: "復活演出", count: 3, examples: ["きた"] }], share_form: "画像" }; }) as never;
  const before = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE model_id = 'twitterapi-io'").get() as { n: number }).n;
  await readReaction(r, { fetch: f, sleep: noSleep, call });
  const a = analysisOf(id);
  assert.equal(a.fun, "look");
  assert.equal(a.why, "w");
  assert.ok(a.reaction && !("none" in a.reaction));
  if (a.reaction && !("none" in a.reaction)) assert.deepEqual([a.reaction.n, a.reaction.media, a.reaction.moments[0].what], [8, { video: 1, image: 0 }, "復活演出"]);
  assert.match(asked, /石を割るゲーム/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE model_id = 'twitterapi-io'").get() as { n: number }).n, before + 1);
  // 反応がほとんどない
  const id2 = add(12, 9000);
  const r2 = db().prepare("SELECT * FROM viral_posts WHERE id = ?").get(id2) as Parameters<typeof readReaction>[0];
  let called = false;
  await readReaction(r2, { fetch: fakeFetch({}).f, sleep: noSleep, call: (async () => { called = true; return {}; }) as never });
  assert.equal(called, false);
  assert.deepEqual(analysisOf(id2).reaction && "none" in analysisOf(id2).reaction! ? true : false, true);
});

test("見回り: 鍵がなければ何もせず、1日の上限まで。読めなかった投稿は「なし」と残して先へ進む", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM events WHERE kind = 'viral-reaction'").run();
  const id = add(21, 9000);
  const keep = process.env.TWITTERAPI_IO_KEY;
  const keepAi = process.env.ANTHROPIC_API_KEY;
  delete process.env.TWITTERAPI_IO_KEY;
  try {
    process.env.ANTHROPIC_API_KEY = "test-anthropic";
    assert.equal(await backfillViralReactions({ fetch: fakeFetch({}).f, sleep: noSleep }), 0);
    process.env.TWITTERAPI_IO_KEY = "test-key";
    // まとめる Sonnet の鍵がなければ、有料の読み取りを始めない（PR #347 の ai-review の指摘）
    delete process.env.ANTHROPIC_API_KEY;
    const untouched = fakeFetch({});
    assert.equal(await backfillViralReactions({ fetch: untouched.f, sleep: noSleep }), 0);
    assert.equal(untouched.calls.length, 0);
    process.env.ANTHROPIC_API_KEY = "test-anthropic";
    // AI の答えを読めなかった: 読めた件数と一緒に「まとめ失敗」と残して先へ進む（PR #348 の ai-review の指摘）
    const many = Array.from({ length: 6 }, (_, i) => tw(`u${i}`, `反応${i}`));
    const f = fakeFetch({ "/twitter/tweet/replies": () => json({ tweets: many, has_next_page: false }) }).f;
    assert.equal(await backfillViralReactions({ fetch: f, sleep: noSleep, call: (async () => { throw new Error("読めない"); }) as never }), 1);
    const rx = analysisOf(id).reaction;
    assert.ok(rx && "none" in rx && rx.summaryFailed && rx.n === 6);
    // 1日の上限
    for (let i = 0; i < VIRAL_REACTIONS_PER_DAY; i++) db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (NULL, 'system', 'viral-reaction', 'x')").run();
    add(22, 9000);
    assert.equal(await backfillViralReactions({ fetch: f, sleep: noSleep, call: (async () => ({})) as never }), 0);
  } finally {
    if (keep === undefined) delete process.env.TWITTERAPI_IO_KEY;
    else process.env.TWITTERAPI_IO_KEY = keep;
    if (keepAi === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = keepAi;
  }
});
