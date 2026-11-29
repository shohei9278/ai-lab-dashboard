import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { withToolAi } from "../src/lib/publish";
import { normalizeLp } from "../lp-site/src/lp/content";
import { TOOL_API_ARRAY_MAX, TOOL_API_LIVE, apiQueryOf, apiUrlProblem, pickReturns, relayToolApi, toolApiAnswerOf, toolApiCallOf, toolApiNamesOf, toolApiSpecOf, usesToolApi, type ToolApiAnswer, type ToolApiCall, type ToolApiSpec } from "../lp-site/src/lp/toolApi";
import { answerToolApi, apiCacheKey, containsKey, isJsonType, keyForms, type ApprovedApi, type ToolApiDeps } from "../lp-site/src/lib/toolApiServer";
import { ApiFetchError, fetchApi, isPublicAddress } from "../lp-site/src/lib/toolApiFetch";

// 外部の API の中継（docs/design-tool-limits.md の ②。第2段）

const spec = toolApiSpecOf({
  name: "weather", purpose: "明日の天気", provider: "Open-Meteo", docs_url: "https://open-meteo.com/en/docs", url: "https://api.open-meteo.com/v1/forecast",
  params: [{ name: "latitude", type: "number", min: -90, max: 90, required: true }, { name: "city", type: "string", max_len: 10, required: false }, { name: "unit", type: "choice", choices: ["c", "f"], required: false }],
  fixed: { timezone: "Asia/Tokyo" }, key: null, sends: "緯度", returns: [{ path: "daily.time[]", type: "string" }, { path: "daily.max", type: "number" }, { path: "items[].tags[]", type: "string" }],
  daily_max: 100, price_jpy: 0, cache_sec: 600,
}) as ToolApiSpec;
const keyed = toolApiSpecOf({ ...spec, name: "translate", key: { in: "header", name: "Authorization" }, pricing_url: "https://example.org/pricing", price_jpy: 0.5, price_basis: "固定" }) as ToolApiSpec;
const keyedQuery = toolApiSpecOf({ ...spec, name: "translate", key: { in: "query", name: "auth_key" }, pricing_url: "https://example.org/pricing" }) as ToolApiSpec;

test("頼みの形: 名前と引数（文字列・数）だけ。決まりに合わせて送るクエリにする", () => {
  assert.deepEqual(toolApiCallOf({ name: "weather", params: { latitude: 35 } }), { name: "weather", params: { latitude: 35 } });
  assert.deepEqual(toolApiCallOf({ name: "weather" }), { name: "weather", params: {} });
  for (const bad of [null, { name: "Weather" }, { name: "weather", params: [] }, { name: "weather", params: { a: {} } }, { name: "weather", params: { a: NaN } }, { name: "weather", params: { "1a": 1 } }, { name: "weather", params: { a: "x".repeat(201) } }]) assert.equal(toolApiCallOf(bad), null, JSON.stringify(bad));
  assert.deepEqual(apiQueryOf(spec, { latitude: 35.6, unit: "c" }), [["latitude", "35.6"], ["timezone", "Asia/Tokyo"], ["unit", "c"]]);
  const bads: Record<string, string | number>[] = [{}, { latitude: 91 }, { latitude: "35" }, { latitude: 1, city: "x".repeat(11) }, { latitude: 1, unit: "k" }, { latitude: 1, other: 1 }];
  for (const bad of bads) assert.equal(apiQueryOf(spec, bad), null, JSON.stringify(bad));
});

test("返す項目: 決まりの returns に書いた場所だけ。型が違う・見つからない値は null。配列は上限まで", () => {
  const json = { daily: { time: ["2026-11-30", 3, "2026-12-01"], max: 12.5, secret: "x" }, items: [{ tags: ["a", "b"] }, { tags: "c" }], other: 1 };
  assert.deepEqual(pickReturns(spec, json), { "daily.time[]": ["2026-11-30", null, "2026-12-01"], "daily.max": 12.5, "items[].tags[]": [["a", "b"], null] });
  assert.deepEqual(pickReturns(spec, { daily: { max: "12" } }), { "daily.time[]": null, "daily.max": null, "items[].tags[]": null });
  assert.equal((pickReturns(spec, { daily: { time: Array.from({ length: 500 }, () => "t") } })["daily.time[]"] as unknown[]).length, TOOL_API_ARRAY_MAX);
  // 継承したもの（__proto__ など）は取らない
  assert.deepEqual(pickReturns(toolApiSpecOf({ ...spec, returns: [{ path: "constructor", type: "string" }] }) as ToolApiSpec, {}), { constructor: null });
});

test("サーバーの答えを枠に渡す形にそろえる。公開の中身の API の名前を確かめる", () => {
  assert.deepEqual(toolApiAnswerOf({ ok: true, data: { a: 1 } }), { ok: true, data: { a: 1 } });
  assert.deepEqual(toolApiAnswerOf({ ok: false, reason: "limit" }), { ok: false, reason: "limit" });
  for (const bad of [null, { ok: false, reason: "x" }, { ok: true }, { ok: true, data: [] }]) assert.equal(toolApiAnswerOf(bad).ok, false);
  assert.deepEqual(toolApiNamesOf(["weather", "translate"]), ["weather", "translate"]);
  for (const bad of [[], ["Weather"], ["a"], ["weather", "weather"], "weather"]) assert.equal(toolApiNamesOf(bad), null, JSON.stringify(bad));
  assert.equal(usesToolApi("window.labApi.call('weather')"), true);
  assert.equal(usesToolApi("labApiX"), false);
  // 公開の中身: 正しい名前の一覧だけを残す。ダッシュボードは、AI が書いた api を外す（入れるのは第3段）
  const lp = (api: unknown) => normalizeLp({ headline: "h", tool: { html: "<p>x</p>", shareText: "s", api } });
  assert.deepEqual(lp(["weather"])?.tool?.api, ["weather"]);
  assert.equal(lp(["Bad"])?.tool?.api, undefined);
  const out = withToolAi({ id: 1, needs: null, needs_done: 0 }, { tool: { html: "<p>x</p>", api: ["weather"] } }) as { tool: Record<string, unknown> };
  assert.equal("api" in out.tool, false);
  // 11/29 の第3段で使えるようにした
  assert.equal(TOOL_API_LIVE, true);
});

test("枠からの頼みの中継: 専用の通り道でだけ答え、形がおかしい頼み・同じ枠からの重なりは断る", async () => {
  const replies: unknown[] = [];
  const port = { postMessage: (m: unknown) => replies.push(m), close: () => {} };
  const src = {};
  const busy = new WeakSet<object>();
  let release: (a: ToolApiAnswer) => void = () => {};
  const ask = (call: ToolApiCall) => new Promise<ToolApiAnswer>((ok) => { release = ok; assert.equal(call.name, "weather"); });
  assert.equal(relayToolApi({ data: { __lab: "shared" }, ports: [port], source: src }, ask, busy), false);
  assert.equal(relayToolApi({ data: { __lab: "api", call: { name: "weather" } }, ports: [], source: src }, ask, busy), true);
  assert.equal(replies.length, 0);
  relayToolApi({ data: { __lab: "api", call: { name: "weather" } }, ports: [port], source: src }, undefined, busy);
  relayToolApi({ data: { __lab: "api", call: { name: "BAD" } }, ports: [port], source: src }, ask, busy);
  relayToolApi({ data: { __lab: "api", call: { name: "weather" } }, ports: [port], source: src }, ask, busy);
  relayToolApi({ data: { __lab: "api", call: { name: "weather" } }, ports: [port], source: src }, ask, busy);
  release({ ok: true, data: { a: 1 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(replies, [{ ok: false, reason: "unavailable" }, { ok: false, reason: "invalid" }, { ok: false, reason: "failed" }, { ok: true, data: { a: 1 } }]);
});

test("つなぐ先は公開の住所だけ。内向きの住所・名前は、送る前に止める", async () => {
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::1"]) assert.equal(isPublicAddress(a), true, a);
  // IPv6 は 2000::/3 だけを通し、その中の文書用（3fff::/20・2001:db8::/32）などを止める（PR #252 の ai-review の指摘）
  for (const a of ["3fff::1", "2001:2::1", "2001::1", "2002::1", "4000::1", "100::1", "::ffff:8.8.8.8"]) assert.equal(isPublicAddress(a), false, a);
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2001:db8::1", "not-an-ip"]) assert.equal(isPublicAddress(a), false, a);
  const opts = { timeoutMs: 1000, maxBytes: 1000 };
  await assert.rejects(fetchApi("https://api.example.org/x", {}, { ...opts, lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }] }), (e) => e instanceof ApiFetchError && !e.sent && e.kind === "private-address");
  await assert.rejects(fetchApi("https://api.example.org/x", {}, { ...opts, lookup: async () => { throw new Error("nx"); } }), (e) => e instanceof ApiFetchError && !e.sent && e.kind === "dns");
  await assert.rejects(fetchApi("http://api.example.org/x", {}, opts), (e) => e instanceof ApiFetchError && !e.sent);
  // 名前を引くのが期限に間に合わなければ、送っていないとして止める（PR #252 の ai-review の指摘）
  const t0 = Date.now();
  await assert.rejects(fetchApi("https://api.example.org/x", {}, { timeoutMs: 100, maxBytes: 1000, lookup: () => new Promise(() => {}) }), (e) => e instanceof ApiFetchError && !e.sent && e.kind === "timeout");
  assert.ok(Date.now() - t0 < 1000);
  // 呼ぶ準備がその場で失敗したら（ヘッダーに使えない文字）、送っていないとして止め、あとでタイマーが落ちない（PR #252 の ai-review の指摘）
  await assert.rejects(fetchApi("https://api.example.org/x", { Authorization: "a\nb" }, { timeoutMs: 50, maxBytes: 1000, lookup: async () => [{ address: "8.8.8.8", family: 4 }] }), (e) => e instanceof ApiFetchError && !e.sent && e.kind === "request-build");
  await new Promise((r) => setTimeout(r, 120));
  // home.arpa などの内向きの名前は、決まりの時点で受け付けない（PR #251 の ai-review で第2段に回した指摘）
  for (const h of ["https://printer.home.arpa/x", "https://x.onion/a", "https://a.alt/b"]) assert.notEqual(apiUrlProblem(h), null, h);
});

function deps(over: Partial<ToolApiDeps> & { approvedApi?: ApprovedApi | null } = {}) {
  const log: string[] = [];
  const calls = { reserve: 0, reserved: [] as ApprovedApi[], settle: [] as boolean[], fetch: [] as { url: string; headers: Record<string, string> }[], put: [] as { key: string; seconds: number }[] };
  const a: ApprovedApi | null = over.approvedApi === undefined ? { projectId: 7, spec, rev: 1, keyVar: null } : over.approvedApi;
  const d: ToolApiDeps = {
    live: true,
    ip: { hash: "h", day: "2026-11-29" },
    approved: async (_s, _v, name) => (a && a.spec.name === name ? a : null),
    key: () => "SECRET-KEY-123",
    keyMark: (v) => `mark:${v.length}:${v.slice(-1)}`,
    cacheGet: async () => "miss",
    cachePut: async (key, _d, seconds) => { calls.put.push({ key, seconds }); },
    reserve: async (r) => { calls.reserve++; calls.reserved.push(r.approved); return 1; },
    settle: async (_id, sent) => { calls.settle.push(sent); },
    fetch: async (url, headers) => { calls.fetch.push({ url, headers }); return { status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ daily: { time: ["t1"], max: 3, secret: "s" } }) }; },
    log: (m) => log.push(m),
    ...over,
  };
  return { d, calls, log };
}
const body = (call: unknown, extra: Record<string, unknown> = {}) => ({ slug: "p7", version: 3, visitorId: "v-1", call, ...extra });

test("中継: 決まりに合う頼みだけを、枠を取ってから呼び、返す項目だけを返して、ためる", async () => {
  const { d, calls } = deps();
  const ans = await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), d);
  assert.deepEqual(ans, { ok: true, data: { "daily.time[]": ["t1"], "daily.max": 3, "items[].tags[]": null } });
  assert.equal(calls.reserve, 1);
  // 予約には、確かめた承認（案件・版・決まり・鍵の変数）を渡す（関数が今の承認と照らし合わせる。PR #252 の ai-review の指摘）
  assert.deepEqual(calls.reserved[0], { projectId: 7, spec, rev: 1, keyVar: null });
  assert.deepEqual(calls.settle, [true]);
  assert.equal(calls.fetch[0].url, "https://api.open-meteo.com/v1/forecast?latitude=35&timezone=Asia%2FTokyo");
  assert.deepEqual(calls.fetch[0].headers, {});
  assert.equal(calls.put[0].seconds, 600);
  // 使えるようにしていない・形がおかしい・承認していない・引数が合わない
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), { ...d, live: false }), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolApi(body({ name: "weather" }, { slug: "P7" }), d), { ok: false, reason: "invalid" });
  assert.deepEqual(await answerToolApi(body({ name: "weather" }, { visitorId: "" }), d), { ok: false, reason: "invalid" });
  assert.deepEqual(await answerToolApi(body({ name: "other_api" }), d), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 99 } }), d), { ok: false, reason: "invalid" });
  assert.equal(calls.reserve, 1);
});

test("中継: ためた結果があれば、枠を取らずに返す。ためた結果の名前は、承認の版と決まりの中身で変わる", async () => {
  let seen: { name: string; approved: ApprovedApi; key: string } | null = null;
  const { d, calls } = deps({ cacheGet: async (r) => { seen = r; return { hit: { x: 1 } }; } });
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), d), { ok: true, data: { x: 1 } });
  assert.equal(calls.reserve, 0);
  // ためた結果を読むときも、確かめた承認を渡す（公開・承認・止めるスイッチの確かめと取り出しを、Supabase の1回の操作で行う。PR #252 の ai-review の指摘）
  assert.equal(seen!.name, "weather");
  assert.deepEqual(seen!.approved, { projectId: 7, spec, rev: 1, keyVar: null });
  // 止めている・承認が変わったと言われたら、ためた結果を返さず、枠も取らない
  const stopped = deps({ cacheGet: async () => "unavailable" });
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), stopped.d), { ok: false, reason: "unavailable" });
  assert.equal(stopped.calls.reserve, 0);
  // 読めなかったときは、ためた結果を使わずに進む（予約の関数がもう一度確かめる）
  const broken = deps({ cacheGet: async () => { throw new Error("x"); } });
  assert.equal((await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), broken.d)).ok, true);
  assert.equal(broken.calls.reserve, 1);
  const q = apiQueryOf(spec, { latitude: 35 })!;
  const base: ApprovedApi = { projectId: 7, spec, rev: 1, keyVar: null };
  assert.notEqual(apiCacheKey(base, q), apiCacheKey({ ...base, rev: 2 }, q));
  // 同じ版の番号でも、決まりの中身が違えば別の名前（PR #251 の ai-review で第2段に回した指摘）
  assert.notEqual(apiCacheKey(base, q), apiCacheKey({ ...base, spec: { ...spec, returns: [{ path: "daily.max", type: "number" }] } }, q));
  assert.notEqual(apiCacheKey(base, q), apiCacheKey(base, apiQueryOf(spec, { latitude: 36 })!));
  // 鍵を差し替えたら（鍵の印が変われば）、前の結果を使わない（PR #252 の ai-review の指摘）
  assert.notEqual(apiCacheKey(base, q, "mark-a"), apiCacheKey(base, q, "mark-b"));
  const keyedCache = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" } });
  await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), keyedCache.d);
  const k1 = keyedCache.calls.put[0].key;
  const swapped = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" }, key: () => "OTHER-KEY-999" });
  await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), swapped.d);
  assert.notEqual(swapped.calls.put[0].key, k1);
  // ためない決まりなら、ためた結果を見ない
  const nocache = deps({ approvedApi: { ...base, spec: { ...spec, cache_sec: 0 } }, cacheGet: async () => ({ hit: { x: 1 } }) });
  await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), nocache.d);
  assert.equal(nocache.calls.reserve, 1);
  assert.equal(nocache.calls.put.length, 0);
});

test("中継: 枠を取れなければ呼ばない。送る前に止まったら枠を戻し、送ったあとの失敗は戻さない（PR #250 の ai-review で第2段に回した指摘）", async () => {
  const limited = deps({ reserve: async () => "limit" });
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), limited.d), { ok: false, reason: "limit" });
  assert.equal(limited.calls.fetch.length, 0);
  const notSent = deps({ fetch: async () => { throw new ApiFetchError(false, "private-address"); } });
  assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), notSent.d), { ok: false, reason: "failed" });
  assert.deepEqual(notSent.calls.settle, [false]);
  assert.match(notSent.log.join(), /private-address/);
  for (const f of [async () => { throw new ApiFetchError(true, "timeout"); }, async () => { throw new Error("x"); }]) {
    const sent = deps({ fetch: f });
    assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), sent.d), { ok: false, reason: "failed" });
    assert.deepEqual(sent.calls.settle, [true]);
  }
  for (const res of [{ status: 500, contentType: "application/json", body: "{}" }, { status: 302, contentType: "application/json", body: "{}" }, { status: 200, contentType: "text/html", body: "{}" }, { status: 200, contentType: "application/json-seq", body: "{}" }, { status: 200, contentType: "application/json", body: "{bad" }]) {
    const r = deps({ fetch: async () => res });
    assert.deepEqual(await answerToolApi(body({ name: "weather", params: { latitude: 35 } }), r.d), { ok: false, reason: "failed" }, JSON.stringify(res));
    assert.deepEqual(r.calls.settle, [true]);
    assert.equal(r.calls.put.length, 0);
  }
});

test("中継: 鍵はサーバーが決めた付け方で付け、答えに鍵の値が入っていたら返さず・ためない（PR #250 の ai-review で第2段に回した指摘）", async () => {
  const h = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" } });
  assert.equal((await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), h.d)).ok, true);
  assert.deepEqual(h.calls.fetch[0].headers, { Authorization: "SECRET-KEY-123" });
  assert.doesNotMatch(h.calls.fetch[0].url, /SECRET/);
  const q = deps({ approvedApi: { projectId: 7, spec: keyedQuery, rev: 1, keyVar: "LAB_API_KEY_7_1" } });
  await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), q.d);
  assert.match(q.calls.fetch[0].url, /auth_key=SECRET-KEY-123/);
  // 鍵の変数がなければ、枠を取らずに使えない
  const none = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" }, key: () => null });
  assert.deepEqual(await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), none.d), { ok: false, reason: "unavailable" });
  assert.equal(none.calls.reserve, 0);
  // 提供元が、許した項目の値に鍵をそのまま入れて返したら捨てる
  for (const v of ["SECRET-KEY-123", "x SECRET-KEY-123 y"]) {
    const echo = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" }, fetch: async () => ({ status: 200, contentType: "application/json", body: JSON.stringify({ daily: { time: [v], max: 1 } }) }) });
    assert.deepEqual(await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), echo.d), { ok: false, reason: "failed" });
    assert.equal(echo.calls.put.length, 0);
    assert.match(echo.log.join(), /key-in-answer/);
  }
  // 返さない項目にだけ鍵が入っていても、応答ごと捨てる（PR #252 の ai-review の指摘）
  const hidden = deps({ approvedApi: { projectId: 7, spec: keyed, rev: 1, keyVar: "LAB_API_KEY_7_1" }, fetch: async () => ({ status: 200, contentType: "application/json", body: JSON.stringify({ daily: { time: ["t"], max: 1 }, request: { auth: "SECRET-KEY-123" } }) }) });
  assert.deepEqual(await answerToolApi(body({ name: "translate", params: { latitude: 35 } }), hidden.d), { ok: false, reason: "failed" });
  assert.equal(hidden.calls.put.length, 0);
  assert.equal(containsKey({ a: "a%2Bb" }, "a+b"), true);
  // 16進の大文字・小文字が違っても見つける（PR #252 の ai-review の指摘）
  assert.equal(containsKey({ a: "a%2bb" }, "a+b"), true);
  assert.equal(containsKey({ a: "x%2fy%3d" }, "x/y="), true);
  // JSON の種類は、; より前が application/json か application/…+json に完全に合うときだけ（PR #252 の ai-review の指摘）
  for (const t of ["application/json", "Application/JSON; charset=utf-8", "application/vnd.api+json", "application/problem+json ; x=1", "application/foo+bar+json", `application/${"a".repeat(122)}+json`]) assert.equal(isJsonType(t), true, t);
  for (const t of ["application/json-seq", "application/jsonx", "text/json", "application/x+jsonp", "", "application/json+xml", "application/.+json", "application/+json", `application/${"a".repeat(123)}+json`]) assert.equal(isJsonType(t), false, t);
  // 送るときの書き方（URLSearchParams は空白を + にする）で返されても見落とさない（PR #252 の ai-review の指摘）
  const k = "a b+c/=é";
  assert.ok(keyForms(k).includes(new URLSearchParams({ k }).toString().slice(2)));
  for (const f of keyForms(k)) assert.equal(containsKey({ v: `x${f}y` }, k), true, f);
  assert.equal(containsKey({ v: "a b" }, k), false);
  assert.equal(containsKey({ a: "x" }, ""), false);
});
