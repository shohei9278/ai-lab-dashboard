import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { db, saveSettings } from "../src/lib/db";
import { playVideoPath } from "../src/lib/playVideo";
import { postX } from "../src/lib/bufferPost";
import { fillBufferLinks } from "../src/lib/postReactions";
import { postVideoPromo, recentAutoPosts } from "../src/lib/sns";

// Buffer で出して90秒で X の URL が返らなかった投稿も、Buffer の投稿の番号を残して回数に数え、あとで URL を埋める（提案箱 #172）
const withKey = async (fn: () => Promise<void>) => {
  process.env.BUFFER_API_KEY = "test-key";
  try { await fn(); } finally { delete process.env.BUFFER_API_KEY; }
};
type Call = { query: string; variables: Record<string, unknown> };
// read: 投稿の状態を読んだときの返事（sending のままなら URL は返らない）
function fakeBuffer(read: () => unknown) {
  const calls: Call[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const f = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Call;
    calls.push(body);
    if (body.query.includes("organizations")) return json({ data: { account: { organizations: [{ id: "org1" }] } } });
    if (body.query.includes("channels")) return json({ data: { channels: [{ id: "ch-x", service: "twitter", isQueuePaused: false }] } });
    if (body.query.includes("createPost")) return json({ data: { createPost: { __typename: "PostActionSuccess", post: { id: "bp-late" } } } });
    return json({ data: { post: read() } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const sending = () => ({ id: "bp-late", status: "sending", externalLink: null, error: null });
const sent = () => ({ id: "bp-late", status: "sent", externalLink: "https://twitter.com/lab/status/55555555555", error: null });

test("Buffer: 時間までに URL が返らなかったら、Buffer の投稿の番号を返す", async () => {
  await withKey(async () => {
    let t = 0;
    const r = await postX("本文", { fetch: fakeBuffer(sending).f, now: () => t, sleep: async (ms) => { t += ms; }, waitMs: 6_000, pollMs: 3_000 });
    assert.equal(r.url, null);
    assert.equal(r.bufferId, "bp-late");
  });
});

const LP = JSON.stringify({ headline: "石を割って中身を見る", subheadline: "s", features: [], cta: "c" });
const addProject = (title: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, lp) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?, ?)")
  .run(title, `v${Date.now()}${Math.random()}`.replace(".", ""), LP).lastInsertRowid);
const addVideo = (pid: number) => {
  const name = `play-${pid}-1.mp4`;
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', '石を割ると、中から鉱物が出てきます', '{}', 1)").run(pid, name);
  const at = playVideoPath(name)!;
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, "mp4");
};

test("URL が返らなかった投稿: 番号を残して回数に数え、あとで読み直して URL を埋める（7日を過ぎたら読まない）", async () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  await withKey(async () => {
    const before = recentAutoPosts("x").n;
    const pid = addProject("石割り（URLが遅い）");
    addVideo(pid);
    const r = await postVideoPromo(pid, { fetch: fakeBuffer(sending).f, sleep: async () => {}, waitMs: 0 });
    assert.ok(r);
    // 呼ぶ側は行の番号で切り口の型を付けられる（URL は専用リンク）
    assert.match(r.url, /^https:\/\/example\.com\//);
    const row = () => db().prepare("SELECT post_url, buffer_post_id FROM sns_posts WHERE id = ?").get(r.id) as { post_url: string | null; buffer_post_id: string | null };
    assert.deepEqual(row(), { post_url: null, buffer_post_id: "bp-late" });
    assert.equal(recentAutoPosts("x").n, before + 1);
    // 運営者が手で出したことにした下書き（URL も番号もない）は、これまでどおり数えない
    db().prepare("INSERT INTO sns_posts (project_id, code, text, author, status, platform, posted_at) VALUES (?, 'hand172', '手で出した', 'ai', 'posted', 'x', datetime('now'))").run(pid);
    assert.equal(recentAutoPosts("x").n, before + 1);

    // 7日より前の投稿は読まない
    const old = Number(db().prepare("INSERT INTO sns_posts (project_id, code, text, author, status, platform, posted_at, buffer_post_id) VALUES (?, 'old172', '古い', 'ai', 'posted', 'x', datetime('now', '-8 days'), 'bp-old')").run(pid).lastInsertRowid);
    // まだ送れていなければ、空のまま
    const wait = fakeBuffer(sending);
    assert.equal(await fillBufferLinks(wait.f), 0);
    assert.deepEqual(row(), { post_url: null, buffer_post_id: "bp-late" });
    assert.ok(!wait.calls.some((c) => c.variables.id === "bp-old"));
    // 送れていれば、ほかの X の投稿と同じ形の URL を入れる
    assert.equal(await fillBufferLinks(fakeBuffer(sent).f), 1);
    assert.equal(row().post_url, "https://x.com/i/web/status/55555555555");
    assert.equal((db().prepare("SELECT post_url FROM sns_posts WHERE id = ?").get(old) as { post_url: string | null }).post_url, null);
    // 埋めたあとは読みに行かない
    const again = fakeBuffer(sent);
    assert.equal(await fillBufferLinks(again.f), 0);
    assert.ok(!again.calls.some((c) => c.variables.id === "bp-late"));
  });
});

test("URL の読み直し: 1回に使う時間に上限があり、残りは次の回に、前に読めなかった投稿から読む", async () => {
  await withKey(async () => {
    const pid = addProject("石割り（読み直しの時間）");
    const add = (bid: string) => Number(db().prepare("INSERT INTO sns_posts (project_id, code, text, author, status, platform, posted_at, buffer_post_id) VALUES (?, ?, 'x', 'ai', 'posted', 'x', datetime('now'), ?)").run(pid, `c-${bid}`, bid).lastInsertRowid);
    add("bp-a"); add("bp-b"); add("bp-c");
    // Buffer が応えず、1回の問い合わせに20秒かかる
    let t = 0;
    const slow = () => {
      const read: string[] = [];
      const f = (async (_url: string, init: { body: string }) => {
        t += 20_000;
        read.push((JSON.parse(init.body) as Call).variables.id as string);
        return new Response(JSON.stringify({ data: { post: { status: "sending", externalLink: null, error: null } } }), { status: 200 });
      }) as unknown as typeof fetch;
      return { f, read };
    };
    const first = slow();
    assert.equal(await fillBufferLinks(first.f, { budgetMs: 30_000, now: () => t }), 0);
    assert.deepEqual(first.read, ["bp-a", "bp-b"]);
    // 次の回は、まだ読んでいない投稿から
    const second = slow();
    await fillBufferLinks(second.f, { budgetMs: 30_000, now: () => t });
    assert.deepEqual(second.read, ["bp-c", "bp-a"]);
    // 送れていれば埋まる（時間内に読めた分だけ）
    const done = fakeBuffer(sent);
    assert.equal(await fillBufferLinks(done.f, { budgetMs: 30_000, now: () => t }), 3);
  });
});
