import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { db, saveSettings } from "../src/lib/db";
import { playVideoPath } from "../src/lib/playVideo";
import { addPost, postVideoPromo } from "../src/lib/sns";
import { VIDEO_URL_TTL_SEC, signedVideoUrl, videoSigOk } from "../src/lib/videoUrl";

// 動画付きの宣伝を、Buffer で X に自動で出す（12/6 に運営者が決めた）
const withKey = async (fn: () => Promise<void>) => {
  process.env.BUFFER_API_KEY = "test-key";
  try { await fn(); } finally { delete process.env.BUFFER_API_KEY; }
};

test("動画の URL: Buffer のキーから作った署名と15分の期限が正しいときだけ通す", async () => {
  delete process.env.BUFFER_API_KEY;
  assert.equal(signedVideoUrl("p1-v1.mp4"), null);
  assert.equal(videoSigOk("p1-v1.mp4", "1", "x"), false);
  await withKey(async () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    const url = new URL(signedVideoUrl("p1-v1.mp4", now)!);
    assert.match(url.pathname, /^\/api\/videos\/p1-v1\.mp4$/);
    const exp = url.searchParams.get("exp");
    const sig = url.searchParams.get("sig");
    assert.equal(Number(exp), now / 1000 + VIDEO_URL_TTL_SEC);
    assert.equal(videoSigOk("p1-v1.mp4", exp, sig, now), true);
    // 期限を過ぎた・別のファイル・書き換えた署名・期限を延ばした・キーが変わった は通さない
    assert.equal(videoSigOk("p1-v1.mp4", exp, sig, now + (VIDEO_URL_TTL_SEC + 1) * 1000), false);
    // 期限の時刻ちょうどは通さず、その直前は通す（PR #337 の ai-review の指摘）
    assert.equal(videoSigOk("p1-v1.mp4", exp, sig, Number(exp) * 1000), false);
    assert.equal(videoSigOk("p1-v1.mp4", exp, sig, Number(exp) * 1000 - 1), true);
    assert.equal(videoSigOk("p2-v1.mp4", exp, sig, now), false);
    assert.equal(videoSigOk("p1-v1.mp4", exp, `${sig}x`, now), false);
    assert.equal(videoSigOk("p1-v1.mp4", String(Number(exp) + 60), sig, now), false);
    assert.equal(videoSigOk("p1-v1.mp4", String(Number(exp) + 10_000), sig, now), false);
    process.env.BUFFER_API_KEY = "other-key";
    assert.equal(videoSigOk("p1-v1.mp4", exp, sig, now), false);
  });
});

type Call = { query: string; variables: Record<string, unknown> };
function fakeBuffer(opts: { reject?: boolean } = {}) {
  const calls: Call[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const f = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Call;
    calls.push(body);
    if (body.query.includes("organizations")) return json({ data: { account: { organizations: [{ id: "org1" }] } } });
    if (body.query.includes("channels")) return json({ data: { channels: [{ id: "ch-x", service: "twitter", isQueuePaused: false }] } });
    if (body.query.includes("createPost")) {
      return json({ data: { createPost: opts.reject ? { __typename: "InvalidInputError", message: "video too long" } : { __typename: "PostActionSuccess", post: { id: "bp1" } } } });
    }
    return json({ data: { post: { id: "bp1", status: "sent", externalLink: "https://twitter.com/lab/status/98765432101", error: null } } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const LP = JSON.stringify({ headline: "石を割って中身を見る", subheadline: "s", features: [], cta: "c" });
const addProject = (title: string) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, lp) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?, ?)")
    .run(title, `v${Date.now()}${Math.random()}`.replace(".", ""), LP).lastInsertRowid);
  return id;
};
// 動画の記録と、ファイル（中身は何でもよい）を作る。file: false ならファイルは作らない
const addVideo = (pid: number, ok: number, caption = "石を割ると、中から鉱物が出てきます #個人開発", file = true) => {
  const name = `play-${pid}-${ok}.mp4`;
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', ?, '{}', ?)").run(pid, name, caption, ok);
  const at = playVideoPath(name)!;
  if (file) { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, "mp4"); }
  else fs.rmSync(at, { force: true });
};
const posts = (pid: number) => db().prepare("SELECT status, post_url, angle, author FROM sns_posts WHERE project_id = ?").all(pid) as { status: string; post_url: string | null; angle: string; author: string }[];

test("動画付きの宣伝: 確かめを通った動画の投稿文の案と専用リンクで、動画を付けて Buffer で出し、出した投稿を記録する（費用 0）", async () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  await withKey(async () => {
    const pid = addProject("石割りガチャ");
    addVideo(pid, 0, "落ちた動画の文");
    addVideo(pid, 1);
    const b = fakeBuffer();
    const r = await postVideoPromo(pid, { fetch: b.f, sleep: async () => {} });
    assert.ok(r);
    assert.equal(r.url, "https://x.com/i/web/status/98765432101");
    const input = b.calls.find((c) => c.query.includes("createPost"))!.variables.input as { text: string; assets: { video: { url: string } }[] };
    // 本文 → 空行 → リンク → 空行 → ハッシュタグ（ハッシュタグとリンクを離す。12/14 に運営者が決めた。postCompose.ts）
    assert.match(input.text, /^石を割ると、中から鉱物が出てきます\n\nhttps:\/\/example\.com\/[^\n]+\?s=[^\n]+\n\n#個人開発$/);
    const v = new URL(input.assets[0].video.url);
    assert.match(v.pathname, new RegExp(`/api/videos/play-${pid}-1\\.mp4$`));
    assert.equal(videoSigOk(`play-${pid}-1.mp4`, v.searchParams.get("exp"), v.searchParams.get("sig")), true);
    assert.deepEqual(posts(pid), [{ status: "posted", post_url: "https://x.com/i/web/status/98765432101", angle: "遊ぶ様子の動画", author: "ai" }]);
    const cost = db().prepare("SELECT cost_usd FROM ai_calls WHERE project_id = ? AND purpose = 'Xへの自動投稿（動画付き）'").get(pid) as { cost_usd: number };
    assert.equal(cost.cost_usd, 0);
  });
});

test("動画付きの宣伝: 出せないとき（キーがない・確かめを通った動画がない・Buffer が断った・長すぎる）は null にして、下書きを残さない", async () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  const pid = addProject("のびろ、お餅");
  addVideo(pid, 1);
  delete process.env.BUFFER_API_KEY;
  assert.equal(await postVideoPromo(pid, { fetch: fakeBuffer().f }), null);
  await withKey(async () => {
    const none = addProject("動画なし");
    addVideo(none, 0);
    assert.equal(await postVideoPromo(none, { fetch: fakeBuffer().f }), null);
    // Buffer が断ったら、下書きを消して null（呼ぶ側が運営者に頼む）。X の API で文だけを出さない
    let xCalled = false;
    assert.equal(await postVideoPromo(pid, { fetch: fakeBuffer({ reject: true }).f, sleep: async () => {}, postX: async () => { xCalled = true; return { id: "", url: "" }; }, xReady: () => true }), null);
    assert.equal(xCalled, false);
    assert.deepEqual(posts(pid), []);
    // 動画の記録はあるが、ファイルが消えている（PR #337 の ai-review の指摘）
    const gone = addProject("ファイルなし");
    addVideo(gone, 1, undefined, false);
    const g = fakeBuffer();
    assert.equal(await postVideoPromo(gone, { fetch: g.f }), null);
    assert.ok(!g.calls.some((c) => c.query.includes("createPost")));
    assert.deepEqual(posts(gone), []);
    // 投稿文の案が長すぎる
    const long = addProject("長い");
    addVideo(long, 1, "あ".repeat(200));
    const b = fakeBuffer();
    assert.equal(await postVideoPromo(long, { fetch: b.f }), null);
    assert.ok(!b.calls.some((c) => c.query.includes("createPost")));
    assert.deepEqual(posts(long), []);
  });
});

test("動画付きの宣伝: 出した時刻は、送れた時刻にする（送る前に付けた時刻のままにしない。PR #425 の協議の指摘）", async () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  await withKey(async () => {
    const pid = addProject("出した時刻");
    addVideo(pid, 1);
    const b = fakeBuffer();
    const f = (async (...a: Parameters<typeof b.f>) => {
      db().prepare("UPDATE sns_posts SET posted_at = '2000-01-01 00:00:00' WHERE project_id = ?").run(pid);
      return b.f(...a);
    }) as typeof b.f;
    assert.ok(await postVideoPromo(pid, { fetch: f, sleep: async () => {} }));
    const at = db().prepare("SELECT posted_at FROM sns_posts WHERE project_id = ?").pluck().get(pid) as string;
    assert.ok(at > "2026-01-01", at);
  });
});

// 12/20 から、動画付きの投稿の文をそのたびに書き直す（#86 は同じ文で5回出していて、どの文が効くのかを比べられなかった）
test("動画付きの宣伝の文: 切り口があるとき・投稿文の案をもう出したときは書き直し、初めてで切り口もなければ投稿文の案のまま。書けなければ案に戻す", async () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  await withKey(async () => {
    const pid = addProject("石割りガチャ（書き直し）");
    addVideo(pid, 1);
    const calls: { angle: string | undefined; past: string[] }[] = [];
    const write = async (_p: unknown, _v: unknown, angle: string | undefined, past: string[]) => {
      calls.push({ angle, past });
      return { text: `書き直した文${calls.length}`, angle: "数字で始める" };
    };
    const sent = () => db().prepare("SELECT text, angle FROM sns_posts WHERE project_id = ? AND status = 'posted' ORDER BY id").all(pid) as { text: string; angle: string }[];
    // 初めてで切り口もない: 投稿文の案のまま（AI を呼ばない）
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write }));
    assert.equal(calls.length, 0);
    assert.match(sent()[0].text, /^石を割ると、中から鉱物が出てきます/);
    // 投稿文の案をもう出した: 書き直す（前に出した文を渡す）
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write }));
    assert.equal(calls.length, 1);
    assert.match(calls[0].past[0], /^石を割ると/);
    assert.deepEqual(sent()[1], { text: "書き直した文1", angle: "数字で始める" });
    // 切り口がある: 切り口を渡して書き直す
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write, angle: "問いかけで始める" }));
    assert.equal(calls[1].angle, "問いかけで始める");
    // 書けない（null・失敗）ときは、投稿文の案に戻す
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write: async () => null, angle: "あるある" }));
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write: async () => { throw new Error("AI の失敗"); }, angle: "あるある" }));
    const last = sent().slice(-2);
    for (const r of last) assert.deepEqual([r.text.startsWith("石を割ると"), r.angle], [true, "遊ぶ様子の動画"]);
    // 書き直した文が長すぎるときも、投稿文の案に戻して出す（PR #503 の ai-review の指摘）
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write: async () => ({ text: "長".repeat(300), angle: "長すぎ" }), angle: "あるある" }));
    assert.deepEqual([sent().at(-1)!.text.startsWith("石を割ると"), sent().at(-1)!.angle], [true, "遊ぶ様子の動画"]);
    assert.equal((db().prepare("SELECT COUNT(*) FROM sns_posts WHERE project_id = ? AND angle = '長すぎ'").pluck().get(pid) as number), 0);
    // 投稿文の案を出したのが直近8件より前でも、もう出したとみなして書き直す（PR #503 の ai-review の指摘）
    for (let i = 0; i < 9; i++) db().prepare("UPDATE sns_posts SET status = 'posted' WHERE id = ?").run(addPost(pid, `ほかの文${i}`, "ai", "ほか", "x"));
    const before = calls.length;
    assert.ok(await postVideoPromo(pid, { fetch: fakeBuffer().f, sleep: async () => {}, write }));
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)!.past.length, 8);
  });
});
