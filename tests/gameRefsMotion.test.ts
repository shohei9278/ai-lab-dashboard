import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GuardError } from "../src/lib/ai";
import { dataDir, db } from "../src/lib/db";
import { GAME_REF_MOTION_PER_RUN, captureGameRef, deleteGameRef, fillGameRefMotion, gameRefMotions, gameRefShotServable, listGameRefs, processGameRefQueue, queueGameRefUrls, type GameRef, type GameRefTagging } from "../src/lib/gameRefs";
import { MOTION_GAP, checkLook, lookGaps, parseMotion, type Look, type LookDeps } from "../src/lib/lookCheck";
import { getProject } from "../src/lib/loop";
import { CUT_FLOOR, MOTION_FRAMES, MOTION_MIN_SUM, motionStrip, parseYavg, pickMotionWindow } from "../src/lib/motionStrip";

// ゲームの見本の棚 段2b: 動きの連続8コマ（docs/design-game-refs-2.md。12/23 に運営者が決めた）

const g = globalThis as unknown as { __aiLabGameRefQueue?: boolean };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const reset = () => {
  g.__aiLabGameRefQueue = true;
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["game_refs", "events", "approvals", "lp_versions", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const row = (id: number) => db().prepare("SELECT * FROM game_refs WHERE id = ?").get(id) as GameRef;
const hasFfmpeg = () => spawnSync("ffmpeg", ["-version"]).status === 0;
// lavfi の試しの動画（testsrc2 は動く・testsrc はほとんど動かない）
const makeVideo = (src: "testsrc" | "testsrc2") => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "motion-test-")), `${src}.mp4`);
  assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `${src}=size=720x1280:rate=30:duration=2`, "-pix_fmt", "yuv420p", f]).status, 0);
  return f;
};
const videoTweet = (mp4: Buffer | null) => async (u: string) => {
  if (u.startsWith("https://api.fxtwitter.com/")) return new Response(JSON.stringify({ tweet: { text: "新作のゲーム", media: { videos: [{ url: "https://video.twimg.com/v/vi.mp4", variants: [{ bitrate: 2176000, content_type: "video/mp4", url: "https://video.twimg.com/v/720.mp4" }] }] } } }), { status: 200 });
  if (u === "https://video.twimg.com/v/720.mp4") return mp4 ? new Response(new Uint8Array(mp4), { status: 200, headers: { "content-type": "video/mp4" } }) : new Response("no", { status: 404 });
  return new Response("no", { status: 404 });
};
const tagging: GameRefTagging = { useless: false, title: "t", tags: { fun: "look", subject: "料理", camera: "", light: "", color: "", text: "", effect: "" }, note: "n", scores: { texture: 3 } };

test("動きの8コマ: 場面の切り替えと早送りのコマをまたぐ並び・ほとんど動かない並びは選ばず、いちばん動く並びを選ぶ", () => {
  // 差が 1 ずつの並び（7つで 7 = 下限ちょうど）は選ばない
  assert.equal(pickMotionWindow(Array(20).fill(1)), null);
  // 2 ずつなら選ぶ（いちばん前）
  assert.equal(pickMotionWindow(Array(20).fill(2)), 0);
  // いちばん動く所（10〜）を選ぶ
  const d = Array(30).fill(2);
  for (let i = 10; i < 17; i++) d[i] = 6;
  assert.equal(pickMotionWindow(d), 10);
  // 場面の切り替え（白い暗転など、差が急に跳ねる所）をまたぐ並びは選ばない
  const cut = [...d];
  cut[13] = 120;
  const s = pickMotionWindow(cut)!;
  assert.ok(s > 13 || s + MOTION_FRAMES - 1 <= 13, `切り替えをまたいでいる: ${s}`);
  // 早送りのコマをまたぐ並びは選ばない
  const ex = pickMotionWindow(d, new Set([12]))!;
  assert.ok(ex > 12 || ex + MOTION_FRAMES - 1 < 12, `早送りのコマをまたいでいる: ${ex}`);
  // 切り替えとみなす差は、中央値の8倍。ただし CUT_FLOOR より小さくはしない（ほとんど止まった動画で、ふつうの動きまで切り替えにしないように）
  const calm = Array(30).fill(0.5);
  for (let i = 10; i < 17; i++) calm[i] = 6;
  assert.equal(pickMotionWindow(calm), 10, "中央値 0.5 の8倍（4）を超えても、下限より小さい差は切り替えにしない");
  const flash = [...calm];
  flash[13] = CUT_FLOOR + 1;
  const f = pickMotionWindow(flash);
  assert.ok(f === null || f > 13 || f + MOTION_FRAMES - 1 <= 13, `下限を超えた差をまたいでいる: ${f}`);
  // コマが足りない
  assert.equal(pickMotionWindow([5, 5, 5]), null);
  // 差が偶数個のときの中央値は、真ん中の2つの平均（1 と 6 なら 3.5。判定の値は 28）。差が 40 の所は切り替えとして除く
  const even = [...Array(15).fill(1), ...Array(15).fill(6)];
  even[20] = 40;
  const e = pickMotionWindow(even)!;
  assert.ok(e !== null && (e > 20 || e + MOTION_FRAMES - 1 <= 20), `差が 40 の切り替えをまたいでいる: ${e}`);
  // ffmpeg の差の指数の書き方（8e-05）は、指数ごと読む。わずかな差だけでは選ばない
  const ya = parseYavg("frame:0\nlavfi.signalstats.YAVG=8e-05\nframe:1\nlavfi.signalstats.YAVG=1.5E+00\nframe:2\nlavfi.signalstats.YAVG=nan\n");
  assert.deepEqual(ya, [8e-5, 1.5, 0]);
  assert.equal(pickMotionWindow(parseYavg(Array.from({ length: 20 }, () => "lavfi.signalstats.YAVG=8e-05").join("\n"))), null);
  assert.ok(MOTION_MIN_SUM > 0);
});

test("動きの8コマ: 動く動画からは1枚の JPEG を作り、ほとんど動かない動画からは作らない（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg がありません");
  const moving = makeVideo("testsrc2");
  const still = makeVideo("testsrc");
  try {
    const strip = await motionStrip(moving);
    assert.ok(strip && strip[0] === 0xff && strip[1] === 0xd8, "JPEG");
    assert.equal(await motionStrip(still), null);
  } finally {
    fs.rmSync(path.dirname(moving), { recursive: true, force: true });
    fs.rmSync(path.dirname(still), { recursive: true, force: true });
  }
});

test("見本の取り込み: X の動画の投稿は、動きの8コマも残す。動かない動画は「作れなかった」にする。消すとファイルも消える（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg がありません");
  reset();
  const moving = makeVideo("testsrc2");
  const still = makeVideo("testsrc");
  try {
    queueGameRefUrls(["https://x.com/a/status/7000000001", "https://x.com/a/status/7000000002"]);
    const [a, b] = listGameRefs().sort((x, y) => x.id - y.id);
    await captureGameRef(a, { get: videoTweet(fs.readFileSync(moving)), tag: async () => tagging });
    await captureGameRef(b, { get: videoTweet(fs.readFileSync(still)), tag: async () => tagging });
    assert.equal(row(a.id).motion, `g-${a.id}-m.jpg`);
    assert.ok(gameRefShotServable(`g-${a.id}-m.jpg`), "棚の画像として出せる");
    assert.equal(row(b.id).motion, "");
    // 選んだ順の番号のまま、動きの8コマがある見本だけ返す
    assert.deepEqual(gameRefMotions([b.id, a.id]).map((x) => [x.id, x.no]), [[a.id, 2]]);
    const file = path.join(dataDir("game-refs"), `g-${a.id}-m.jpg`);
    assert.ok(fs.existsSync(file));
    deleteGameRef(a.id);
    assert.equal(fs.existsSync(file), false, "消した見本の動きの8コマも消す");
    assert.equal(gameRefShotServable(`g-${a.id}-m.jpg`), null);
    deleteGameRef(b.id);
  } finally {
    fs.rmSync(path.dirname(moving), { recursive: true, force: true });
    fs.rmSync(path.dirname(still), { recursive: true, force: true });
  }
});

test("見本の取り込み: 前に入った動画の見本に、AI を使わずに動きの8コマを決まった数ずつ作り足す。読めない投稿は失敗として次の回にもう一度（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg がありません");
  reset();
  const moving = makeVideo("testsrc2");
  try {
    const mp4 = fs.readFileSync(moving);
    const old = (tweet: string, videoFrames: number | null) => {
      const id = Number(db().prepare("INSERT INTO game_refs (source, url, status, title, tags, note, video_frames) VALUES ('viral', ?, 'ok', '題', '{}', 'メモ', ?)").run(`https://x.com/i/status/${tweet}`, videoFrames).lastInsertRowid);
      fs.writeFileSync(path.join(dataDir("game-refs"), `g-${id}-0.png`), PNG);
      db().prepare("UPDATE game_refs SET shots = ? WHERE id = ?").run(JSON.stringify([`g-${id}-0.png`]), id);
      return id;
    };
    const ids = [old("7100000001", 1), old("7100000002", 1), old("7100000003", 1)];
    const photo = old("7100000004", 0);
    let tagged = 0;
    g.__aiLabGameRefQueue = false;
    await processGameRefQueue({ get: videoTweet(mp4), tag: async () => { tagged++; return tagging; } });
    assert.equal(tagged, 0, "AI は呼ばない");
    const done = ids.filter((id) => row(id).motion);
    assert.equal(done.length, GAME_REF_MOTION_PER_RUN);
    assert.equal(row(photo).motion, null, "動画のコマのない見本には作らない");
    // 読めない投稿は失敗として、まだ作っていないままにする
    const left = ids.find((id) => row(id).motion === null)!;
    await assert.rejects(fillGameRefMotion(row(left), { get: async () => new Response("no", { status: 500 }) }));
    assert.equal(row(left).motion, null);
    // 動画が取れない（消された）投稿は「作れなかった」
    await fillGameRefMotion(row(left), { get: videoTweet(null) });
    assert.equal(row(left).motion, "");
  } finally {
    g.__aiLabGameRefQueue = true;
    fs.rmSync(path.dirname(moving), { recursive: true, force: true });
  }
});

test("動きの比べ: 同じ種類の動きでなければ比べない。数だけを読み、滑らかさは記録だけで直す所にしない", () => {
  assert.deepEqual(parseMotion('{"same":false,"smooth":-1,"physics":-1,"response":0,"afterglow":0}'), { same: false, smooth: null, physics: null, response: null, afterglow: null });
  assert.deepEqual(parseMotion('ok {"same":true,"smooth":1,"physics":-1,"response":"下","afterglow":2}'), { same: true, smooth: 1, physics: -1, response: null, afterglow: null });
  assert.equal(parseMotion('{"smooth":0}'), null);
  assert.equal(parseMotion("読めない"), null);
  const base: Look = { scores: { texture: 3, response: 3, scenes: 3, climax: 3, world: 3, full: 3, quiet: 3 }, checks: [] };
  assert.deepEqual(lookGaps({ ...base, motion: { refs: [{ id: 1, same: true }], smooth: -1, physics: -1, response: 0, afterglow: -1 } }), [MOTION_GAP.physics, MOTION_GAP.afterglow]);
  assert.deepEqual(lookGaps({ ...base, motion: { refs: [{ id: 1, same: false }], smooth: null, physics: null, response: null, afterglow: null } }), []);
});

test("公開前の見た目の確かめ: 動きの8コマが撮れたら、動きの8コマのある見本と1件ずつ比べ、同じ種類の動きの見本のうちいちばん低い答えで直す所を出す", async () => {
  reset();
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    const me = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, fun_place, lp, lp_version) VALUES ('巻きすぎソフト', 't', 'p', 'ソフトクリームを巻く', 'h', 'r', 'lp', 'claude', 'tool', 'spread', 'look', '{}', 1)").run().lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, '{}')").run(me);
    const JPG = Buffer.from([0xff, 0xd8, 0xff]);
    const answers = [
      JSON.stringify({ texture: 3, response: 3, scenes: 3, climax: 3, world: 3, full: 3, quiet: 3, hero: 3 }),
      // 見本1: 同じ種類。重さは同じくらい、余韻が下、滑らかさが下（記録だけ）
      JSON.stringify({ same: true, smooth: -1, physics: 0, response: 0, afterglow: -1 }),
      // 見本2: 違う種類の動き（答えの数は使わない）
      JSON.stringify({ same: false, smooth: -1, physics: -1, response: -1, afterglow: -1 }),
      // 見本3: 同じ種類。重さが下
      JSON.stringify({ same: true, smooth: 0, physics: -1, response: 1, afterglow: 0 }),
    ];
    const systems: string[] = [];
    let n = 0;
    const call = (async (o: { system: string }) => { systems.push(o.system); return answers[n++] ?? ""; }) as unknown as LookDeps["call"];
    const motions = () => [{ id: 11, no: 1, body: JPG }, { id: 12, no: 2, body: JPG }, { id: 13, no: 3, body: JPG }];
    const gaps = await checkLook(getProject(me)!, 1, { images: async () => ({ pics: [JPG], motion: JPG }), call, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions });
    assert.deepEqual(gaps, [MOTION_GAP.physics, MOTION_GAP.afterglow]);
    assert.equal(n, 4, "見た目の確かめ1回と、見本ごとに1回");
    assert.ok(systems.slice(1).every((s) => /同じ種類の動き/.test(s)));
    const look = JSON.parse(db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").pluck().get(me) as string) as Look;
    assert.deepEqual(look.motion, { refs: [{ id: 11, same: true }, { id: 12, same: false }, { id: 13, same: true }], smooth: -1, physics: -1, response: 0, afterglow: -1 });
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC").pluck().get(me) as string, /動きの8コマを見本（#11・#13）と比べて下: 滑らかさ（記録だけ）・重さと勢い・余韻/);

    // 途中で予算の上限になったら、そこで比べるのをやめ、それまでの答えと見た目の確かめの結果を残す
    n = 0;
    const guarded = (async () => { n++; if (n === 1) return answers[0]; if (n === 2) return answers[1]; throw new GuardError("今月のAI予算の上限に達しています"); }) as unknown as LookDeps["call"];
    const gapsG = await checkLook(getProject(me)!, 1, { images: async () => ({ pics: [JPG], motion: JPG }), call: guarded, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions });
    assert.deepEqual(gapsG, [MOTION_GAP.afterglow]);
    assert.equal(n, 3, "上限のあとは聞かない");
    const lookG = JSON.parse(db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").pluck().get(me) as string) as Look;
    assert.deepEqual(lookG.motion?.refs, [{ id: 11, same: true }]);
    // 最初から上限なら、動きは比べず、見た目の確かめの結果だけを残す
    n = 0;
    const guardedFirst = (async () => { n++; if (n === 1) return answers[0]; throw new GuardError("上限"); }) as unknown as LookDeps["call"];
    assert.deepEqual(await checkLook(getProject(me)!, 1, { images: async () => ({ pics: [JPG], motion: JPG }), call: guardedFirst, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions }), []);
    const lookF = JSON.parse(db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").pluck().get(me) as string) as Look & { at: string };
    assert.equal(lookF.motion, undefined);
    assert.ok(lookF.at);
    // 答えを読めなかったときは「比べられなかった」と残す（同じ種類の見本がなかったのとは分ける）
    n = 0;
    const unreadable = (async () => { n++; return n === 1 ? answers[0] : "読めない"; }) as unknown as LookDeps["call"];
    await checkLook(getProject(me)!, 1, { images: async () => ({ pics: [JPG], motion: JPG }), call: unreadable, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions });
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC").pluck().get(me) as string, /見本（#11・#12・#13）とは比べられなかった/);
    // 種類が違った見本と、答えを読めなかった見本が混ざったときは、分けて書く
    n = 0;
    const mixed = (async () => { n++; return n === 1 ? answers[0] : n === 2 ? JSON.stringify({ same: false, smooth: null, physics: null, response: null, afterglow: null }) : "読めない"; }) as unknown as LookDeps["call"];
    await checkLook(getProject(me)!, 1, { images: async () => ({ pics: [JPG], motion: JPG }), call: mixed, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions });
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC").pluck().get(me) as string, /違う種類: #11。答えを読めなかった: #12・#13/);

    // 動きの8コマが撮れなかった（ふつうの録り方・台本がない）ときは、比べない
    n = 0;
    answers.splice(1);
    const gaps2 = await checkLook(getProject(me)!, 1, { images: async () => [JPG], call, shelf: () => [], refs: async () => ({ kind: "level", images: [] }), motions });
    assert.deepEqual(gaps2, []);
    assert.equal(n, 1);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep;
  }
});
