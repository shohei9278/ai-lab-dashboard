import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { FRESH_HOURS, KEEP_DAYS, POSTED_KEEP_DAYS, cleanupStorage, maybeCleanupStorage, oldVersionShot } from "../src/lib/storageCleanup";

// 本番の置き場の片付け（12/16 に運営者が決めた）

const now = Date.parse("2026-12-16T12:00:00Z");
const old = (now - (KEEP_DAYS + 1) * 86_400_000) / 1000;
const recent = (now - 2 * 3_600_000) / 1000; // FRESH_HOURS より新しい（作っている途中とみなして触らない）
const dayOld = (now - (FRESH_HOURS + 2) * 3_600_000) / 1000; // FRESH_HOURS は過ぎたが KEEP_DAYS より新しい
const put = (dir: string, file: string, when: number, bytes = 10) => {
  const p = path.join(dir, file);
  fs.writeFileSync(p, "x".repeat(bytes));
  fs.utimesSync(p, when, when);
};
const has = (dir: string, file: string) => fs.existsSync(path.join(dir, file));

test("片付け: 動画は各作品の投稿に使う1本と最新の1本を残し、それ以外の古いもの（前の仕組みの録画も）を消す。写真は今の版・公開中の版の1画面を残し、古いものを消す。新しいものには触らない", () => {
  const vdir = dataDir("videos");
  const sdir = dataDir("screenshots");
  for (const d of [vdir, sdir]) for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { force: true });
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version, public_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 3, 3)").run().lastInsertRowid);
  const video = (file: string, version: number) => db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, ?, ?, 'h', 'c', '[]', 1)").run(pid, version, file);
  video(`play-${pid}-1.mp4`, 1);
  video(`play-${pid}-2.mp4`, 2);
  video(`play-${pid}-3.mp4`, 3);
  for (const n of [1, 2, 3]) {
    put(vdir, `play-${pid}-${n}.mp4`, old);
    put(vdir, `play-${pid}-${n}.jpg`, old);
  }
  put(vdir, "record-1794320506411.mp4", old, 100);
  put(vdir, "record-1797000000000.mp4", recent);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, 3, '{}', ?)").run(pid, JSON.stringify({ firstShot: `shot-${pid}-v3.png` }));
  put(sdir, `shot-${pid}-v3.png`, old);
  put(sdir, "cmp1-a-pc.jpg", old, 50);
  put(sdir, "new-check.png", recent);

  const r = cleanupStorage(now);
  // 動画: 最新の1本（第3版）は残し、古い版の2本と前の仕組みの録画を消す。新しい録画は残す
  assert.equal(has(vdir, `play-${pid}-3.mp4`), true);
  assert.equal(has(vdir, `play-${pid}-3.jpg`), true);
  assert.equal(has(vdir, `play-${pid}-1.mp4`), false);
  assert.equal(has(vdir, `play-${pid}-2.jpg`), false);
  assert.equal(has(vdir, "record-1794320506411.mp4"), false);
  assert.equal(has(vdir, "record-1797000000000.mp4"), true);
  // 写真: 今の版の1画面は古くても残し、ほかの古い写真を消す。新しい写真は残す
  assert.equal(has(sdir, `shot-${pid}-v3.png`), true);
  assert.equal(has(sdir, "cmp1-a-pc.jpg"), false);
  assert.equal(has(sdir, "new-check.png"), true);
  assert.equal(r.videos, 3);
  assert.equal(r.thumbs, 2);
  assert.equal(r.shots, 1);
  assert.equal(r.bytes, 10 * 4 + 100 + 50);
});

test("片付け: 最新の行の動画ファイルが消えていたら、ファイルが残っているうちで最新の1本を残す。今の版と公開中の版が違えば、両方の1画面を残す", () => {
  const vdir = dataDir("videos");
  const sdir = dataDir("screenshots");
  for (const d of [vdir, sdir]) for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { force: true });
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version, public_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 5, 4)").run().lastInsertRowid);
  // 投稿の文がない（promoVideo では選ばれない）動画で、最新の行（第3版）のファイルだけがない
  const video = (file: string, version: number) => db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, ?, ?, 'h', '', '[]', 1)").run(pid, version, file);
  for (const n of [1, 2, 3]) video(`play-${pid}-${n}.mp4`, n);
  for (const n of [1, 2]) put(vdir, `play-${pid}-${n}.mp4`, old);
  for (const v of [4, 5]) {
    db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, ?, '{}', ?)").run(pid, v, JSON.stringify({ firstShot: `shot-${pid}-v${v}.png` }));
    put(sdir, `shot-${pid}-v${v}.png`, old);
  }
  put(sdir, `shot-${pid}-v3.png`, old);

  cleanupStorage(now);
  assert.equal(has(vdir, `play-${pid}-2.mp4`), true);
  assert.equal(has(vdir, `play-${pid}-1.mp4`), false);
  assert.equal(has(sdir, `shot-${pid}-v5.png`), true);
  assert.equal(has(sdir, `shot-${pid}-v4.png`), true);
  assert.equal(has(sdir, `shot-${pid}-v3.png`), false);
});

const clear = () => {
  for (const d of [dataDir("videos"), dataDir("screenshots")]) for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { force: true });
};
const sql = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
// hit: 当たりの印（null なら判定前）。aim: ねらい（判定前の「広がる」は見本の1本を残すので、ふだんは spread 以外にする）
const addProject = (lp: number, pub: number | null, hit: number | null = 0, aim = "useful") =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version, public_version, spread_hit, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, ?, ?, ?)`).run(lp, pub, hit, aim).lastInsertRowid);
// 投稿の文がない（promoVideo では選ばれない）動画。作った時刻を指定する
const addVideo = (pid: number, n: number, version: number, at: number, mtime = dayOld) => {
  db().prepare("INSERT INTO play_videos (at, project_id, version, file, hook, caption, script, ok) VALUES (?, ?, ?, ?, 'h', '', '[]', 1)").run(sql(at), pid, version, `play-${pid}-${n}.mp4`);
  put(dataDir("videos"), `play-${pid}-${n}.mp4`, mtime);
  put(dataDir("videos"), `play-${pid}-${n}.jpg`, mtime);
};
let codeN = 0;
const addVideoPost = (pid: number, at: number) =>
  db().prepare("INSERT INTO sns_posts (project_id, code, text, status, posted_at, media) VALUES (?, ?, 'x', 'posted', ?, 'video')").run(pid, `clean${pid}-${++codeN}`, sql(at));

test("片付け: 動画付きで投稿した動画は、投稿から POSTED_KEEP_DAYS 日たったら消す。まだ投稿していない最新の1本と、投稿してすぐの1本は残す", () => {
  clear();
  const vdir = dataDir("videos");
  // 投稿して日がたった作品・投稿したばかりの作品・まだ投稿していない作品・投稿のあとに作り直した作品
  const posted = addProject(2, 2), justPosted = addProject(2, 2), unposted = addProject(2, 2), remade = addProject(3, 3);
  addVideo(posted, 1, 2, now - 5 * 86_400_000);
  addVideoPost(posted, now - (POSTED_KEEP_DAYS + 1) * 86_400_000);
  addVideo(justPosted, 1, 2, now - 5 * 86_400_000);
  addVideoPost(justPosted, now - 3_600_000);
  addVideo(unposted, 1, 2, now - 5 * 86_400_000);
  addVideo(remade, 1, 2, now - 9 * 86_400_000);
  addVideoPost(remade, now - 8 * 86_400_000);
  addVideo(remade, 2, 3, now - 2 * 86_400_000);
  // 文字だけの投稿は数えない
  db().prepare("INSERT INTO sns_posts (project_id, code, text, status, posted_at, media) VALUES (?, 'cleantext1', 'x', 'posted', ?, 'none')").run(unposted, sql(now - 4 * 86_400_000));

  cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(vdir, `play-${posted}-1.mp4`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${posted}-1.jpg`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${justPosted}-1.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${unposted}-1.mp4`)), true);
  // 投稿のあとに作り直した版の動画（まだ投稿していない）は残し、投稿に使った前の版の動画は消す
  assert.equal(fs.existsSync(path.join(vdir, `play-${remade}-2.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${remade}-1.mp4`)), false);
});

test("片付け: 投稿のあとに同じ版を録り直しても、投稿に使った動画は投稿から POSTED_KEEP_DAYS 日は残す", () => {
  clear();
  const vdir = dataDir("videos");
  const pid = addProject(2, 2);
  addVideo(pid, 1, 2, now - 3 * 86_400_000);
  addVideoPost(pid, now - 20 * 3_600_000);
  addVideo(pid, 2, 2, now - 10 * 3_600_000);
  cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.jpg`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-2.mp4`)), true);
  // 投稿から POSTED_KEEP_DAYS 日たったら、投稿に使った動画は消す（録り直した、まだ投稿していない動画は残す）
  cleanupStorage(now + POSTED_KEEP_DAYS * 86_400_000);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.mp4`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-2.mp4`)), true);
});

test("片付け: 投稿の時点で使えたルーティンの動画と、いちばん新しい動画の両方を、投稿から POSTED_KEEP_DAYS 日は残す", () => {
  clear();
  const vdir = dataDir("videos");
  const pid = addProject(2, 2);
  addVideo(pid, 1, 2, now - 4 * 86_400_000);
  db().prepare("UPDATE play_videos SET source = 'routine' WHERE file = ?").run(`play-${pid}-1.mp4`);
  addVideo(pid, 2, 2, now - 3 * 86_400_000);
  addVideoPost(pid, now - 20 * 3_600_000);
  addVideo(pid, 3, 2, now - 10 * 3_600_000);
  cleanupStorage(now);
  for (const n of [1, 2, 3]) assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-${n}.mp4`)), true, `play-${pid}-${n}`);
});

test("片付け: 投稿の時点で投稿文のあった動画は、それより新しい投稿文のない録画があっても、投稿から POSTED_KEEP_DAYS 日は残す", () => {
  clear();
  const vdir = dataDir("videos");
  const pid = addProject(2, 2);
  addVideo(pid, 1, 2, now - 4 * 86_400_000);
  db().prepare("UPDATE play_videos SET caption = '投稿文' WHERE file = ?").run(`play-${pid}-1.mp4`);
  addVideo(pid, 2, 2, now - 3 * 86_400_000);
  addVideoPost(pid, now - 20 * 3_600_000);
  addVideo(pid, 3, 2, now - 10 * 3_600_000);
  // 録り直した動画にも投稿文がある（いまの投稿に使う1本は、こちらになる）
  db().prepare("UPDATE play_videos SET caption = '投稿文2' WHERE file = ?").run(`play-${pid}-3.mp4`);
  cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-3.mp4`)), true);
  cleanupStorage(now + POSTED_KEEP_DAYS * 86_400_000);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.mp4`)), false);
});

test("片付け: 投稿の時点で使えた動画は、公開前の版の動画も含めて、投稿から POSTED_KEEP_DAYS 日は残す", () => {
  clear();
  const vdir = dataDir("videos");
  const pid = addProject(3, 2);
  addVideo(pid, 1, 2, now - 4 * 86_400_000);
  addVideo(pid, 2, 3, now - 3 * 86_400_000);
  addVideoPost(pid, now - 20 * 3_600_000);
  addVideo(pid, 3, 2, now - 10 * 3_600_000);
  cleanupStorage(now);
  for (const n of [1, 2, 3]) assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-${n}.mp4`)), true, `play-${pid}-${n}`);
});

test("片付け: 残さない動画は FRESH_HOURS 時間たったら消す（KEEP_DAYS 日を待たない）。新しいものには触らない", () => {
  clear();
  const vdir = dataDir("videos");
  const pid = addProject(3, 3);
  // 本番と同じく、行の番号と録画の時刻は同じ順に入れる
  addVideo(pid, 1, 2, now - 3 * 86_400_000); // 前の版（FRESH_HOURS は過ぎた）
  addVideo(pid, 2, 2, now - 2 * 86_400_000, recent); // 前の版だが、ファイルが新しい
  addVideo(pid, 3, 3, now - 30 * 3_600_000); // 最新（ファイルは FRESH_HOURS を過ぎている）
  cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-1.mp4`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-2.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${pid}-3.mp4`)), true);
});

test("片付け: 当たりの作品と、判定前の「広がる」の作品は、投稿して日がたっても、見本に使う1本（公開中の版まででいちばん新しい版の動画）を残す。外れた作品は残さない", () => {
  clear();
  const vdir = dataDir("videos");
  const waiting = addProject(2, 2, null, "spread"), miss = addProject(2, 2, 0, "spread");
  for (const pid of [waiting, miss]) {
    addVideo(pid, 1, 2, now - 6 * 86_400_000);
    addVideoPost(pid, now - 5 * 86_400_000);
  }
  const hit = addProject(4, 3, 1);
  addVideo(hit, 1, 2, now - 9 * 86_400_000);
  addVideo(hit, 2, 3, now - 6 * 86_400_000);
  addVideo(hit, 3, 4, now - 6 * 86_400_000); // 公開前の版（見本には使わない）
  addVideoPost(hit, now - 5 * 86_400_000);
  cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(vdir, `play-${hit}-2.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${hit}-1.mp4`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${hit}-3.mp4`)), false);
  assert.equal(fs.existsSync(path.join(vdir, `play-${waiting}-1.mp4`)), true);
  assert.equal(fs.existsSync(path.join(vdir, `play-${miss}-1.mp4`)), false);
});

test("片付け: 作り直す前の版の写真は FRESH_HOURS 時間で消す。今の版・公開中の版・案件の名前のない写真は KEEP_DAYS 日まで残す", () => {
  clear();
  const sdir = dataDir("screenshots");
  const pid = addProject(5, 4);
  for (const f of [`p${pid}-v3.png`, `p${pid}-v3-first.png`, `p${pid}-v4.png`, `p${pid}-v5.png`, "cmp9-a-pc.jpg", `p${pid}-v35.png`]) put(sdir, f, dayOld);
  put(sdir, `p${pid}-v2.png`, recent);
  const r = cleanupStorage(now);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v3.png`)), false);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v3-first.png`)), false);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v35.png`)), false);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v4.png`)), true);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v5.png`)), true);
  assert.equal(fs.existsSync(path.join(sdir, "cmp9-a-pc.jpg")), true);
  assert.equal(fs.existsSync(path.join(sdir, `p${pid}-v2.png`)), true);
  assert.equal(r.shots, 3);
});

test("片付け: 作り直す前の版の写真かの判定（版の番号の途中で切らない・案件がなければ違う）", () => {
  const cur = new Map<number, [number | null, number | null]>([[7, [5, 4]]]);
  assert.equal(oldVersionShot("p7-v3.png", cur), true);
  assert.equal(oldVersionShot("p7-v3-first.png", cur), true);
  assert.equal(oldVersionShot("p7-v5_x.png", cur), false);
  assert.equal(oldVersionShot("p7-v4.png", cur), false);
  assert.equal(oldVersionShot("p7-v45.png", cur), true);
  assert.equal(oldVersionShot("p8-v1.png", cur), false);
  assert.equal(oldVersionShot("p7-v3", cur), false);
  assert.equal(oldVersionShot("xp7-v3.png", cur), false);
});

test("片付け: 1日1回だけ動く", () => {
  assert.ok(maybeCleanupStorage(now));
  assert.equal(maybeCleanupStorage(now + 3_600_000), null);
  assert.ok(maybeCleanupStorage(now + 86_400_000));
});
