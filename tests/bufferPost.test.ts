import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeXLink, postX } from "../src/lib/bufferPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
type Call = { query: string; variables: Record<string, unknown> };
const reset = () => { delete (globalThis as { __aiLabBufferXChannel?: string }).__aiLabBufferXChannel; };
// Buffer の API の代わり。問い合わせの種類ごとに返事を決める
// createFails: 投稿を作る問い合わせの失敗の仕方（throw = 通信が切れた・500 = Buffer の不調・graphql = 入力の誤りの返事）
function fakeBuffer(opts: { channels?: { id: string; service: string }[]; create?: unknown; reads?: unknown[]; createFails?: "throw" | "500" | "graphql" }) {
  const calls: Call[] = [];
  let read = 0;
  const f = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Call;
    calls.push(body);
    let data: unknown;
    if (body.query.includes("organizations")) data = { account: { organizations: [{ id: "org1" }] } };
    else if (body.query.includes("channels")) data = { channels: (opts.channels ?? [{ id: "ch-x", service: "twitter" }]).map((c) => ({ ...c, isQueuePaused: false })) };
    else if (body.query.includes("createPost")) {
      if (opts.createFails === "throw") throw new Error("socket hang up");
      if (opts.createFails === "500") return new Response(JSON.stringify({ errors: [{ message: "internal" }] }), { status: 500 });
      if (opts.createFails === "graphql") return new Response(JSON.stringify({ errors: [{ message: "Variable \"$input\" got invalid value" }] }), { status: 400 });
      data = { createPost: opts.create ?? { __typename: "PostActionSuccess", post: { id: "bp1" } } };
    } else data = { post: (opts.reads ?? [])[Math.min(read++, (opts.reads ?? []).length - 1)] };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}
// 待つ間だけ進む時計（sleep で進める）
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}
const withKey = async (fn: () => Promise<void>) => {
  process.env.BUFFER_API_KEY = "test-key";
  reset();
  try { await fn(); } finally { delete process.env.BUFFER_API_KEY; reset(); }
};
const noSleep = async () => {};

test("Buffer: キーがなければ、これまでどおり X の API で出す（費用 $0.20）", async () => {
  delete process.env.BUFFER_API_KEY;
  let sent = "";
  const r = await postX("本文\nhttps://example.com/p", { postX: async (t) => { sent = t; return { id: "1", url: "https://x.com/i/web/status/1" }; } });
  assert.deepEqual(r, { url: "https://x.com/i/web/status/1", costUsd: 0.2, via: "x-api" });
  assert.equal(sent, "本文\nhttps://example.com/p");
});

test("Buffer: X のチャンネルに今すぐ出し、出たら X の投稿のURLを、ほかの X の投稿と同じ形にそろえて返す（費用 0）", async () => {
  await withKey(async () => {
    const b = fakeBuffer({ reads: [
      { id: "bp1", status: "sending", externalLink: null, error: null },
      { id: "bp1", status: "sent", externalLink: "https://twitter.com/lab/status/1234567890123", error: null },
    ] });
    let xCalled = false;
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true });
    assert.deepEqual(r, { url: "https://x.com/i/web/status/1234567890123", costUsd: 0, via: "buffer" });
    assert.equal(xCalled, false);
    const create = b.calls.find((c) => c.query.includes("createPost"))!;
    assert.deepEqual(create.variables.input, { text: "本文", channelId: "ch-x", schedulingType: "automatic", mode: "shareNow", assets: [], needsApproval: false });
  });
});

test("Buffer: 受け付けなかったとき（チャンネルがない・エラーの返事）は、X の API で出し直す", async () => {
  await withKey(async () => {
    const b = fakeBuffer({ create: { __typename: "LimitReachedError", message: "上限" } });
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => ({ id: "9", url: "https://x.com/i/web/status/9" }), xReady: () => true });
    assert.equal(r.via, "x-api");
    assert.equal(r.costUsd, 0.2);
    assert.match(r.note ?? "", /Buffer で出せなかったため、X の API で出し直しました.*LimitReachedError.*上限/);
  });
  await withKey(async () => {
    // X のチャンネルが2つつながっていたら、どれに出すか決められないので Buffer では出さない
    const b = fakeBuffer({ channels: [{ id: "a", service: "twitter" }, { id: "b", service: "twitter" }] });
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => ({ id: "9", url: "u" }), xReady: () => true });
    assert.match(r.note ?? "", /X のチャンネルが2つつながっていて/);
    assert.ok(!b.calls.some((c) => c.query.includes("createPost")));
  });
  await withKey(async () => {
    // X の API のキーもなければ、出し直せないのでエラー
    const b = fakeBuffer({ channels: [{ id: "t", service: "threads" }] });
    await assert.rejects(postX("本文", { fetch: b.f, sleep: noSleep, xReady: () => false }), /X のチャンネルがつながっていません.*出し直せませんでした/);
  });
});

test("Buffer: 受け付けたあとの失敗・時間切れでは、X の API で出し直さない（同じ投稿が2回出ないように）", async () => {
  await withKey(async () => {
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "error", externalLink: null, error: { message: "duplicate" } }] });
    let xCalled = false;
    await assert.rejects(postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true }), /Buffer から X への投稿に失敗しました: duplicate/);
    assert.equal(xCalled, false);
  });
  await withKey(async () => {
    // 期限は受け付けた時から時計で数え、期限を過ぎて待たない（PR #336 の ai-review の指摘）
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "sending", externalLink: null, error: null }] });
    const c = clock();
    const start = c.now();
    let xCalled = false;
    const r = await postX("本文", { fetch: b.f, sleep: c.sleep, now: c.now, waitMs: 10_000, pollMs: 3_000, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true });
    assert.equal(r.url, null);
    assert.equal(r.costUsd, 0);
    assert.match(r.note ?? "", /X の投稿のURLが返ってきませんでした（Buffer の投稿 bp1/);
    assert.equal(xCalled, false);
    assert.equal(c.now() - start, 10_000);
  });
});

test("Buffer: 送ったあとに受け付けたかが分からないとき（通信が切れた・Buffer の不調）は、出し直さずに出したものとして扱う。入力の誤りの返事なら出し直す（PR #336 の ai-review の指摘）", async () => {
  for (const how of ["throw", "500"] as const) {
    await withKey(async () => {
      const b = fakeBuffer({ createFails: how });
      let xCalled = false;
      const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true });
      assert.equal(xCalled, false, how);
      assert.equal(r.url, null);
      assert.equal(r.via, "buffer");
      assert.match(r.note ?? "", /受け付けたかが分かりませんでした.*X の API では出し直していません/);
    });
  }
  await withKey(async () => {
    const b = fakeBuffer({ createFails: "graphql" });
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: async () => ({ id: "9", url: "https://x.com/i/web/status/9" }), xReady: () => true });
    assert.equal(r.via, "x-api");
    assert.match(r.note ?? "", /X の API で出し直しました.*400/);
  });
});

test("Buffer: X のアカウントは投稿のたびに確かめる（あとで2つ目をつないだら、Buffer では出さない。PR #336 の ai-review の指摘）", async () => {
  await withKey(async () => {
    const one = fakeBuffer({ reads: [{ id: "bp1", status: "sent", externalLink: "https://twitter.com/a/status/1234567", error: null }] });
    assert.equal((await postX("本文", { fetch: one.f, sleep: noSleep, xReady: () => true })).via, "buffer");
    const two = fakeBuffer({ channels: [{ id: "a", service: "twitter" }, { id: "b", service: "twitter" }] });
    const r = await postX("本文", { fetch: two.f, sleep: noSleep, postX: async () => ({ id: "9", url: "u" }), xReady: () => true });
    assert.equal(r.via, "x-api");
    assert.match(r.note ?? "", /X のチャンネルが2つつながっていて/);
  });
});

test("Buffer: X の投稿のURLの形をそろえる", () => {
  assert.equal(normalizeXLink("https://twitter.com/lab/status/1234567890"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://x.com/lab/status/1234567890?s=20"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://example.com/other"), "https://example.com/other");
});
