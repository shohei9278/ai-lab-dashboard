import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { addGameRefImages, captureGameRef, deleteGameRef, gameRefShotPath, gameRefShotServable, gameRefShots, listGameRefs, normalizeGameRefUrl, parseGameRefTagging, queueGameRefUrls, sweepGameRefs, tweetIdOf, type GameRef, type GameRefTagging } from "../src/lib/gameRefs";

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
