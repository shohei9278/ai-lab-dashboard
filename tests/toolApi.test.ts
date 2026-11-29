import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { approveToolApis, getProject, rejectToolApis, staticToolIssues, stripBlockComments, toolRules } from "../src/lib/loop";
import { withToolAi } from "../src/lib/publish";
import { needsOf } from "../src/lib/needs";
import { apiAllowedSpecs, apiApprovalOf, apiSyncStarted, apiKeyRowFor, apiKeysPresent, apiNeedsApproved, apiNeedsDigest, apiNeedsOf, apiNeedsProblem, apiNeedsView, ensureApiKey, nextApiRev, registerApiKeys, saveApiApprovals } from "../src/lib/toolApiApproval";
import { apiKeyVar, apiSpecShownProblem, apiUrlProblem, isApiKeyVar, toolApiSpecOf, type ToolApiSpec } from "../lp-site/src/lp/toolApi";
import { apiKeyPresence } from "../lp-site/src/lib/toolApiKeys";

// 外部の API の決まりと承認（docs/design-tool-limits.md の ②。第1段）

const spec = {
  name: "weather",
  purpose: "入れた街の明日の天気を出す",
  provider: "Open-Meteo",
  docs_url: "https://open-meteo.com/en/docs",
  url: "https://api.open-meteo.com/v1/forecast",
  params: [{ name: "latitude", type: "number", min: -90, max: 90, required: true }, { name: "longitude", type: "number", min: -180, max: 180, required: true }],
  fixed: { daily: "weather_code", timezone: "Asia/Tokyo" },
  key: null,
  sends: "訪問者が選んだ街の緯度と経度",
  returns: [{ path: "daily.weather_code[]", type: "number" }, { path: "daily.time[]", type: "string" }],
  daily_max: 1000,
  price_jpy: 0,
  cache_sec: 3600,
};
const keyed = { ...spec, name: "translate", provider: "DeepL", url: "https://api-free.deepl.com/v2/translate", params: [{ name: "text", type: "string", max_len: 100, required: true }], fixed: { target_lang: "EN" }, key: { in: "header", name: "Authorization" }, pricing_url: "https://www.deepl.com/pro-api", price_jpy: 0.5, price_basis: "100文字までなので、1文字あたりの料金×100", returns: [{ path: "translations[].text", type: "string" }] };

test("API の決まりの形: 正しければ決まり、だめなら理由", () => {
  const ok = toolApiSpecOf(spec);
  assert.equal(typeof ok, "object");
  assert.deepEqual((ok as ToolApiSpec).fixed, spec.fixed);
  assert.equal((ok as ToolApiSpec).pricing_url, null);
  assert.equal(typeof toolApiSpecOf(keyed), "object");
  const bads: unknown[] = [
    null, {}, { ...spec, name: "Weather" }, { ...spec, name: "w" }, { ...spec, purpose: " " },
    { ...spec, url: "http://api.open-meteo.com/v1/forecast" }, { ...spec, url: "https://api.open-meteo.com/v1/forecast?x=1" },
    { ...spec, url: "https://1.2.3.4/x" }, { ...spec, url: "https://[::1]/x" }, { ...spec, url: "https://localhost/x" }, { ...spec, url: "https://user:pw@api.example.org/x" }, { ...spec, url: "https://api.open-meteo.com:8443/x" },
    { ...spec, params: [{ name: "q", type: "string", max_len: 0 }] }, { ...spec, params: [{ name: "q", type: "number", min: 2, max: 1 }] }, { ...spec, params: [{ name: "q", type: "choice", choices: ["a", "a"] }] },
    { ...spec, params: Array.from({ length: 9 }, (_, i) => ({ name: `p${i}`, type: "string", max_len: 5 })) },
    { ...spec, fixed: { latitude: "1" } }, // 引数と同じ名前
    { ...keyed, key: { in: "header", name: "Cookie" } }, { ...keyed, key: { in: "header", name: "Host" } }, { ...keyed, key: { in: "query", name: "target_lang" } },
    { ...keyed, pricing_url: undefined }, // 鍵が要るのに料金のページがない
    { ...keyed, price_basis: undefined }, // お金がかかるのに料金の上限の出し方がない
    { ...spec, price_jpy: 101 }, { ...spec, returns: [] }, { ...spec, returns: [{ path: "a..b", type: "string" }] }, { ...spec, returns: [{ path: "a", type: "object" }] },
    { ...spec, daily_max: 0 }, { ...spec, cache_sec: -1 }, { ...spec, cache_sec: 1.5 },
  ];
  for (const bad of bads) assert.equal(typeof toolApiSpecOf(bad), "string", JSON.stringify(bad));
});

test("依頼文に写すものに、URL・呼ぶ先のホスト名・鍵の変数があれば承認できない。決まりの形としては正しいまま（前の承認を無効にしない）、依頼文では伏せる（PR #253 の ai-review の指摘）", () => {
  const bads = [{ ...spec, purpose: "https://api.open-meteo.com/v1 を呼ぶ" }, { ...spec, provider: "api.open-meteo.com" }, { ...spec, sends: "LAB_API_KEY_1_1 を付ける" }, { ...keyed, price_basis: "見積もり ftp://x.org" },
    { ...spec, params: [{ name: "q", type: "choice", choices: ["API.OPEN-METEO.COM"], required: false }] }, { ...spec, returns: [{ path: "result.LAB_API_KEY_1_1", type: "string" }] }, { ...spec, name: "lab_api_key_x" }];
  for (const bad of bads) {
    const s = toolApiSpecOf(bad);
    assert.equal(typeof s, "object", JSON.stringify(bad).slice(0, 80));
    assert.match(String(apiSpecShownProblem(s as ToolApiSpec)), /書かないでください/, JSON.stringify(bad).slice(0, 80));
    // 承認の確かめでも止まる
    assert.match(apiNeedsProblem([{ what: "x", why: "", spec: s as ToolApiSpec, error: null }]) ?? "", /書かないでください/);
  }
  assert.equal(apiSpecShownProblem(toolApiSpecOf(spec) as ToolApiSpec), null);
  // 依頼文では伏せる
  const leaky = toolApiSpecOf({ ...spec, purpose: "天気（https://api.open-meteo.com/v1 から）", provider: "Open-Meteo api.open-meteo.com", sends: "緯度 LAB_API_KEY_9_9" }) as ToolApiSpec;
  const line = toolRules(null, false, null, false, false, [leaky]).split("\n").find((l) => l.includes('"weather":'))!;
  assert.doesNotMatch(line, /open-meteo\.com|https:|LAB_API_KEY/i);
  assert.match(line, /天気（（伏せた） から）/);
});

test("呼ぶ先の URL: https・決まったホストだけ。IP アドレスや内向きの名前は受け付けない", () => {
  assert.equal(apiUrlProblem("https://api.open-meteo.com/v1/forecast"), null);
  for (const bad of ["ftp://a.org/x", "https://10.0.0.1/x", "https://2130706433/x", "https://svc.internal/x", "https://printer.local/x", "https://intra/x", "notaurl",
    // 正規化で消えるもの（PR #251 の ai-review の指摘）
    "https:///api.open-meteo.com/v1/forecast", "https:\\\\api.open-meteo.com/v1", "https://api.open-meteo.com\\v1", "https://api.open-meteo.com:/v1",
    "https://api.open-meteo.com:443/v1/forecast", "https://api.open-meteo.com/v1/forecast?", "https://api.open-meteo.com/v1/forecast#", "https://svc.internal./x", "https://api.open-meteo.com./v1", "https://@api.open-meteo.com/v1", "HTTPS://api.open-meteo.com/v1 "]) assert.notEqual(apiUrlProblem(bad), null, bad);
  assert.equal(apiUrlProblem("https://open-meteo.com/en/docs?x=1#y", { allowQuery: true }), null);
});

test("鍵の変数の名前は、仕組みが決めた形だけ", () => {
  assert.equal(apiKeyVar(12, 3), "LAB_API_KEY_12_3");
  assert.equal(isApiKeyVar("LAB_API_KEY_12_3"), true);
  for (const bad of ["SUPABASE_SERVICE_ROLE_KEY", "LAB_API_KEY_12", "LAB_API_KEY_a_1", "LAB_API_KEY_1_1 ", "lab_api_key_1_1", 1]) assert.equal(isApiKeyVar(bad), false, String(bad));
});

test("公開サイトの鍵の確かめ: 合言葉が合うときだけ、決めた形の変数があるかだけを返す", () => {
  const secret = "s".repeat(40);
  const env = { LAB_API_CHECK_SECRET: secret, LAB_API_KEY_1_1: "value", LAB_API_KEY_1_2: " ", SUPABASE_SERVICE_ROLE_KEY: "x" };
  assert.equal(apiKeyPresence(`Bearer ${secret}`, { names: ["LAB_API_KEY_1_1"] }, { ...env, LAB_API_CHECK_SECRET: "short" }).status, 503);
  assert.equal(apiKeyPresence(`Bearer ${secret}`, { names: ["LAB_API_KEY_1_1"] }, { LAB_API_KEY_1_1: "v" }).status, 503);
  assert.equal(apiKeyPresence("Bearer wrong", { names: ["LAB_API_KEY_1_1"] }, env).status, 401);
  assert.equal(apiKeyPresence(null, { names: ["LAB_API_KEY_1_1"] }, env).status, 401);
  assert.equal(apiKeyPresence(`Bearer ${secret}`, { names: ["SUPABASE_SERVICE_ROLE_KEY"] }, env).status, 400);
  assert.equal(apiKeyPresence(`Bearer ${secret}`, { names: [] }, env).status, 400);
  assert.equal(apiKeyPresence(`Bearer ${secret}`, { names: Array.from({ length: 11 }, (_, i) => `LAB_API_KEY_1_${i}`) }, env).status, 400);
  const r = apiKeyPresence(`Bearer ${secret}`, { names: ["LAB_API_KEY_1_1", "LAB_API_KEY_1_2", "LAB_API_KEY_9_9"] }, env);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { present: { LAB_API_KEY_1_1: true, LAB_API_KEY_1_2: false, LAB_API_KEY_9_9: false } });
  assert.doesNotMatch(JSON.stringify(r.body), /value/);
});

test("要るもの: api の決まりを確かめて残し、読み直しても同じ。だめなら理由を残す", () => {
  const n = needsOf([{ kind: "api", what: "天気", why: "明日の天気", api: spec }, { kind: "api", what: "壊れた", why: "", api: { ...spec, url: "http://x.org/a" } }, { kind: "ai", what: "a", why: "b", api: spec }]);
  assert.equal(n[0].api?.name, "weather");
  assert.match(n[1].api_error ?? "", /https/);
  assert.equal(n[2].api, undefined);
  assert.deepEqual(needsOf(JSON.parse(JSON.stringify(n))), n);
  assert.match(needsOf([{ kind: "api", what: "x", why: "" }])[0].api_error ?? "", /ありません/);
});

function addWaiting(needs: unknown[]): number {
  return Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, needs, needs_done) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 1, ?, 0)")
    .run(JSON.stringify(needsOf(needs))).lastInsertRowid);
}

test("鍵の登録: 提供元・ホスト・付け方ごとに番号を振り、どれかが変わったら新しい番号にする", () => {
  const id = addWaiting([{ kind: "api", what: "翻訳", why: "", api: keyed }]);
  const s = apiNeedsOf(getProject(id)!)[0].spec!;
  assert.equal(apiKeyRowFor(id, s), null);
  registerApiKeys(id, apiNeedsOf(getProject(id)!));
  const k1 = apiKeyRowFor(id, s)!;
  assert.equal(ensureApiKey(id, s)!.id, k1.id);
  const moved = toolApiSpecOf({ ...keyed, url: "https://api.deepl.com/v2/translate" }) as ToolApiSpec;
  assert.notEqual(ensureApiKey(id, moved)!.id, k1.id);
  const other = toolApiSpecOf({ ...keyed, key: { in: "query", name: "auth_key" } }) as ToolApiSpec;
  assert.notEqual(ensureApiKey(id, other)!.id, k1.id);
  assert.equal(ensureApiKey(id, toolApiSpecOf(spec) as ToolApiSpec), null);
});

test("承認: 今の決まりと鍵の登録のまま承認したときだけ承認済み。変わったら版を進める", () => {
  const id = addWaiting([{ kind: "api", what: "翻訳", why: "", api: keyed }, { kind: "api", what: "天気", why: "", api: spec }]);
  const p = getProject(id)!;
  const needs = apiNeedsOf(p);
  assert.equal(apiNeedsProblem(needs), null);
  assert.equal(apiNeedsApproved(p), false);
  const items = needs.map((n) => { const k = n.spec!.key ? ensureApiKey(id, n.spec!) : null; return { spec: n.spec!, keyId: k?.id ?? null, rev: nextApiRev(id, n.spec!, k?.id ?? null) }; });
  assert.deepEqual(items.map((i) => i.rev), [1, 1]);
  saveApiApprovals(id, items);
  assert.equal(apiNeedsApproved(p), true);
  const view = apiNeedsView(p);
  assert.equal(view[0].keyVar, apiKeyVar(id, items[0].keyId!));
  assert.equal(view[1].keyVar, null);
  assert.equal(view[0].approved?.rev, 1);
  // 同じ決まりなら版は進めない。決まりが変わったら（返す項目を減らした など）承認済みでなくなり、次は版2
  assert.equal(nextApiRev(id, items[1].spec, null), 1);
  const changed = toolApiSpecOf({ ...spec, returns: [{ path: "daily.time[]", type: "string" }] }) as ToolApiSpec;
  db().prepare("UPDATE projects SET needs = ? WHERE id = ?").run(JSON.stringify(needsOf([{ kind: "api", what: "翻訳", why: "", api: keyed }, { kind: "api", what: "天気", why: "", api: { ...spec, returns: [{ path: "daily.time[]", type: "string" }] } }])), id);
  assert.equal(apiNeedsApproved(getProject(id)!), false);
  assert.equal(nextApiRev(id, changed, null), 2);
  // 名前が重なる・決まりが正しくないものは承認できない
  assert.match(apiNeedsProblem(apiNeedsOf({ needs: JSON.stringify(needsOf([{ kind: "api", what: "a", why: "", api: spec }, { kind: "api", what: "b", why: "", api: spec }])) })) ?? "", /同じ名前/);
  assert.match(apiNeedsProblem(apiNeedsOf({ needs: JSON.stringify(needsOf([{ kind: "api", what: "a", why: "" }])) })) ?? "", /正しくありません/);
});

test("鍵があるかを公開サイトに聞く: 合言葉・URL がなければ止まり、答えは名前ごとに true のものだけを入っているとする", async () => {
  const names = ["LAB_API_KEY_1_1", "LAB_API_KEY_1_2"];
  const prev = process.env.LAB_API_CHECK_SECRET;
  try {
    delete process.env.LAB_API_CHECK_SECRET;
    await assert.rejects(apiKeysPresent(names), /合言葉/);
    process.env.LAB_API_CHECK_SECRET = "s".repeat(40);
    saveSettings({ lpBaseUrl: "" });
    await assert.rejects(apiKeysPresent(names), /公開サイトの URL/);
    // 合言葉は https の公開サイトにだけ送る（PR #251 の ai-review の指摘）
    saveSettings({ lpBaseUrl: "http://hitoride.example.org/" });
    let called = false;
    await assert.rejects(apiKeysPresent(names, (async () => { called = true; return new Response("{}"); }) as typeof fetch), /https ではない/);
    assert.equal(called, false);
    saveSettings({ lpBaseUrl: "https://hitoride.example.org/" });
    let seen: { url: string; auth: string | null } | null = null;
    const ok = (async (url: string, init?: RequestInit) => {
      seen = { url, auth: new Headers(init?.headers).get("authorization") };
      return new Response(JSON.stringify({ present: { LAB_API_KEY_1_1: true, LAB_API_KEY_1_2: "yes" } }), { status: 200 });
    }) as typeof fetch;
    assert.deepEqual(await apiKeysPresent(names, ok), { LAB_API_KEY_1_1: true, LAB_API_KEY_1_2: false });
    assert.equal(seen!.url, "https://hitoride.example.org/api/tool-api-keys");
    assert.equal(seen!.auth, `Bearer ${"s".repeat(40)}`);
    await assert.rejects(apiKeysPresent(names, (async () => new Response("{}", { status: 401 })) as typeof fetch), /違います/);
    await assert.rejects(apiKeysPresent(names, (async () => new Response("{}", { status: 503 })) as typeof fetch), /Vercel/);
    await assert.rejects(apiKeysPresent(names, (async () => { throw new Error("down"); }) as typeof fetch), /確かめられませんでした/);
    assert.deepEqual(await apiKeysPresent([]), {});
  } finally {
    if (prev === undefined) delete process.env.LAB_API_CHECK_SECRET; else process.env.LAB_API_CHECK_SECRET = prev;
  }
});

// Supabase（PostgREST）への書き込みを、通信を差し替えて受ける
type Call = { method: string; url: string; body: unknown };
async function withFakeSupabase(fn: (calls: Call[], fail: { on: boolean }) => Promise<void>) {
  const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, fetch: globalThis.fetch };
  process.env.SUPABASE_URL = "https://sb.example.org";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "k";
  const calls: Call[] = [];
  const fail = { on: false };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
    if (fail.on) return new Response(JSON.stringify({ message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try { await fn(calls, fail); } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [["SUPABASE_URL", saved.url], ["SUPABASE_SERVICE_ROLE_KEY", saved.key]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const rpcRows = (c: Call) => ((c.body as { p_rows: { name: string; rev: number }[] }).p_rows).map((r) => `${r.name}:${r.rev}`);

test("承認: 画面で見た印が今のものと同じときだけ。Supabase の1つの関数で、案件の承認を今の一式に置き換える（PR #251 の ai-review の指摘）", async () => {
  await withFakeSupabase(async (calls, fail) => {
    const map = { ...spec, name: "map", url: "https://tile.example.net/x" };
    const both = JSON.stringify(needsOf([{ kind: "api", what: "天気", why: "", api: spec }, { kind: "api", what: "地図", why: "", api: map }]));
    const id = addWaiting([{ kind: "api", what: "天気", why: "", api: spec }, { kind: "api", what: "地図", why: "", api: map }]);
    await assert.rejects(approveToolApis(id, "old"), /読み直して/);
    assert.equal(calls.length, 0);
    // Supabase に書けなければ、手元には承認を残さない（書き始めた印だけ残す）
    fail.on = true;
    await assert.rejects(approveToolApis(id, apiNeedsDigest(getProject(id)!)), /Supabase に書けませんでした/);
    assert.equal(apiApprovalOf(id, "weather"), null);
    assert.equal(apiSyncStarted(id), true);
    fail.on = false;
    calls.length = 0;
    await approveToolApis(id, apiNeedsDigest(getProject(id)!));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rpc\/replace_tool_api_specs$/);
    assert.deepEqual(rpcRows(calls[0]), ["weather:1", "map:1"]);
    assert.equal(apiNeedsApproved(getProject(id)!), true);
    // 地図を外すと、残った天気が承認済みでも、一式が違うので承認済みではない。承認し直すと地図の承認は消える
    db().prepare("UPDATE projects SET needs = ? WHERE id = ?").run(JSON.stringify(needsOf([{ kind: "api", what: "天気", why: "", api: spec }])), id);
    assert.equal(apiNeedsApproved(getProject(id)!), false);
    calls.length = 0;
    await approveToolApis(id, apiNeedsDigest(getProject(id)!));
    assert.deepEqual(rpcRows(calls[0]), ["weather:1"]);
    assert.equal(apiApprovalOf(id, "map"), null);
    assert.equal(apiNeedsApproved(getProject(id)!), true);
    // 消した地図を同じ名前で足し直すと、前の版（1）は使わず2にする
    db().prepare("UPDATE projects SET needs = ? WHERE id = ?").run(both, id);
    calls.length = 0;
    await approveToolApis(id, apiNeedsDigest(getProject(id)!));
    assert.deepEqual(rpcRows(calls[0]), ["weather:1", "map:2"]);
  });
});

test("承認と却下は、1つの案件で1つずつ。却下は、Supabase に書き始めたことがあれば消してから見送り、消せなければ見送らない（PR #251 の ai-review の指摘）", async () => {
  await withFakeSupabase(async (calls, fail) => {
    const id = addWaiting([{ kind: "api", what: "天気", why: "", api: spec }]);
    // 承認の途中（Supabase を待っている間）に却下が来たら、却下は止める
    const approving = approveToolApis(id, apiNeedsDigest(getProject(id)!));
    await assert.rejects(rejectToolApis(id, ""), /ほかで進めています/);
    await approving;
    fail.on = true;
    await assert.rejects(rejectToolApis(id, ""), /もう一度却下/);
    assert.equal(getProject(id)!.stage, "idea");
    fail.on = false;
    calls.length = 0;
    await rejectToolApis(id, "やめる");
    assert.equal(getProject(id)!.stage, "rejected");
    assert.equal(apiApprovalOf(id, "weather"), null);
    assert.equal(apiSyncStarted(id), false);
    assert.equal(calls.length, 1);
    assert.deepEqual((calls[0].body as { p_rows: unknown[] }).p_rows, []);
  });
});

test("却下: 承認を書き始めたことがない案件は、Supabase に頼らずに見送る（PR #251 の ai-review の指摘）", async () => {
  await withFakeSupabase(async (calls, fail) => {
    fail.on = true;
    const id = addWaiting([{ kind: "api", what: "天気", why: "", api: spec }]);
    await rejectToolApis(id, "料金が高い");
    assert.equal(calls.length, 0);
    assert.equal(getProject(id)!.stage, "rejected");
    assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'api-reject'").get(id) as { message: string }).message, /料金が高い/);
    await assert.rejects(rejectToolApis(id, ""), /人の作業待ち/);
    const noApi = addWaiting([{ kind: "asset", what: "絵", why: "" }]);
    await assert.rejects(rejectToolApis(noApi, ""), /API の要るもの/);
  });
});

// ---- 第3段: 使えるようにする（docs/design-tool-limits.md の ②） ----

test("使ってよい API: 人が「済み」にした、API の要るものが今の形のまま全部承認された案件だけ", () => {
  const id = addWaiting([{ kind: "api", what: "天気", why: "", api: spec }]);
  const p = () => getProject(id)!;
  assert.equal(apiAllowedSpecs(p()), null);
  const s = apiNeedsOf(p())[0].spec!;
  saveApiApprovals(id, [{ spec: s, keyId: null, rev: 1 }]);
  assert.equal(apiAllowedSpecs(p()), null); // まだ「済み」にしていない
  db().prepare("UPDATE projects SET needs_done = 1 WHERE id = ?").run(id);
  assert.deepEqual(apiAllowedSpecs(p())?.map((x) => x.name), ["weather"]);
  // 決まりが変わったら、承認し直すまで使えない
  db().prepare("UPDATE projects SET needs = ? WHERE id = ?").run(JSON.stringify(needsOf([{ kind: "api", what: "天気", why: "", api: { ...spec, daily_max: 5 } }])), id);
  assert.equal(apiAllowedSpecs(p()), null);
});

test("作るときの決まり・機械のチェック・公開の中身: 承認した API の名前だけ使え、公開の中身に入る", () => {
  const s = toolApiSpecOf(spec) as ToolApiSpec;
  const rule = toolRules(null, false, null, false, false, [s]);
  assert.match(rule, /window\.labApi && window\.labApi\.call/);
  assert.match(rule, /"weather": 入れた街の明日の天気を出す（Open-Meteo）/);
  assert.match(rule, /latitude（数・-90〜90・必須）/);
  assert.match(rule, /"daily\.weather_code\[\]"（number の配列）/);
  assert.doesNotMatch(rule, /api\.open-meteo\.com|LAB_API_KEY/); // 呼ぶ先の URL と鍵の変数は渡さない
  assert.doesNotMatch(toolRules(null), /labApi/);
  const html = '<div id="a"></div><script>window.labApi.call("weather",{latitude:35}).then(function(r){})</script>';
  assert.match(staticToolIssues(html).join(), /window\.labApi）を使っている（この案件では許されていない）/);
  assert.deepEqual(staticToolIssues(html, false, { api: ["weather"] }), []);
  assert.match(staticToolIssues(html.replace('"weather"', '"other_api"'), false, { api: ["weather"] }).join(), /承認していない外部の API（other_api）/);
  // 空白・コメントを挟んだ呼び方も見つけ、組み立てた名前・変数は照らし合わせない（PR #253 の ai-review の指摘）
  const issuesOf = (code: string) => staticToolIssues(`<script>${code}</script>`, false, { api: ["weather"] }).join();
  for (const code of ['window.labApi.call ("other_api", a)', "labApi . call(\n 'other_api')", "labApi./* x */call(/* y */`other_api`,{})", 'labApi.call(// c\n"other_api")', 'labApi.call("")']) assert.match(issuesOf(code), /承認していない外部の API/, code);
  // コメントが続いても長く止まらない（PR #253 の ai-review の指摘）
  const t0 = Date.now();
  staticToolIssues(`<script>labApi.call${"/**/".repeat(20000)}x("a"${"/* */ ".repeat(5000)}</script>`, false, { api: ["weather"] });
  staticToolIssues(`<script>labApi.call(${"/*".repeat(20000)}</script>`, false, { api: ["weather"] });
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
  assert.equal(stripBlockComments("a/*x*/b/*y"), "a b ");
  for (const code of ['labApi.call("weather", a)', 'labApi.call ( "weather" )', 'labApi.call("wea" + "ther")', "labApi.call(`${n}`)", "labApi.call(name)", 'labApi.call("other" + x)']) assert.doesNotMatch(issuesOf(code), /承認していない/, code);
  // 公開の中身: 承認した案件で、ツールが labApi を使うときだけ名前を入れる
  const id = addWaiting([{ kind: "api", what: "天気", why: "", api: spec }]);
  saveApiApprovals(id, [{ spec: s, keyId: null, rev: 1 }]);
  db().prepare("UPDATE projects SET needs_done = 1 WHERE id = ?").run(id);
  const p = getProject(id)!;
  assert.deepEqual((withToolAi(p, { tool: { html } }) as { tool: { api?: string[] } }).tool.api, ["weather"]);
  assert.equal((withToolAi(p, { tool: { html: "<script>1</script>" } }) as { tool: { api?: string[] } }).tool.api, undefined);
  assert.equal((withToolAi({ ...p, needs_done: 0 }, { tool: { html } }) as { tool: { api?: string[] } }).tool.api, undefined);
});
