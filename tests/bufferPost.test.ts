import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeXLink, postX } from "../src/lib/bufferPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
// 投稿を Buffer に送ったあとは、どんな返事でも X の API では出し直さない（同じ投稿が2回出るのを防ぐ。PR #336 の ai-review の指摘で、12/6 に運営者が決めた）
type Call = { query: string; variables: Record<string, unknown> };
// Buffer の API の代わり。問い合わせの種類ごとに返事を決める
// channelsFail: チャンネルの確認で通信が切れる。create: 投稿を作る問い合わせの返事（throw = 通信が切れた。それ以外は返す本文と状態）
// onRead: 投稿の状態を読むたびに呼ぶ（時計を進めるのに使う）
function fakeBuffer(opts: {
  channels?: { id: string; service: string }[];
  channelsFail?: boolean;
  create?: "throw" | { status?: number; body: unknown };
  reads?: unknown[];
  onRead?: () => void;
}) {
  const calls: Call[] = [];
  let read = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const f = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Call;
    calls.push(body);
    if (body.query.includes("organizations")) {
      if (opts.channelsFail) throw new Error("timeout");
      return json({ data: { account: { organizations: [{ id: "org1" }] } } });
    }
    if (body.query.includes("channels")) return json({ data: { channels: (opts.channels ?? [{ id: "ch-x", service: "twitter" }]).map((c) => ({ ...c, isQueuePaused: false })) } });
    if (body.query.includes("createPost")) {
      if (opts.create === "throw") throw new Error("socket hang up");
      return json(opts.create?.body ?? { data: { createPost: { __typename: "PostActionSuccess", post: { id: "bp1" } } } }, opts.create?.status ?? 200);
    }
    opts.onRead?.();
    return json({ data: { post: (opts.reads ?? [])[Math.min(read++, (opts.reads ?? []).length - 1)] } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
// 待つ間だけ進む時計（sleep で進める）
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
}
const withKey = async (fn: () => Promise<void>) => {
  process.env.BUFFER_API_KEY = "test-key";
  try { await fn(); } finally { delete process.env.BUFFER_API_KEY; }
};
const noSleep = async () => {};
const sent = (n = "1234567890123") => ({ id: "bp1", status: "sent", externalLink: `https://twitter.com/lab/status/${n}`, error: null });
// X の API の代わり。呼ばれたかを数える
const xApi = () => {
  let n = 0;
  return { calls: () => n, postX: async () => { n++; return { id: "9", url: "https://x.com/i/web/status/9" }; } };
};

test("Buffer: キーがなければ、これまでどおり X の API で出す（費用 $0.20）", async () => {
  delete process.env.BUFFER_API_KEY;
  let text = "";
  const r = await postX("本文\nhttps://example.com/p", { postX: async (t) => { text = t; return { id: "1", url: "https://x.com/i/web/status/1" }; } });
  assert.deepEqual(r, { url: "https://x.com/i/web/status/1", costUsd: 0.2, via: "x-api" });
  assert.equal(text, "本文\nhttps://example.com/p");
});

test("Buffer: X のチャンネルに今すぐ出し、出たら X の投稿のURLを、ほかの X の投稿と同じ形にそろえて返す（費用 0）", async () => {
  await withKey(async () => {
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "sending", externalLink: null, error: null }, sent()] });
    const x = xApi();
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: x.postX, xReady: () => true });
    assert.deepEqual(r, { url: "https://x.com/i/web/status/1234567890123", costUsd: 0, via: "buffer" });
    assert.equal(x.calls(), 0);
    const create = b.calls.find((c) => c.query.includes("createPost"))!;
    assert.deepEqual(create.variables.input, { text: "本文", channelId: "ch-x", schedulingType: "automatic", mode: "shareNow", assets: [], needsApproval: false });
  });
});

test("Buffer: 投稿を送る前の失敗（チャンネルがない・2つある・確かめられない）だけ、X の API で出す", async () => {
  for (const opts of [{ channels: [{ id: "t", service: "threads" }] }, { channels: [{ id: "a", service: "twitter" }, { id: "b", service: "twitter" }] }, { channelsFail: true }]) {
    await withKey(async () => {
      const b = fakeBuffer(opts);
      const x = xApi();
      const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: x.postX, xReady: () => true });
      assert.equal(r.via, "x-api");
      assert.equal(r.costUsd, 0.2);
      assert.match(r.note ?? "", /Buffer に送る前に失敗したため、X の API で出しました/);
      assert.equal(x.calls(), 1);
      assert.ok(!b.calls.some((c) => c.query.includes("createPost")));
    });
  }
  await withKey(async () => {
    // X の API のキーもなければ、エラー
    const b = fakeBuffer({ channels: [] });
    await assert.rejects(postX("本文", { fetch: b.f, sleep: noSleep, xReady: () => false }), /X のチャンネルがつながっていません.*出し直せませんでした/);
  });
});

test("Buffer: はっきり断られたと分かるとき（断ったエラーの種類・実行前の入力の誤り）は、出せなかったとしてエラーにし、X の API では出さない", async () => {
  for (const create of [
    { body: { data: { createPost: { __typename: "LimitReachedError", message: "上限" } } } },
    { status: 400, body: { errors: [{ message: "Variable \"$input\" got invalid value" }] } },
  ]) {
    await withKey(async () => {
      const b = fakeBuffer({ create });
      const x = xApi();
      await assert.rejects(postX("本文", { fetch: b.f, sleep: noSleep, postX: x.postX, xReady: () => true }), /Buffer が投稿を受け付けませんでした/);
      assert.equal(x.calls(), 0);
    });
  }
});

test("Buffer: 送ったあとに出たかが分からないとき（通信が切れた・500・成功なのに番号がない・どこまで進んだか分からないエラー）は、出したもの（要確認）として扱い、X の API では出さない", async () => {
  for (const create of [
    "throw" as const,
    { status: 500, body: { errors: [{ message: "internal" }] } },
    { body: { data: { createPost: { __typename: "PostActionSuccess", post: null } } } },
    { body: { data: { createPost: null } } },
    { body: { data: { createPost: { __typename: "UnexpectedError", message: "x" } } } },
  ]) {
    await withKey(async () => {
      const b = fakeBuffer({ create });
      const x = xApi();
      const r = await postX("本文", { fetch: b.f, sleep: noSleep, postX: x.postX, xReady: () => true });
      assert.equal(x.calls(), 0, JSON.stringify(create));
      assert.equal(r.url, null);
      assert.equal(r.via, "buffer");
      assert.equal(r.costUsd, 0);
      assert.match(r.note ?? "", /出たかが分かりませんでした.*X の API では出し直していません/);
    });
  }
  await withKey(async () => {
    // 成功の返事に番号があれば、エラーの印が一緒に付いていても、出たかを読みに行く
    const b = fakeBuffer({ create: { body: { data: { createPost: { __typename: "PostActionSuccess", post: { id: "bp1" } } }, errors: [{ message: "partial" }] } }, reads: [sent()] });
    const r = await postX("本文", { fetch: b.f, sleep: noSleep, xReady: () => true });
    assert.equal(r.url, "https://x.com/i/web/status/1234567890123");
  });
});

test("Buffer: 受け付けたあとの失敗・時間切れでは、X の API で出し直さない。待つのは受け付けた時から期限ちょうどまで", async () => {
  await withKey(async () => {
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "error", externalLink: null, error: { message: "duplicate" } }] });
    const x = xApi();
    await assert.rejects(postX("本文", { fetch: b.f, sleep: noSleep, postX: x.postX, xReady: () => true }), /Buffer から X への投稿に失敗しました: duplicate/);
    assert.equal(x.calls(), 0);
  });
  await withKey(async () => {
    const b = fakeBuffer({ reads: [{ id: "bp1", status: "sending", externalLink: null, error: null }] });
    const c = clock();
    const start = c.now();
    const x = xApi();
    const r = await postX("本文", { fetch: b.f, sleep: c.sleep, now: c.now, waitMs: 10_000, pollMs: 3_000, postX: x.postX, xReady: () => true });
    assert.equal(r.url, null);
    assert.match(r.note ?? "", /X の投稿のURLが返ってきませんでした（Buffer の投稿 bp1/);
    assert.equal(x.calls(), 0);
    assert.equal(c.now() - start, 10_000);
  });
  await withKey(async () => {
    // 読んでいる間に期限を過ぎたら、そのあと「出た」が返ってきても使わない（PR #336 の ai-review の指摘）
    const c = clock();
    const b = fakeBuffer({ reads: [sent()], onRead: () => c.advance(20_000) });
    const r = await postX("本文", { fetch: b.f, sleep: c.sleep, now: c.now, waitMs: 10_000, pollMs: 3_000, xReady: () => true });
    assert.equal(r.url, null);
  });
});

test("Buffer: X のアカウントは投稿のたびに確かめる（あとで2つ目をつないだら、Buffer では出さない。PR #336 の ai-review の指摘）", async () => {
  await withKey(async () => {
    const one = fakeBuffer({ reads: [sent()] });
    assert.equal((await postX("本文", { fetch: one.f, sleep: noSleep, xReady: () => true })).via, "buffer");
    const two = fakeBuffer({ channels: [{ id: "a", service: "twitter" }, { id: "b", service: "twitter" }] });
    const r = await postX("本文", { fetch: two.f, sleep: noSleep, postX: xApi().postX, xReady: () => true });
    assert.equal(r.via, "x-api");
    assert.match(r.note ?? "", /X のチャンネルが2つつながっていて/);
  });
});

test("Buffer: X の投稿のURLの形をそろえる", () => {
  assert.equal(normalizeXLink("https://twitter.com/lab/status/1234567890"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://x.com/lab/status/1234567890?s=20"), "https://x.com/i/web/status/1234567890");
  assert.equal(normalizeXLink("https://example.com/other"), "https://example.com/other");
});
