import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { KEEP_DAYS, cleanupStorage, maybeCleanupStorage } from "../src/lib/storageCleanup";

// 本番の置き場の片付け（12/16 に運営者が決めた）

const now = Date.parse("2026-12-16T12:00:00Z");
const old = (now - (KEEP_DAYS + 1) * 86_400_000) / 1000;
const recent = (now - 2 * 86_400_000) / 1000;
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

test("片付け: 1日1回だけ動く", () => {
  assert.ok(maybeCleanupStorage(now));
  assert.equal(maybeCleanupStorage(now + 3_600_000), null);
  assert.ok(maybeCleanupStorage(now + 86_400_000));
});
