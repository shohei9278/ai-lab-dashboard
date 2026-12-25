import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { clampPerQuery, lagWindow, searchSince } from "../src/lib/xPost";
import { VIRAL_MIN_LIKES, VIRAL_PICKS, VIRAL_QUERIES, VIRAL_QUERIES_EN, drainQueue, maybeScheduledSearch, pickViral, searchAll, searchDue, searchReads } from "../src/lib/viralPosts";
import { WANT_QUERIES } from "../src/lib/userWants";
import { VIRAL_GAME_QUERIES, VIRAL_GAME_QUERIES_EN, searchViral, viralQueriesFor } from "../src/lib/viralPosts";

// このファイルのテストは、全部の言葉で読む形を見る（ゲームの投稿だけを読む形は、いちばん下のテストで見る。12/23 に初めの値をゲームだけにした）
saveSettings({ viralGameOnly: false });

test("話題の投稿の検索: 読み始めは前回の検索のあと（7日より前・未来・なしなら、読める一番古いところ）", () => {
  const now = Date.parse("2026-11-17T12:00:00Z");
  const oldest = "2026-11-10T13:00:00Z";
  assert.equal(searchSince(undefined, now), oldest);
  assert.equal(searchSince("", now), oldest);
  assert.equal(searchSince("2026-11-16T09:30:15.123Z", now), "2026-11-16T09:30:15Z");
  assert.equal(searchSince("2026-11-01T00:00:00Z", now), oldest);
  assert.equal(searchSince("2026-11-18T00:00:00Z", now), oldest);
  assert.equal(searchSince("こわれた値", now), oldest);
  assert.equal(clampPerQuery(5), 10);
  assert.equal(clampPerQuery(20), 20);
  assert.equal(clampPerQuery(300), 100);
});

test("定期の検索（運営者が決めた）: 前回の日（日本時間）から決めた日数たった日の、朝6時以降にする", () => {
  const at = (jst: string) => Date.parse(`${jst}+09:00`);
  // 前回が 11/15 なら、3日ごとでは 11/18 の6時から
  assert.equal(searchDue("2026-11-15T01:00:00Z", 3, at("2026-11-18T06:00:00")), true);
  assert.equal(searchDue("2026-11-15T01:00:00Z", 3, at("2026-11-18T05:59:00")), false, "6時より前はしない");
  assert.equal(searchDue("2026-11-15T01:00:00Z", 3, at("2026-11-17T23:00:00")), false, "2日ではまだ");
  // 日本時間の日付で数える（UTC では 11/14 15:30 = 日本時間 11/15 0:30）
  assert.equal(searchDue("2026-11-14T15:30:00Z", 3, at("2026-11-18T07:00:00")), true);
  assert.equal(searchDue("2026-11-14T14:59:00Z", 3, at("2026-11-17T07:00:00")), true, "日本時間 11/14 なら 11/17 にする");
  // 前回がない・壊れた値・未来の日時なら、6時を過ぎていればする（PR #83 の ai-review の指摘）
  assert.equal(searchDue("", 3, at("2026-11-18T07:00:00")), true);
  assert.equal(searchDue("こわれた値", 3, at("2026-11-18T07:00:00")), true);
  assert.equal(searchDue("2026-11-20T00:00:00Z", 3, at("2026-11-18T07:00:00")), true);
  // 同じ日の2回目はしない。日数が0以下でも1日1回まで
  assert.equal(searchDue("2026-11-17T22:00:00Z", 0, at("2026-11-18T08:00:00")), false);
});

test("話題の投稿の検索（運営者の依頼で広げた）: 日本語11種類・英語3種類。1回に読む数は 検索の数 × 件数", () => {
  assert.equal(VIRAL_QUERIES.length, 11);
  assert.equal(VIRAL_QUERIES_EN.length, 3);
  for (const word of ["ブラウザゲーム", "日替わり", "収益", "url:github.io", "心理テスト", "全問正解", "Claudeで作った", "画像が作れる", "#unity1week", "url:freem.ne.jp"]) assert.ok(VIRAL_QUERIES.some((q) => q.includes(word)), word);
  assert.ok(VIRAL_QUERIES_EN.some((q) => q.includes("#gamedev")));
  assert.ok(VIRAL_QUERIES_EN.some((q) => q.includes("I built")));
  // 日本語の検索は日本語の投稿だけ、英語の検索は英語の投稿だけを読む。画像付きだけに絞らない
  assert.ok(VIRAL_QUERIES.every((q) => q.includes("lang:ja") && !q.includes("has:media")));
  assert.ok(VIRAL_QUERIES_EN.every((q) => q.includes("lang:en")));
  // X の検索の言葉の長さの上限（512文字）に収まり、リポスト・返信は読まない
  for (const q of [...VIRAL_QUERIES, ...VIRAL_QUERIES_EN, ...WANT_QUERIES]) assert.ok(q.length <= 512 && q.includes("-is:retweet") && q.includes("-is:reply"), q);
  assert.equal(searchReads({ viralPerQuery: 20, wantsPerQuery: 10, viralGameOnly: false }), 14 * 20 + 3 * 10);
  assert.equal(searchReads({ viralPerQuery: 20, wantsPerQuery: 0, viralGameOnly: false }), 280);
  // ゲームの公開の投稿だけを読む: 日本語2種類・英語1種類で、「欲しい」の声は読まない（12/23 に運営者が決めた）
  assert.equal(searchReads({ viralPerQuery: 100, wantsPerQuery: 10, viralGameOnly: true }), 3 * 100);
  // 初めの値: 話題の投稿は検索1つあたり20件・2日遅らせて読む、「欲しい」の声は10件
  const s = getSettings();
  assert.equal(s.viralPerQuery, 20);
  assert.equal(s.viralLagDays, 2);
  assert.equal(s.wantsPerQuery, 10);
});

test("話題の投稿の検索（運営者の依頼で広げた）: 遅らせて読む範囲は、前回読み終えた所から今の lagDays 日前まで。日数を変えても、すき間も重なりもできない（PR #101 の ai-review の指摘）", () => {
  const now = Date.parse("2026-11-19T12:00:00Z");
  // 前回は 11/17 11:59:30 まで読んだ。2日遅らせると、そこから 11/17 11:59:30 の1日後（今の2日前）まで
  const cursor = "2026-11-16T11:59:30Z";
  assert.deepEqual(lagWindow(cursor, 2, now), { start: "2026-11-16T11:59:30Z", end: "2026-11-17T11:59:30Z" });
  // 次の日は、前の範囲の終わりそのものから（30秒のすき間もない）
  const w1 = lagWindow(cursor, 2, now)!;
  assert.equal(lagWindow(w1.end, 2, now + 86_400_000)!.start, w1.end);
  // 日数を減らしても（2日 → 0日）、前回の終わりから読む（読み飛ばさない）
  assert.deepEqual(lagWindow(w1.end, 0, now + 86_400_000), { start: w1.end, end: "2026-11-20T11:59:30Z" });
  // 日数を増やしたら（2日 → 5日）、終わりが前回の終わりに追いつくまで読まない（読み直さない）
  assert.equal(lagWindow(w1.end, 5, now + 86_400_000), null);
  assert.equal(lagWindow(w1.end, 5, now + 4 * 86_400_000)!.start, w1.end);
  // 初めて・壊れた値・未来の値は、読める一番古いところ（直近7日）から
  for (const c of [undefined, "", "こわれた値", "2026-11-20T00:00:00Z"]) assert.equal(lagWindow(c, 2, now)!.start, "2026-11-12T13:00:00Z", String(c));
  // 長く検索していなくても、7日より前にはさかのぼらない
  assert.equal(lagWindow("2026-11-01T00:00:00Z", 2, now)!.start, "2026-11-12T13:00:00Z");
});

test("話題の投稿の検索（運営者の依頼で広げた）: いいね20以上から、反応の大きい順に、取り込み済みを除いて選ぶ", () => {
  assert.equal(VIRAL_MIN_LIKES, 20);
  assert.deepEqual(VIRAL_PICKS, { ja: 7, en: 3 }); // 12/16 に費用を削るため半分にした
  const found = [
    { id: "a", likes: 19, score: 999 },
    { id: "b", likes: 20, score: 30 },
    { id: "c", likes: 500, score: 900 },
    { id: "d", likes: 80, score: 200 },
    { id: "e", likes: 300, score: 600 },
  ];
  assert.deepEqual(pickViral(found, new Set(["e"]), 2).map((x) => x.id), ["c", "d"]);
  assert.deepEqual(pickViral(found, new Set(), 10).map((x) => x.id), ["c", "e", "d", "b"]);
});

// 定期の検索を呼ぶ時刻: 今が朝7時（日本時間）より前なら、今日の7時にする（6時より前は検索しないため）
const NOW = () => Math.max(Date.now(), Date.parse(`${new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date())}T07:00:00+09:00`));

test("定期の検索: 検索の日なら検索1つにつき1回だけ、前回のあとの投稿を読む。同じ日の2回目は読まない", async () => {
  const calls: URL[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url);
    return new Response(JSON.stringify({ data: [], meta: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  // X のキーがないときは、何もしない
  await maybeScheduledSearch(NOW());
  assert.equal(calls.length, 0);
  Object.assign(process.env, { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" });
  try {
    const last = new Date(Date.now() - 2 * 86_400_000).toISOString();
    // 話題の投稿で前回読み終えた所（前回の検索の2日前）
    const cursor = new Date(Date.parse(last) - 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    // 検索しない設定のときは、何もしない
    saveSettings({ viralSearch: false, viralEveryDays: 1, lastViralSearch: last, viralCursor: cursor });
    await maybeScheduledSearch(NOW());
    assert.equal(calls.length, 0);
    saveSettings({ viralSearch: true });
    await maybeScheduledSearch(NOW());
    // 話題の投稿 日本語11種類＋英語3種類 × 20件 と、「欲しい」の声 3種類 × 10件
    const viral = [...VIRAL_QUERIES, ...VIRAL_QUERIES_EN];
    assert.equal(calls.length, viral.length + WANT_QUERIES.length);
    assert.deepEqual(calls.map((u) => u.searchParams.get("max_results")), [...viral.map(() => "20"), ...WANT_QUERIES.map(() => "10")]);
    assert.deepEqual(calls.map((u) => u.searchParams.get("query")), [...viral, ...WANT_QUERIES]);
    // 話題の投稿は、前回読み終えた所から、今の2日前まで読む。「欲しい」の声は前回の検索のあとから
    const viralCalls = calls.slice(0, viral.length);
    assert.ok(viralCalls.every((u) => u.searchParams.get("start_time") === cursor));
    assert.ok(viralCalls.every((u) => Date.parse(u.searchParams.get("end_time")!) <= Date.now() - 2 * 86_400_000));
    // 次に読み始める所は、今回の範囲の終わり
    assert.equal(getSettings().viralCursor, viralCalls[0].searchParams.get("end_time"));
    assert.ok(calls.slice(viral.length).every((u) => u.searchParams.get("start_time") === last.replace(/\.\d{3}Z$/, "Z") && !u.searchParams.get("end_time")));
    assert.equal(searchDue(getSettings().lastViralSearch, 1, NOW()), false);
    // 同じ日の2回目は検索しない
    await maybeScheduledSearch(NOW());
    assert.equal(calls.length, VIRAL_QUERIES.length + VIRAL_QUERIES_EN.length + WANT_QUERIES.length);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"]) delete process.env[k];
  }
});

test("定期の検索: X の検索が失敗しても止めず、次の検索の日まではもう検索しない", async () => {
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    n++;
    return new Response(JSON.stringify({ title: "Too Many Requests" }), { status: 429, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  Object.assign(process.env, { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" });
  try {
    saveSettings({ viralSearch: true, viralEveryDays: 3, lastViralSearch: new Date(Date.now() - 3 * 86_400_000).toISOString(), viralCursor: "" });
    await maybeScheduledSearch(NOW());
    assert.equal(n, 1);
    assert.equal(searchDue(getSettings().lastViralSearch, 1, NOW()), false);
    await maybeScheduledSearch(NOW());
    assert.equal(n, 1);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"]) delete process.env[k];
  }
});

const X_ENV = { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });

test("話題の投稿の検索（PR #83 の ai-review の指摘）: 途中で失敗しても読めた分は取り込み、「欲しい」の声は読まず、次は始めた時刻のあとから読む", async () => {
  const searches: number[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/2/tweets/search/recent") {
      searches.push(Date.now());
      await new Promise((ok) => setTimeout(ok, 30));
      // 1種類目は伸びた投稿を1件返し、2種類目で失敗する
      if (searches.length === 1) return json({ data: [{ id: "900000000000000001", text: "ゲーム作りました", public_metrics: { like_count: 120, retweet_count: 5, reply_count: 1, quote_count: 0, bookmark_count: 3 } }], meta: {} });
      return json({ title: "Too Many Requests" }, 429);
    }
    // 取り込んだ投稿の本文の読み取り（fxtwitter）は失敗させる（まとめは「読めませんでした」になる）
    return json({ message: "NOT_FOUND" }, 404);
  }) as typeof fetch;
  Object.assign(process.env, X_ENV);
  try {
    saveSettings({ viralSearch: true, viralEveryDays: 1, lastViralSearch: new Date(Date.now() - 2 * 86_400_000).toISOString(), viralCursor: "" });
    await maybeScheduledSearch(NOW());
    // 2種類目で止め、「欲しい」の声は読まない
    assert.equal(searches.length, 2);
    // 1種類目で読めた投稿は取り込まれている（まとめは本文を読めずに失敗で終わり、待ちのまま残らない）
    const row = db().prepare("SELECT source, status FROM viral_posts WHERE tweet_id = ?").get("900000000000000001") as { source: string; status: string } | undefined;
    assert.deepEqual(row, { source: "search", status: "error" });
    // 次の検索の読み始めは、検索を始めた時刻（最初の検索より前）
    assert.ok(Date.parse(getSettings().lastViralSearch) <= searches[0]);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(X_ENV)) delete process.env[k];
  }
});

test("話題の投稿のまとめを待つ時間（PR #83 の ai-review の指摘）: AIの呼び出しが止まっても、決めた時間で待つのをやめる", async () => {
  const realFetch = globalThis.fetch;
  // 本文の読み取りが返ってこない
  globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  try {
    db().prepare("INSERT INTO viral_posts (tweet_id, url, source) VALUES (?, ?, 'search')").run("900000000000000002", "https://x.com/i/web/status/900000000000000002");
    const t = Date.now();
    await drainQueue(300);
    assert.ok(Date.now() - t < 2000, `待った時間 ${Date.now() - t}ms`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("話題の投稿のまとめを待つ時間（CI で見つかった）: ほかのまとめが動いている間に待っても、決めた時間を過ぎない", async () => {
  const g = globalThis as { __aiLabViralQueue?: unknown };
  const before = g.__aiLabViralQueue;
  // ほかのまとめが動いている（終わらない）
  g.__aiLabViralQueue = true;
  try {
    const t = Date.now();
    await drainQueue(300);
    assert.ok(Date.now() - t < 1000, `待った時間 ${Date.now() - t}ms`);
  } finally {
    g.__aiLabViralQueue = before;
  }
});

test("話題の投稿の検索（PR #83 の ai-review の指摘）: 検索の一式は同時に1つだけ動き、動いている間に呼ばれたら同じ結果を待つ", async () => {
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    n++;
    await new Promise((ok) => setTimeout(ok, 20));
    return json({ data: [], meta: {} });
  }) as typeof fetch;
  Object.assign(process.env, X_ENV);
  try {
    // 話題の投稿で読み終えた所は空にする（前のテストで覚えた所が残っていると、読む範囲がなくなる）
    saveSettings({ lastViralSearch: new Date(Date.now() - 2 * 86_400_000).toISOString(), viralCursor: "" });
    // 1つ目が「欲しい」の声を検索している途中で、2つ目を呼ぶ
    const first = searchAll();
    const all = VIRAL_QUERIES.length + VIRAL_QUERIES_EN.length + WANT_QUERIES.length;
    // 待ちすぎない（作りが変わって話題の投稿を読まなくなったとき、テストが終わらなくならないように）
    for (let i = 0; i < 2000 && n <= VIRAL_QUERIES.length + VIRAL_QUERIES_EN.length; i++) await new Promise((ok) => setTimeout(ok, 5));
    const second = searchAll();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    assert.equal(n, all);
    // 終わったあとは、また検索できる（話題の投稿は遅らせて読むので、すぐあとの2回目は読む範囲がなく、「欲しい」の声だけを読む）
    await searchAll();
    assert.equal(n, all + WANT_QUERIES.length);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(X_ENV)) delete process.env[k];
  }
});

test("検索の件数の設定（PR #83 の ai-review の指摘）: 「欲しい」の声は 0 か 10〜100 だけ受け付ける", async () => {
  const { POST } = await import("../src/app/api/settings/route");
  const send = (v: number) => POST(new Request("http://localhost/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wantsPerQuery: v }) }));
  assert.equal((await send(5)).status, 400);
  assert.equal((await send(101)).status, 400);
  assert.equal((await send(0)).status, 200);
  assert.equal(getSettings().wantsPerQuery, 0);
  assert.equal((await send(10)).status, 200);
  assert.equal(getSettings().wantsPerQuery, 10);
});

// アイデア出しが休んでいて、まだ渡していない材料が残っているときは、定期の検索を見送る（12/7 に運営者が決めた）
test("定期の検索の見送り: アイデア出しが休み、まだ渡していない画面を撮れた投稿が24件以上あるときだけ見送る", async () => {
  const { VIRAL_PAUSE_STOCK, unusedIdeaViral, viralSearchPause } = await import("../src/lib/viralPosts");
  db().prepare("DELETE FROM viral_posts").run();
  const add = (n: number, used = false, shot = 1) => {
    for (let i = 0; i < n; i++) db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, page_shot, idea_used_at) VALUES (?, 'u', 'search', 'ok', ?, ?)")
      .run(`p${Date.now()}${Math.random()}`.replace(".", ""), shot, used ? new Date().toISOString().slice(0, 19).replace("T", " ") : null);
  };
  const blocked = () => "集客中の上限に達しています";
  assert.equal(VIRAL_PAUSE_STOCK, 24);
  add(VIRAL_PAUSE_STOCK - 1);
  add(5, true); // 渡したことのある投稿は数えない
  add(5, false, 0); // 画面を撮れていない投稿は数えない
  assert.equal(unusedIdeaViral(), VIRAL_PAUSE_STOCK - 1);
  // 材料が足りなければ、休んでいても検索する
  assert.equal(viralSearchPause(blocked), null);
  add(1);
  assert.match(viralSearchPause(blocked) ?? "", /アイデア出しが休んでいて（集客中の上限に達しています）、まだ渡していない話題の投稿が24件ある/);
  // アイデア出しが休んでいなければ、検索する
  assert.equal(viralSearchPause(() => null), null);
  db().prepare("DELETE FROM viral_posts").run();
});

// 声を使う回（役に立つ・需要を確かめる）を作れない日に、まだ渡していない声が残っていれば、「欲しい」の声を検索しない（提案箱 #194）
test("「欲しい」の声の検索の見送り: 役に立つ・需要を確かめるがどちらも作れず、まだ渡していない声が12件以上あるときだけ見送る", async () => {
  const { WANTS_PAUSE_STOCK, unusedIdeaWants, wantsSearchPause } = await import("../src/lib/viralPosts");
  db().prepare("DELETE FROM user_wants").run();
  const add = (n: number, used = false, status = "ok") => {
    for (let i = 0; i < n; i++) db().prepare("INSERT INTO user_wants (tweet_id, url, text, status, idea_used_at) VALUES (?, 'u', 't', ?, ?)")
      .run(`w${Date.now()}${Math.random()}`.replace(".", ""), status, used ? new Date().toISOString().slice(0, 19).replace("T", " ") : null);
  };
  const full = () => "集客中の上限に達しています";
  const none = () => null;
  assert.equal(WANTS_PAUSE_STOCK, 12);
  add(WANTS_PAUSE_STOCK - 1);
  add(5, true); // 渡したことのある声は数えない
  add(5, false, "rejected"); // 需要ではない声は数えない
  assert.equal(unusedIdeaWants(), WANTS_PAUSE_STOCK - 1);
  // 未使用の声が足りなければ、作れない日でも検索する
  assert.equal(wantsSearchPause(full, none), null);
  add(1);
  assert.match(wantsSearchPause(full, none) ?? "", /今日は作らず（集客中の上限に達しています）、まだ渡していない「欲しい」の声が12件ある/);
  // どちらかが作れるなら検索する
  assert.equal(wantsSearchPause((a) => (a === "useful" ? full() : null), none), null);
  assert.equal(wantsSearchPause((a) => (a === "demand" ? full() : null), none), null);
  // 今日の計画が新しい案件を休む日（「広がる」だけを作る）は、作れても見送る
  assert.match(wantsSearchPause(none, () => "今ある案件の集客を優先") ?? "", /今ある案件の集客を優先/);
  db().prepare("DELETE FROM user_wants").run();
});

test("「欲しい」の声の検索の見送り（提案箱 #194）: 役に立つ・需要を確かめるが上限で止まり、未使用の声が12件以上なら searchWants を呼ばない。作れるなら呼ぶ", async () => {
  db().prepare("DELETE FROM user_wants").run();
  for (let i = 0; i < 12; i++) db().prepare("INSERT INTO user_wants (tweet_id, url, text) VALUES (?, 'u', 't')").run(`s${i}`);
  const before = getSettings().maxLive;
  let n = 0;
  const realFetch = globalThis.fetch;
  // 数えるのは「欲しい」の声の検索だけ（話題の投稿の検索は数えない）
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = decodeURIComponent(String(url instanceof Request ? url.url : url)).replace(/\+/g, " ");
    if (WANT_QUERIES.some((q) => u.includes(q))) n++;
    return json({ data: [], meta: {} });
  }) as typeof fetch;
  Object.assign(process.env, X_ENV);
  const reset = () => saveSettings({ lastViralSearch: new Date(Date.now() - 2 * 86_400_000).toISOString(), viralCursor: new Date().toISOString() });
  try {
    // 「広がる」以外の上限を0にして、役に立つ・需要を確かめるを作れなくする
    saveSettings({ maxLive: 0 });
    reset();
    const r = await searchAll();
    assert.equal(n, 0, "「欲しい」の声を検索しない");
    assert.equal(r.wants, 0);
    assert.ok(db().prepare("SELECT 1 FROM events WHERE kind = 'wants-skip'").get(), "見送った記録を残す");
    // 同じ日の2回目は記録を足さない
    reset();
    await searchAll();
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'wants-skip'").get() as { n: number }).n, 1);
    // 作れるなら検索する
    saveSettings({ maxLive: 99 });
    reset();
    await searchAll();
    assert.equal(n, WANT_QUERIES.length);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(X_ENV)) delete process.env[k];
    saveSettings({ maxLive: before });
    db().prepare("DELETE FROM user_wants").run();
  }
});

test("定期の検索（12/23 に運営者が決めた）: ゲームの公開の投稿だけを読む設定では、ゲームの言葉の3種類だけを読み、「欲しい」の声は読まない", async () => {
  assert.ok(VIRAL_GAME_QUERIES.every((q) => q.includes("lang:ja") && q.includes("-is:retweet") && q.length <= 512));
  assert.ok(VIRAL_GAME_QUERIES.some((q) => q.includes("ブラウザゲーム") && q.includes("#unity1week")));
  assert.ok(VIRAL_GAME_QUERIES_EN.every((q) => q.includes("#gamedev") && q.includes("lang:en")));
  const calls: URL[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url));
    return new Response(JSON.stringify({ data: [], meta: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  Object.assign(process.env, { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" });
  try {
    // 検索の一式（searchAll）は前のテストの続きを待つことがあるので、話題の投稿の検索（searchViral）を直接呼んで、読む言葉を見る
    saveSettings({ viralGameOnly: true });
    await searchViral(new Date(Date.now() - 3 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    assert.deepEqual(calls.map((u) => u.searchParams.get("query")), [...VIRAL_GAME_QUERIES, ...VIRAL_GAME_QUERIES_EN]);
    // 「欲しい」の声は読まない（searchAll は、この印を見て声の検索を飛ばす）
    assert.equal(viralQueriesFor({ viralGameOnly: true }).wants, false);
    assert.equal(viralQueriesFor({ viralGameOnly: false }).wants, true);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"]) delete process.env[k];
    saveSettings({ viralGameOnly: false });
  }
});

test("今すぐ検索（PR #522 の ai-review の指摘）: 画面が見積もりに使った条件が今の設定と違えば、検索しない", async () => {
  const { POST } = await import("../src/app/api/viral/route");
  saveSettings({ viralGameOnly: true, viralPerQuery: 20, wantsPerQuery: 10 });
  try {
    const res = await POST(new Request("http://localhost/api/viral", { method: "POST", body: JSON.stringify({ action: "search", expect: { viralGameOnly: false, viralPerQuery: 20, wantsPerQuery: 10 } }) }));
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /画面を読み直して/);
    // 条件を送らない（古い画面）・一部だけの送り方も断る
    const none = await POST(new Request("http://localhost/api/viral", { method: "POST", body: JSON.stringify({ action: "search" }) }));
    assert.equal(none.status, 409);
    const part = await POST(new Request("http://localhost/api/viral", { method: "POST", body: JSON.stringify({ action: "search", expect: { viralGameOnly: true } }) }));
    assert.equal(part.status, 409);
  } finally {
    saveSettings({ viralGameOnly: false });
  }
});
