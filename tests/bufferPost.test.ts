import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeXLink, postX } from "../src/lib/bufferPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
type Call = { query: string; variables: Record<string, unknown> };
const reset = () => { delete (globalThis as { __aiLabBufferXChannel?: string }).__aiLabBufferXChannel; };
// Buffer の API の代わり。問い合わせの種類ごとに返事を決める
function fakeBuffer(opts: { channels?: { id: string; service: string }[]; create?: unknown; reads?: unknown[] }) {
  const calls: Call[] = [];
  let read = 0;
  const f = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Call;
    calls.push(body);
    let data: unknown;
    if (body.query.includes("organizations")) data = { account: { organizations: [{ id: "org1" }] } };
    else if (body.query.includes("channels")) data = { channels: (opts.channels ?? [{ id: "ch-x", service: "twitter" }]).map((c) => ({ ...c, isQueuePaused: false })) };
    else if (body.query.includes("createPost")) data = { createPost: opts.create ?? { __typename: "PostActionSuccess", post: { id: "bp1" } } };
    else data = { post: (opts.reads ?? [])[Math.min(read++, (opts.reads ?? []).length - 1)] };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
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
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "sending", externalLink: null, error: null }] });
    let xCalled = false;
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, waitMs: 9, pollMs: 3, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true });
    assert.equal(r.url, null);
    assert.equal(r.costUsd, 0);
    assert.match(r.note ?? "", /X の投稿のURLが返ってきませんでした（Buffer の投稿 bp1/);
    assert.equal(xCalled, false);
  });
});

test("Buffer: X の投稿のURLの形をそろえる", () => {
  assert.equal(normalizeXLink("https://twitter.com/lab/status/1234567890"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://x.com/lab/status/1234567890?s=20"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://example.com/other"), "https://example.com/other");
});
