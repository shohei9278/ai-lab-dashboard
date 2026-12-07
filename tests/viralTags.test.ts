import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { FUN_TRAITS, funScaleText, parseFunPlace, parsePolish, parseTraits } from "../src/lib/funTraits";
import { AiOutputError } from "../src/lib/ai";
import { VIRAL_AUTO_SHOT_SINCE, analysisTags, applyViralTags, backfillViralShots, backfillViralTags, keepPrevTags, markTagTried, retagRows, type ViralAnalysis } from "../src/lib/viralPosts";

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
  assert.deepEqual(analysisTags(v, true), { fun: "content", polish: "low", traits: ["real", "varies"], scaleV: 2 });
  assert.deepEqual(analysisTags(v, false), { fun: "content", polish: null, traits: ["real", "varies"], scaleV: 2 });
  assert.deepEqual(analysisTags({}, true), { fun: null, polish: null, traits: [], scaleV: 2, traitsUnknown: true });
  // 型の答えがはっきりしない（配列でない・知らない名前だけ）ときは「型が分からない」。はっきり空の配列は「型なし」（PR #350 の ai-review の指摘）
  assert.equal(analysisTags({ fun: "look", traits: ["nope"] }, true).traitsUnknown, true);
  assert.equal(analysisTags({ fun: "look", traits: [] }, true).traitsUnknown, undefined);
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

test("文からの置き場と型: 答えは1件ずつ形と番号を確かめ、合わないものは無視し、答えのない投稿は空で埋める（PR #346 の ai-review の指摘）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(21, 1, 1);
  add(22, 1, 1, { polish: "high" });
  add(23, 1, 0);
  const id = (n: number) => (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get(`8100000000${String(n).padStart(5, "0")}`) as { id: number }).id;
  const [a, b, c] = [id(21), id(22), id(23)];
  applyViralTags([a, b, c], [null, "x", 3, [], { id: 99999, fun: "look" }, { id: String(a), fun: "look", traits: ["touch", "toString"] }, { id: b, fun: "constructor", traits: "real" }, { id: a, fun: "words" }]);
  const tags = (n: number) => { const v = JSON.parse(row(n).analysis) as Record<string, unknown>; return [v.fun, v.traits, v.polish]; };
  assert.deepEqual(tags(21), ["look", ["touch"], undefined]);
  assert.deepEqual(tags(22), [null, [], "high"], "見た目は触らない");
  assert.deepEqual(tags(23), [null, [], undefined], "答えがなくても空で埋める");
});

test("付け直しの2つの処理が同じ投稿を同時に扱っても、相手が付けた値を消さない（PR #346 の ai-review の指摘）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(31, 1, 1);
  const id = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("810000000000031") as { id: number }).id;
  // 画面の側が先に見た目を付け、文の側があとから（古いまとめを読んだまま）保存する
  db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.polish', 'high', '$.fun', 'look', '$.traits', json('[\"touch\"]'), '$.scaleV', 2) WHERE id = ?").run(id);
  applyViralTags([id], [{ id, fun: "words", traits: ["relatable"] }]);
  let v = JSON.parse(row(31).analysis) as Record<string, unknown>;
  assert.deepEqual([v.polish, v.fun, v.traits], ["high", "look", ["touch"]], "保存の時点で置き場が付いていれば書かない");
  // 文の側が先に置き場と型を付け、画面の側があとで失敗して、試した印を付ける
  add(32, 1, 1);
  const id2 = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("810000000000032") as { id: number }).id;
  applyViralTags([id2], [{ id: id2, fun: "content", traits: ["real"] }]);
  markTagTried({ id: id2 });
  v = JSON.parse(row(32).analysis) as Record<string, unknown>;
  assert.deepEqual([v.fun, v.traits, v.tagTried, v.why], ["content", ["real"], true, "w32"]);
});

test("画面での付け直しで AI が置き場・型・見た目を書かなかったときは、前の値を残す（空の配列をはっきり返したときはそれを使う。PR #346 の ai-review の指摘）", () => {
  const base: ViralAnalysis = { genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a" };
  const prev: ViralAnalysis = { ...base, fun: "look", traits: ["touch"], polish: "high" };
  const fresh = (v: Record<string, unknown>, saw = true) => keepPrevTags({ ...base, ...analysisTags(v, saw) }, v, prev);
  // 書かなかった
  assert.deepEqual(pick(fresh({})), ["look", ["touch"], "high"]);
  // 決めた値でなかった・配列でなかった
  assert.deepEqual(pick(fresh({ fun: "constructor", traits: "real", polish: "big" })), ["look", ["touch"], "high"]);
  // はっきり返した値は、新しい値を使う（空の配列も）
  assert.deepEqual(pick(fresh({ fun: "content", traits: [], polish: "low" })), ["content", [], "low"]);
  // 前のまとめがなければ、そのまま
  assert.deepEqual(pick(keepPrevTags({ ...base, ...analysisTags({}, true) }, {}, null)), [null, [], null]);
});
const pick = (a: ViralAnalysis) => [a.fun, a.traits, a.polish];

test("文からの置き場と型: AI が答えたが形が違ったときは空のまま先へ進め、呼び出しの失敗はやり直す（PR #346 の ai-review の指摘）", async () => {
  const pending = () => (db().prepare("SELECT COUNT(*) AS n FROM viral_posts WHERE json_type(analysis, '$.fun') IS NULL").get() as { n: number }).n;
  db().prepare("DELETE FROM viral_posts").run();
  add(41, 1, 1);
  add(42, 1, 1);
  // 呼び出し自体の失敗は、投げ直して、次の見回りでやり直す（印を付けない）
  await assert.rejects(backfillViralTags((async () => { throw new Error("通信の失敗"); }) as never), /通信の失敗/);
  assert.equal(pending(), 2);
  // 答えたが、items がない
  assert.equal(await backfillViralTags((async () => ({ note: "x" })) as never), 2);
  assert.equal(pending(), 0);
  // 答えたが、2回とも読み取れなかった
  db().prepare("DELETE FROM viral_posts").run();
  add(43, 1, 1);
  assert.equal(await backfillViralTags((async () => { throw new AiOutputError("AIの出力を読み取れませんでした（2回失敗）"); }) as never), 1);
  assert.equal(pending(), 0);
  const v = JSON.parse(row(43).analysis) as Record<string, unknown>;
  assert.deepEqual([v.fun, v.traits], [null, []]);
});

test("古い版の物差しで付けた投稿は、型だけを今の物差しで付け直す（置き場はそのまま。12/7 に「演出」を足した）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(51, 1, 1, { fun: "look", traits: ["touch"], polish: "high" });
  add(52, 1, 1, { fun: "content", traits: ["real"], scaleV: 2 });
  const id = (n: number) => (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get(`8100000000${String(n).padStart(5, "0")}`) as { id: number }).id;
  applyViralTags([id(51), id(52)], [{ id: id(51), fun: "words", traits: ["touch", "staging"] }, { id: id(52), fun: "words", traits: ["staging"] }]);
  const a = JSON.parse(row(51).analysis) as Record<string, unknown>;
  assert.deepEqual([a.fun, a.traits, a.polish, a.scaleV], ["look", ["touch", "staging"], "high", 2]);
  // 今の版で付けた投稿は触らない
  const b = JSON.parse(row(52).analysis) as Record<string, unknown>;
  assert.deepEqual([b.fun, b.traits], ["content", ["real"]]);
});

test("付け直しで答えが欠けた・知らない型の名前だけのときは前の型のまま2回までやり直し、だめなら「型が分からない」として数えない（PR #350 の ai-review の指摘）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(61, 1, 1, { fun: "look", traits: ["touch"] });
  add(62, 1, 1, { fun: "look", traits: ["touch"] });
  const id = (n: number) => (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get(`8100000000${String(n).padStart(5, "0")}`) as { id: number }).id;
  const tags = (n: number) => JSON.parse(row(n).analysis) as Record<string, unknown>;
  // 1回目: 61 は答えなし、62 は知らない名前だけ
  applyViralTags([id(61), id(62)], [{ id: id(62), traits: ["nope"] }]);
  for (const n of [61, 62]) assert.deepEqual([tags(n).traits, tags(n).scaleV, tags(n).retagTries], [["touch"], undefined, 1]);
  // 2回目: 61 は今度ははっきり空の配列（型なし）、62 はまた答えなし
  applyViralTags([id(61), id(62)], [{ id: id(61), traits: [] }]);
  assert.deepEqual([tags(61).traits, tags(61).scaleV, tags(61).retagTries, tags(61).traitsUnknown], [[], 2, undefined, undefined]);
  // 打ち切るときは、やり直しの回数を消す（次に版を上げたとき、またやり直せるように。PR #350 の ai-review の指摘）
  assert.deepEqual([tags(62).traits, tags(62).scaleV, tags(62).traitsUnknown, tags(62).retagTries], [["touch"], 2, true, undefined]);
  // 初めて付けるときも、型の答えがはっきりしなければ「型が分からない」
  add(63, 1, 1);
  applyViralTags([id(63)], [{ id: id(63), fun: "look" }]);
  assert.deepEqual([tags(63).fun, tags(63).scaleV, tags(63).traitsUnknown], ["look", 2, true]);
});
