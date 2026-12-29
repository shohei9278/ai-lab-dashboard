import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { GameRefLater, GAME_REF_RECHECK_PER_RUN, GAME_REF_RECHECK_TRIES, addGameRefImages, captureGameRef, deleteGameRef, gameRefShotPath, gameRefShotServable, gameRefShots, listGameRefs, normalizeGameRefUrl, parseGameRefTagging, pickTweetVideo, processGameRefQueue, queueGameRefUrls, recheckGameRef, shownGameRefIds, sweepGameRefs, tweetIdOf, type GameRef, type GameRefTagging } from "../src/lib/gameRefs";

// ゲームの見本の棚（docs/design-game-refs.md）

// テストでは、外へ読みに行く取り込みの順番待ちを動かさない（動いている印を立てておく）
const g = globalThis as unknown as { __aiLabGameRefQueue?: boolean };
const reset = () => {
  g.__aiLabGameRefQueue = true;
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["game_refs", "viral_posts", "play_videos", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
// 1×1 の PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const row = (id: number) => db().prepare("SELECT * FROM game_refs WHERE id = ?").get(id) as GameRef;
const tagging: GameRefTagging = { useless: false, title: "豆腐をよける", tags: { fun: "look", subject: "料理", camera: "正面の低い目線", light: "暖色の照明", color: "黒地に暖色", text: "大きな数字", effect: "スロー" }, note: "主役の豆腐が画面の6割を占め、光が質感を出している", scores: { texture: 3, full: 3 } };

test("ゲームの見本: X の投稿の URL は形をそろえて、同じ投稿を2回入れない。https 以外は受け付けない", () => {
  reset();
  assert.equal(tweetIdOf("https://x.com/kumao/status/2134263092511183245?s=46"), "2134263092511183245");
  assert.equal(tweetIdOf("https://twitter.com/a/status/12345678"), "12345678");
  assert.equal(tweetIdOf("https://zangeki-tofu.kumao.app"), null);
  assert.equal(normalizeGameRefUrl("https://twitter.com/kumao/status/2134263092511183245?s=46"), "https://x.com/i/status/2134263092511183245");
  assert.equal(queueGameRefUrls(["https://x.com/kumao/status/2134263092511183245", "https://twitter.com/other/status/2134263092511183245", "http://example.com", "ふつうの文", "https://zangeki-tofu.kumao.app"]), 2);
  assert.deepEqual(listGameRefs().map((r) => [r.source, r.url, r.status]).sort(), [["manual", "https://x.com/i/status/2134263092511183245", "queued"], ["manual", "https://zangeki-tofu.kumao.app", "queued"]]);
});

test("ゲームの見本: 見回りで、話題の投稿のうちゲームの公開の投稿（作り込みの段階は問わない）と、自分たちの当たり（動画があるもの）を入れる", () => {
  reset();
  const post = (tweet: string, kind: { type: string; aim: string; polish?: string }, likes: number) => db().prepare("INSERT INTO viral_posts (tweet_id, url, status, likes, analysis) VALUES (?, ?, 'ok', ?, ?)").run(tweet, `https://x.com/i/status/${tweet}`, likes, JSON.stringify({ genre: "g", ...kind }));
  const game = { type: "launch", aim: "spread" };
  post("1001", game, 100);
  post("1002", { type: "launch", aim: "useful", polish: "high" }, 9999);
  post("1003", { ...game, polish: "low" }, 50);
  // 取り込んでから60日より前の投稿も入れる（前は直近60日だけだった。PR #516 の ai-review の指摘）
  db().prepare("UPDATE viral_posts SET at = datetime('now', '-90 days') WHERE tweet_id = '1003'").run();
  post("1004", game, 10);
  post("1005", { type: "share", aim: "spread", polish: "high" }, 8888);
  const project = (title: string, hit: number, stage = "live") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, spread_hit, public_version) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'spread', ?, 2)").run(title, stage, hit).lastInsertRowid);
  const hit = project("捕手", 1);
  const hitNoVideo = project("三塁手", 1);
  project("外れ", 0);
  const file = `play-${hit}-1.mp4`;
  fs.writeFileSync(path.join(dataDir("videos"), file), "x");
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 2, ?, 'h', 'c', '{}', 1)").run(hit, file);
  // 話題の投稿は、ゲームの公開の投稿だけを、いいねの多い順に1回で2件まで（役に立つツールの投稿・紹介の投稿は入れない。作り込みの段階は問わない）。当たりは、動画のあるものだけ
  assert.equal(sweepGameRefs(), 3);
  const refs = listGameRefs();
  assert.deepEqual(refs.filter((r) => r.source === "viral").map((r) => r.url).sort(), ["https://x.com/i/status/1001", "https://x.com/i/status/1003"]);
  assert.deepEqual(refs.filter((r) => r.source === "own").map((r) => [r.project_id, r.version, r.title]), [[hit, 2, "捕手"]]);
  assert.ok(!refs.some((r) => r.project_id === hitNoVideo));
  // 待ちが残っている間は、伸びた投稿を足さない。同じ当たりの同じ版も、もう入れない
  assert.equal(sweepGameRefs(), 0);
  db().prepare("UPDATE game_refs SET status = 'ok'").run();
  assert.equal(sweepGameRefs(), 1);
  // 公開中の版の動画がなくても、前の版の動画があれば、その版で入れる
  const oldFile = `play-${hitNoVideo}-9.mp4`;
  fs.writeFileSync(path.join(dataDir("videos"), oldFile), "x");
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(hitNoVideo, oldFile);
  db().prepare("UPDATE game_refs SET status = 'ok'").run();
  sweepGameRefs();
  assert.deepEqual(listGameRefs().filter((r) => r.project_id === hitNoVideo).map((r) => [r.source, r.version]), [["own", 1]]);
  // 同じ前の版を2回入れない
  db().prepare("UPDATE game_refs SET status = 'ok'").run();
  sweepGameRefs();
  assert.equal(listGameRefs().filter((r) => r.project_id === hitNoVideo).length, 1);
  fs.rmSync(path.join(dataDir("videos"), oldFile), { force: true });
  fs.rmSync(path.join(dataDir("videos"), file), { force: true });
});

test("ゲームの見本: 送った X の投稿の画像を取ってタグを付ける。ゲームの画面でなければ見本にしない。消すと画像も消える", async () => {
  reset();
  queueGameRefUrls(["https://x.com/kumao/status/2134263092511183245"]);
  const r = listGameRefs()[0];
  const get = async (u: string) => u.startsWith("https://api.fxtwitter.com/")
    ? new Response(JSON.stringify({ tweet: { text: "新作「斬撃豆腐」 https://t.co/x", media: { photos: [{ url: "https://pbs.twimg.com/media/a.png" }], videos: [{ thumbnail_url: "https://pbs.twimg.com/v/b.png" }, { thumbnail_url: "https://evil.example/c.png" }] } } }), { status: 200 })
    : new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  const seen: number[] = [];
  await captureGameRef(r, { get, tag: async (_r, images) => { seen.push(images.length); return tagging; } });
  const done = row(r.id);
  assert.equal(done.status, "ok");
  assert.equal(seen[0], 2, "pbs.twimg.com の画像だけを取る");
  assert.deepEqual(gameRefShots(done), [`g-${r.id}-0.png`, `g-${r.id}-1.png`]);
  assert.equal(done.title, "新作「斬撃豆腐」");
  assert.deepEqual(JSON.parse(done.tags!), tagging.tags);
  assert.deepEqual(JSON.parse(done.scores!), { texture: 3, full: 3 });
  // ゲームの画面が映っていない
  const id2 = addGameRefImages([{ type: "image/png", body: PNG }], "告知の画像");
  await captureGameRef(row(id2), { tag: async () => ({ ...tagging, useless: true }) });
  assert.equal(row(id2).status, "error");
  assert.match(row(id2).error ?? "", /見本にならない/);
  // 消すと、画像も消え、一覧から外れ、画像も配らない。行は消した印として残し、運営者が送り直せば取り込み直す
  const shot = gameRefShotPath(`g-${r.id}-0.png`)!;
  assert.ok(gameRefShotServable(`g-${r.id}-0.png`));
  deleteGameRef(r.id);
  assert.equal(fs.existsSync(shot), false);
  assert.equal(row(r.id).status, "deleted");
  assert.equal(row(r.id).shots, null);
  assert.ok(!listGameRefs().some((x) => x.id === r.id));
  assert.equal(queueGameRefUrls(["https://x.com/kumao/status/2134263092511183245"]), 1);
  assert.equal(row(r.id).status, "queued");
});

test("ゲームの見本: 自動で入った見本を消したら、見回りで入れ直さない。送った投稿と同じ投稿は、自動の枠を使わない。取り込み中に消されたら画像を書かない（PR #515 の ai-review の指摘）", async () => {
  reset();
  const post = (tweet: string, likes: number) => db().prepare("INSERT INTO viral_posts (tweet_id, url, status, likes, analysis) VALUES (?, ?, 'ok', ?, ?)").run(tweet, `https://x.com/i/status/${tweet}`, likes, JSON.stringify({ genre: "g", type: "launch", aim: "spread" }));
  post("2000000001", 300);
  post("2000000002", 200);
  post("2000000003", 100);
  // いちばん上の投稿は、運営者が先に送っていた（自動では入れず、枠は2位と3位に使う）
  queueGameRefUrls(["https://x.com/someone/status/2000000001"]);
  db().prepare("UPDATE game_refs SET status = 'ok'").run();
  assert.equal(sweepGameRefs(), 2);
  const auto = listGameRefs().filter((x) => x.source === "viral");
  assert.deepEqual(auto.map((x) => x.url).sort(), ["https://x.com/i/status/2000000002", "https://x.com/i/status/2000000003"]);
  // 自動で入った見本を消すと、次の見回りでも戻らない
  for (const a of auto) deleteGameRef(a.id);
  assert.equal(sweepGameRefs(), 0);
  assert.equal(listGameRefs().filter((x) => x.source === "viral").length, 0);
  // 取り込み中に消されたら、画像を書かない
  queueGameRefUrls(["https://x.com/x/status/3000000001"]);
  const q = listGameRefs().find((x) => x.url === "https://x.com/i/status/3000000001")!;
  const get = async (u: string) => {
    if (u.startsWith("https://api.fxtwitter.com/")) {
      deleteGameRef(q.id);
      return new Response(JSON.stringify({ tweet: { text: "t", media: { photos: [{ url: "https://pbs.twimg.com/media/a.png" }] } } }), { status: 200 });
    }
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  };
  await captureGameRef(q, { get, tag: async () => tagging });
  assert.equal(row(q.id).status, "deleted");
  assert.equal(fs.existsSync(path.join(dataDir("game-refs"), `g-${q.id}-0.png`)), false);
});

test("ゲームの見本: 送れる画像は JPEG・PNG だけ。タグの答えは形を確かめ、点は0〜3の整数だけを残す", () => {
  reset();
  // 種類は中身の先頭で見る（PNG と名乗った GIF も断る）
  assert.throws(() => addGameRefImages([{ type: "image/png", body: Buffer.from("GIF89a") }]), /JPEG か PNG/);
  assert.throws(() => addGameRefImages([{ type: "image/png", body: PNG }, { type: "image/png", body: Buffer.from("not an image") }]), /JPEG か PNG/);
  assert.throws(() => addGameRefImages([{ type: "image/png", body: Buffer.alloc(0) }]), /JPEG か PNG/);
  const id = addGameRefImages([1, 2, 3, 4, 5].map(() => ({ type: "image/png", body: PNG })), "  見本  ");
  assert.equal(gameRefShots(row(id)).length, 4);
  assert.equal(row(id).title, "見本");
  assert.equal(gameRefShotPath("../etc/passwd"), null);
  assert.equal(parseGameRefTagging({ note: "" }), null);
  assert.equal(parseGameRefTagging({ useless: true, title: "x" })?.useless, true);
  const t = parseGameRefTagging({ note: "良い", fun: "nope", scores: { texture: 3, full: 4, quiet: 1.5, climax: "2", world: null, scenes: "", response: true } })!;
  assert.equal(t.tags.fun, null);
  assert.deepEqual(t.scores, { texture: 3, climax: 2 }, "null・空・真偽は付けていないものとして扱う");
  deleteGameRef(id);
});

test("ゲームの見本: 自分たちの当たりは、遊ぶ様子の動画から上下の帯を除いたコマを4枚取り出す（ffmpeg があるときだけ）", async (t) => {
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  reset();
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, spread_hit, public_version) VALUES ('捕手', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 3)").run().lastInsertRowid);
  const file = `play-${id}-2.mp4`;
  const video = path.join(dataDir("videos"), file);
  assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=30:duration=4", "-pix_fmt", "yuv420p", video]).status, 0);
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 3, ?, 'h', 'c', '{}', 1)").run(id, file);
  try {
    sweepGameRefs();
    const r = listGameRefs().find((x) => x.source === "own")!;
    let sizes: number[] = [];
    await captureGameRef(r, { tag: async (_r, images) => { sizes = images.map((x) => x.body.length); return tagging; } });
    assert.equal(row(r.id).status, "ok");
    assert.equal(sizes.length, 4);
    assert.ok(sizes.every((n) => n > 1000));
    deleteGameRef(r.id);
  } finally {
    fs.rmSync(video, { force: true });
  }
});

test("ゲームの見本: X の動画は、720p ほどの mp4 を選ぶ（video.twimg.com のものだけ。再生リストは取らない）", () => {
  const v = (variants: unknown[], url = "https://video.twimg.com/a/vi.mp4") => ({ url, variants });
  const mp4 = (bitrate: number, url = `https://video.twimg.com/a/${bitrate}.mp4`) => ({ bitrate, content_type: "video/mp4", url });
  assert.equal(pickTweetVideo(v([{ bitrate: 0, content_type: "application/x-mpegURL", url: "https://video.twimg.com/a/pl/x" }, mp4(256000), mp4(2176000), mp4(10368000)])), "https://video.twimg.com/a/2176000.mp4");
  // 上限より重いものしかない・ビットレートが分からない・画質の一覧がないときは、取らない（写真と表紙を使う。PR #518 の ai-review の指摘）
  assert.equal(pickTweetVideo(v([mp4(10368000), mp4(5000000)])), null);
  assert.equal(pickTweetVideo(v([{ content_type: "video/mp4", url: "https://video.twimg.com/a/x.mp4" }])), null);
  assert.equal(pickTweetVideo(v([])), null);
  assert.equal(pickTweetVideo({ url: "https://video.twimg.com/a/vi.mp4" }), null);
  // ほかの所の URL は取らない
  assert.equal(pickTweetVideo(v([mp4(800000, "https://evil.example/a.mp4")])), null);
  assert.equal(pickTweetVideo({ thumbnail_url: "https://pbs.twimg.com/v/b.png" }), null);
  assert.equal(pickTweetVideo(null), null);
});

// X の動画の投稿の、読み取りの答え（動画は ffmpeg で作った mp4 を返す）
const videoTweet = (mp4: Buffer | null) => async (u: string) => {
  if (u.startsWith("https://api.fxtwitter.com/")) return new Response(JSON.stringify({ tweet: { text: "新作のゲーム", media: { videos: [{ url: "https://video.twimg.com/v/vi.mp4", thumbnail_url: "https://pbs.twimg.com/v/b.png", variants: [{ bitrate: 2176000, content_type: "video/mp4", url: "https://video.twimg.com/v/720.mp4" }] }] } } }), { status: 200 });
  if (u === "https://video.twimg.com/v/720.mp4") return mp4 ? new Response(new Uint8Array(mp4), { status: 200, headers: { "content-type": "video/mp4" } }) : new Response("no", { status: 404 });
  return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
};
const photoTweet = async (u: string) => u.startsWith("https://api.fxtwitter.com/")
  ? new Response(JSON.stringify({ tweet: { text: "t", media: { photos: [{ url: "https://pbs.twimg.com/media/a.png" }] } } }), { status: 200 })
  : new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
const tmpLeft = () => fs.readdirSync(dataDir("game-refs")).filter((f) => f.startsWith("tmp-"));

test("ゲームの見本: X の動画の投稿は、動画からコマを4枚取り出す。動画を取れなければ表紙を使う。取ってきた動画は残さない（ffmpeg があるときだけ）", async (t) => {
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  reset();
  const src = path.join(dataDir("videos"), "x-test.mp4");
  assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=720x1280:rate=30:duration=3", "-pix_fmt", "yuv420p", src]).status, 0);
  const mp4 = fs.readFileSync(src);
  fs.rmSync(src, { force: true });
  queueGameRefUrls(["https://x.com/a/status/4000000001", "https://x.com/a/status/4000000002"]);
  const [a, b] = listGameRefs().sort((x, y) => x.id - y.id);
  let sizes: number[] = [];
  await captureGameRef(a, { get: videoTweet(mp4), tag: async (_r, images) => { sizes = images.map((x) => x.body.length); return tagging; } });
  assert.equal(row(a.id).status, "ok");
  assert.equal(row(a.id).video_frames, 1);
  assert.deepEqual(gameRefShots(row(a.id)), [0, 1, 2, 3].map((i) => `g-${a.id}-${i}.jpg`));
  assert.ok(sizes.length === 4 && sizes.every((n) => n > 1000));
  // 動画を取れないときは、表紙の1枚
  await captureGameRef(b, { get: videoTweet(null), tag: async () => tagging });
  assert.equal(row(b.id).status, "ok");
  assert.equal(row(b.id).video_frames, 0);
  assert.deepEqual(gameRefShots(row(b.id)), [`g-${b.id}-0.png`]);
  assert.deepEqual(tmpLeft(), []);
  deleteGameRef(a.id);
  deleteGameRef(b.id);
});

test("ゲームの見本: 前に入った X の見本は、動画の投稿なら動画のコマで入れ直す。動画のない投稿はAIを呼ばずに印だけ。1回に入れ直す数は決まった数まで（ffmpeg があるときだけ）", async (t) => {
  const { spawnSync } = await import("node:child_process");
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  reset();
  const src = path.join(dataDir("videos"), "x-test2.mp4");
  assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=720x1280:rate=30:duration=3", "-pix_fmt", "yuv420p", src]).status, 0);
  const mp4 = fs.readFileSync(src);
  fs.rmSync(src, { force: true });
  // 動画のコマを取る前に入った見本（表紙の1枚と、写真2枚。video_frames は空）
  const old = (tweet: string, status: "ok" | "error", shots: number, error: string | null = null) => {
    const id = Number(db().prepare("INSERT INTO game_refs (source, url, status, error, title, tags, note) VALUES ('viral', ?, ?, ?, '前の題', '{}', '前のメモ')").run(`https://x.com/i/status/${tweet}`, status, error).lastInsertRowid);
    const files = Array.from({ length: shots }, (_, i) => `g-${id}-${i}.png`);
    for (const f of files) fs.writeFileSync(path.join(dataDir("game-refs"), f), PNG);
    db().prepare("UPDATE game_refs SET shots = ? WHERE id = ?").run(JSON.stringify(files), id);
    return id;
  };
  const v = old("5000000001", "ok", 1);
  const useless = old("5000000002", "error", 1, "見本にならない（ゲームの画面が映っていない）");
  const photo = old("5000000003", "ok", 2);
  const unreadable = old("5000000004", "error", 0, "画像を取れませんでした（読めない投稿・ページ）");
  // 動画の投稿: コマを4枚入れ直し、タグも付け直す。題は前のまま
  await recheckGameRef(row(v), { get: videoTweet(mp4), tag: async () => ({ ...tagging, note: "新しいメモ" }) });
  assert.equal(row(v).status, "ok");
  assert.equal(row(v).video_frames, 1);
  assert.equal(row(v).note, "新しいメモ");
  assert.equal(row(v).title, "前の題");
  // 新しいコマは前の画像と重ならない番号で書き、書き換えたあとで前の表紙を消す
  assert.deepEqual(gameRefShots(row(v)), [1, 2, 3, 4].map((i) => `g-${v}-${i}.jpg`));
  assert.ok(gameRefShots(row(v)).every((f) => gameRefShotServable(f)));
  assert.equal(fs.existsSync(path.join(dataDir("game-refs"), `g-${v}-0.png`)), false, "前の表紙は消す");
  // 表紙では「見本にならない」だった投稿も、コマで見れば棚に入る
  await recheckGameRef(row(useless), { get: videoTweet(mp4), tag: async () => tagging });
  assert.equal(row(useless).status, "ok");
  assert.equal(row(useless).error, null);
  // 動画のない投稿は、AIを呼ばずに印だけ付け、今の見本のまま
  let called = 0;
  const fetched: string[] = [];
  await recheckGameRef(row(photo), { get: (u) => { fetched.push(u); return photoTweet(u); }, tag: async () => { called++; return tagging; } });
  assert.equal(called, 0);
  assert.ok(!fetched.some((u) => u.startsWith("https://pbs.twimg.com/")), "入れ直しでは、写真と表紙を取りに行かない");
  assert.equal(row(photo).video_frames, 0);
  assert.equal(row(photo).note, "前のメモ");
  assert.equal(gameRefShots(row(photo)).length, 2);
  // タグを付けているあいだに消されたら、書かない
  const gone = old("5000000005", "ok", 1);
  await recheckGameRef(row(gone), { get: videoTweet(mp4), tag: async () => { deleteGameRef(gone); return tagging; } });
  assert.equal(row(gone).status, "deleted");
  assert.equal(fs.existsSync(path.join(dataDir("game-refs"), `g-${gone}-1.jpg`)), false);
  assert.equal(row(gone).video_frames, null);
  // 読めなかった投稿は入れ直さない。1回の取り込みで入れ直すのは決まった数まで
  for (const n of ["5000000006", "5000000007", "5000000008"]) old(n, "ok", 1);
  g.__aiLabGameRefQueue = false;
  await processGameRefQueue({ get: photoTweet, tag: async () => tagging });
  g.__aiLabGameRefQueue = true;
  assert.equal(row(unreadable).video_frames, null);
  assert.equal((db().prepare("SELECT COUNT(*) FROM game_refs WHERE video_frames = 0 AND url LIKE '%/500000000_' AND url NOT LIKE '%3'").pluck().get() as number), GAME_REF_RECHECK_PER_RUN);
  assert.deepEqual(tmpLeft(), []);

  // タグ付けに失敗したら、今の見本のまま残し、次の回でもう一度試す（同じ回では試し直さない）。決まった回数失敗したら、もう見ない（PR #518 の ai-review の指摘）
  db().prepare("UPDATE game_refs SET video_frames = 0 WHERE video_frames IS NULL").run();
  const flaky = old("5000000009", "ok", 1);
  let tries = 0;
  const failing = { get: videoTweet(mp4), tag: async () => { tries++; throw new Error("一時的な失敗"); } };
  for (let i = 1; i <= GAME_REF_RECHECK_TRIES; i++) {
    g.__aiLabGameRefQueue = false;
    await processGameRefQueue(failing);
    assert.equal(tries, i, "同じ回では1回だけ");
    assert.equal(row(flaky).video_frames, i < GAME_REF_RECHECK_TRIES ? null : 0);
    assert.equal(row(flaky).status, "ok");
    assert.equal(row(flaky).note, "前のメモ");
    assert.deepEqual(gameRefShots(row(flaky)), [`g-${flaky}-0.png`]);
  }
  // 投稿を読めなかったとき（fxtwitter の一時的な失敗など）も、印を付けずに次の回で試す（PR #518 の ai-review の指摘）
  const down = old("5000000011", "ok", 1);
  await assert.rejects(recheckGameRef(row(down), { get: async () => new Response("busy", { status: 503 }), tag: async () => tagging }), /投稿を読めません/);
  await assert.rejects(recheckGameRef(row(down), { get: async () => { throw new Error("network"); }, tag: async () => tagging }), /投稿を読めません/);
  assert.equal(row(down).video_frames, null);
  assert.equal(row(down).note, "前のメモ");
  db().prepare("UPDATE game_refs SET video_frames = 0 WHERE id = ?").run(down);
  // 失敗の途中で消された見本には、印を書かない
  const goneFlaky = old("5000000010", "ok", 1);
  for (let i = 0; i < GAME_REF_RECHECK_TRIES; i++) {
    g.__aiLabGameRefQueue = false;
    await processGameRefQueue({ get: videoTweet(mp4), tag: async () => { if (i === GAME_REF_RECHECK_TRIES - 1) deleteGameRef(goneFlaky); throw new Error("一時的な失敗"); } });
  }
  g.__aiLabGameRefQueue = true;
  assert.equal(row(goneFlaky).status, "deleted");
  assert.equal(row(goneFlaky).video_frames, null);
  assert.deepEqual(tmpLeft(), []);
});

test("ゲームの見本: 撮影サービスの1日の上限に当たった見本だけを次の日に回し、ほかの見本の取り込みは続ける（12/23 に itch.io の16件が止まった）", async () => {
  reset();
  // 先頭は、ページを撮る見本（上限に当たる）。後ろは、画像のある見本
  queueGameRefUrls(["https://some-game.example.com/"]);
  const imgId = addGameRefImages([{ type: "image/png", body: PNG }], "画像の見本");
  let pages = 0;
  g.__aiLabGameRefQueue = false;
  await processGameRefQueue({ page: async () => { pages++; throw new GameRefLater("上限"); }, tag: async () => tagging });
  assert.equal(pages, 1, "上限に当たった見本は、同じ日に何度も撮りに行かない");
  assert.equal(row(imgId).status, "ok", "後ろの見本は取り込まれる");
  const later = listGameRefs().find((x) => x.url === "https://some-game.example.com/")!;
  assert.equal(later.status, "queued", "上限に当たった見本は、待ちのまま残る");
  // 同じ日のうちは、もう撮りに行かない。見回りで伸びた投稿を足すのも止めない
  g.__aiLabGameRefQueue = false;
  await processGameRefQueue({ page: async () => { pages++; throw new GameRefLater("上限"); }, tag: async () => tagging });
  assert.equal(pages, 1);
  db().prepare("INSERT INTO viral_posts (tweet_id, url, status, likes, analysis) VALUES ('7000000001', 'https://x.com/i/status/7000000001', 'ok', 10, ?)").run(JSON.stringify({ genre: "g", type: "launch", aim: "spread" }));
  g.__aiLabGameRefQueue = true;
  assert.equal(sweepGameRefs(), 1, "今日は撮れない見本は、待ちに数えない");
});

test("ゲームの見本: 案件の画面に出す見本の番号は、記録の JSON から整数だけを読む。読めなければ空", () => {
  assert.deepEqual(shownGameRefIds("[12,45,3]"), [12, 45, 3]);
  assert.deepEqual(shownGameRefIds('[12,"x",1.5,null]'), [12]);
  assert.deepEqual(shownGameRefIds("{}"), []);
  assert.deepEqual(shownGameRefIds("壊れた"), []);
  assert.deepEqual(shownGameRefIds(null), []);
});
