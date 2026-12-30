import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { toDbTime } from "../src/lib/publishSchedule";
import { decide, getProject, publishScheduledDue, publishScheduledNow } from "../src/lib/loop";
import { aiSpecFor, currentAiDigest, replaceAiSpec } from "../src/lib/toolAi";
import {
  VIDEO_NOTE_MAX, VIDEO_ROUTINE_WAIT_MIN, VIDEO_SERVER_TRIES, confirmPlayVideo, latestPlayMedia, needsVideoConfirm, playVideoPath, prepareVideosBeforePublish,
  publishVideo, setVideoNote, videoConfirmed, videoNoteText,
} from "../src/lib/playVideo";

// 公開の前に、運営者が動画を確かめる（12/29 に運営者が決めた。docs/design-video-before-publish.md）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "approvals", "sns_posts", "play_videos", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const add = (o: { aim?: string; kind?: string; published?: boolean; demo?: number; version?: number } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, public_slug, demo, lp_version) VALUES ('遊び', 't', 'p', 's', 'h', 'r', ?, 'claude', ?, 'auto', ?, ?, ?, ?, ?)")
    .run(o.published ? "live" : "lp", o.kind ?? "tool", o.aim ?? "spread", o.published ? "2026-12-20 10:00:00" : null, o.published ? `p-${Math.random()}` : null, o.demo ?? 0, o.version ?? 3).lastInsertRowid);
let seq = 0;
const addVideo = (pid: number, version: number, o: { ok?: number; source?: string | null; file?: boolean } = {}) => {
  const file = `play-${pid}-${Date.now()}${String(++seq).padStart(6, "0")}.mp4`;
  if (o.file !== false) fs.writeFileSync(playVideoPath(file)!, "x");
  return Number(db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok, source) VALUES (?, ?, ?, ?, 'c', '{}', '{}', ?, ?)")
    .run(pid, version, file, `一言${seq}`, o.ok ?? 1, o.source ?? null).lastInsertRowid);
};
const addPublishApproval = (pid: number, createdAt?: number) =>
  Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, created_at) VALUES (?, 'publish', 'このツールを公開する', 'r', '{}', ?)").run(pid, toDbTime(createdAt ?? Date.now())).lastInsertRowid);
const events = (pid: number, kind: string) => db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = ?").pluck().all(pid, kind) as string[];

test("動画の確かめ: 対象は「広がる」の動くツールの初めての公開だけ（公開中・ほかのねらい・事前登録LP・デモは今のまま）", () => {
  reset();
  assert.equal(needsVideoConfirm(getProject(add())!), true);
  assert.equal(needsVideoConfirm(getProject(add({ published: true }))!), false);
  assert.equal(needsVideoConfirm(getProject(add({ aim: "useful" }))!), false);
  assert.equal(needsVideoConfirm(getProject(add({ kind: "lp" }))!), false);
  assert.equal(needsVideoConfirm(getProject(add({ demo: 1 }))!), false);
});

test("動画の確かめ: 公開に使う動画は、確かめた動画 → ルーティンの動画 → 新しい順。確かめに落ちた・ファイルがない動画は使わない。投稿に付ける動画も同じ選び方", () => {
  reset();
  const id = add();
  assert.equal(publishVideo(id, 3), null);
  const server = addVideo(id, 3);
  addVideo(id, 3, { ok: 0 });
  addVideo(id, 3, { file: false });
  addVideo(id, 2, { source: "routine" });
  assert.equal(publishVideo(id, 3)?.id, server);
  const routine = addVideo(id, 3, { source: "routine" });
  assert.equal(publishVideo(id, 3)?.id, routine);
  assert.equal(publishVideo(id, 3)?.routine, true);
  // 運営者がサーバーの動画を確かめたら、ルーティンの動画より先に使う（投稿もその動画）
  confirmPlayVideo(id, server);
  assert.deepEqual([publishVideo(id, 3)?.id, publishVideo(id, 3)?.confirmed], [server, true]);
  assert.match(latestPlayMedia(id, 3)!.video, new RegExp(db().prepare("SELECT file FROM play_videos WHERE id = ?").pluck().get(server) as string));
});

test("動画の確かめ: 今の版の、確かめを通った動画だけ確かめられる。確かめると、同じ版のほかの動画の印は外す", () => {
  reset();
  const id = add({ version: 3 });
  const old = addVideo(id, 2);
  const bad = addVideo(id, 3, { ok: 0 });
  const a = addVideo(id, 3);
  const b = addVideo(id, 3, { source: "routine" });
  assert.throws(() => confirmPlayVideo(id, old), /第2版のもの/);
  assert.throws(() => confirmPlayVideo(id, bad), /問題が残った動画/);
  assert.throws(() => confirmPlayVideo(add(), a), /見つかりません/);
  // 対象でない作品（公開中・ほかのねらい）は、印を変えない
  const live = add({ published: true });
  assert.throws(() => confirmPlayVideo(live, addVideo(live, 3)), /動画を確かめる作品ではありません/);
  const useful = add({ aim: "useful" });
  assert.throws(() => confirmPlayVideo(useful, addVideo(useful, 3)), /動画を確かめる作品ではありません/);
  assert.equal(videoConfirmed(getProject(id)!), false);
  confirmPlayVideo(id, a);
  assert.equal(videoConfirmed(getProject(id)!), true);
  confirmPlayVideo(id, b);
  const marks = db().prepare("SELECT id FROM play_videos WHERE project_id = ? AND confirmed_at IS NOT NULL").pluck().all(id);
  assert.deepEqual(marks, [b]);
  assert.equal(events(id, "video-confirm").length, 2);
});

test("動画の確かめ: 動画がなくても公開を承認でき、あとで確かめる（12/30）。カードで動画を見て承認したら、その動画を確かめたことにし、カードを開いてから動画が替わった・できたなら断る", async () => {
  reset();
  // 動画がないまま承認できる（承認したあと、ルーティンに動画だけを頼む。確かめたことにはしない）
  const none = add();
  const apNone = addPublishApproval(none);
  await decide(apNone, "approve", undefined, { publishAt: "ai" });
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(apNone), "approved");
  assert.ok(getProject(none)!.publish_at, "予約した");
  assert.equal(videoConfirmed(getProject(none)!), false);
  const id = add();
  const ap = addPublishApproval(id);
  // カードを開いたときは動画がなく、押す前に動画ができた
  const first = addVideo(id, 3);
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "ai" }), /動画ができました/);
  // カードで見た動画が消えた（ない番号）ときも、動画なしの承認にせず断る
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "ai", videoId: 999999 }), /動画が替わりました/);
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(ap), "pending");
  // カードを開いたあとにルーティンの動画が入った（公開に使う動画が替わった）
  const routine = addVideo(id, 3, { source: "routine" });
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "ai", videoId: first }), /動画が替わりました/);
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(ap), "pending");
  await decide(ap, "approve", undefined, { publishAt: "ai", videoId: routine });
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(ap), "approved");
  assert.ok(getProject(id)!.publish_at, "予約した");
  assert.equal(publishVideo(id, 3)?.id, routine);
  assert.equal(videoConfirmed(getProject(id)!), true);
  // 却下・修正の指示は、動画がなくてもできる
  const other = add();
  const ap2 = addPublishApproval(other);
  await decide(ap2, "reject");
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(ap2), "rejected");
});

test("動画の確かめ: 予約の時刻になっても、今の版の動画を確かめていなければ公開せずに待ち、1つの版につき1回だけ知らせる。確かめたら公開する", async () => {
  reset();
  const id = add();
  const past = toDbTime(Date.now() - 10 * 60_000);
  db().prepare("UPDATE projects SET publish_at = ?, publish_at_by = 'human', publish_at_reason = NULL WHERE id = ?").run(past, id);
  assert.equal(await publishScheduledDue(), 0);
  assert.equal(await publishScheduledDue(), 0);
  assert.equal(getProject(id)!.stage, "lp");
  assert.equal(events(id, "video-wait").length, 1);
  assert.match(events(id, "video-wait")[0], /第3版の遊ぶ様子の動画がまだない/);
  // 運営者の「今すぐ公開」も、確かめるまでは断る
  await assert.rejects(publishScheduledNow(id), /まだ確かめていません/);
  const v = addVideo(id, 3);
  assert.equal(await publishScheduledDue(), 0, "動画ができても、確かめるまでは待つ");
  confirmPlayVideo(id, v);
  assert.equal(await publishScheduledDue(), 1);
  assert.equal(getProject(id)!.stage, "live");
  // ほかのねらいは、動画がなくても今までどおり公開する
  const useful = add({ aim: "useful" });
  db().prepare("UPDATE projects SET publish_at = ?, publish_at_by = 'human' WHERE id = ?").run(past, useful);
  assert.equal(await publishScheduledDue(), 1);
  assert.equal(getProject(useful)!.stage, "live");
});

test("動画の用意: 公開を承認する前には作らない。承認したあと、ルーティンに頼めなかった（すぐ）・頼んで60分たっても使える動画がないときだけ、サーバーで作る。1回に1件・1つの版に2回まで（12/30）", () => {
  reset();
  const now = Date.now();
  const made: number[] = [];
  const make = async (pid: number) => { made.push(pid); };
  // 承認する前（判断待ちのまま）は、何時間たっても作らない
  const unapproved = add();
  addPublishApproval(unapproved, now - 5 * 3_600_000);
  assert.deepEqual(prepareVideosBeforePublish(now, make), [], "承認する前は作らない");
  // 承認して、ルーティンに頼んでから60分たっていない
  const fresh = add();
  db().prepare("UPDATE projects SET publish_at = ?, video_routine_at = ?, video_routine_version = 3 WHERE id = ?").run(toDbTime(now + 3_600_000), toDbTime(now - (VIDEO_ROUTINE_WAIT_MIN - 5) * 60_000), fresh);
  assert.deepEqual(prepareVideosBeforePublish(now, make), [], "ルーティンの動画を待つ");
  // 承認して、ルーティンに頼んでから60分たった
  const waited = add();
  db().prepare("UPDATE projects SET publish_at = ?, video_routine_at = ?, video_routine_version = 3 WHERE id = ?").run(toDbTime(now + 7_200_000), toDbTime(now - (VIDEO_ROUTINE_WAIT_MIN + 5) * 60_000), waited);
  // 承認したが、ルーティンに頼めなかった（すぐ作る）
  const reserved = add();
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(toDbTime(now + 3_600_000), reserved);
  // 予約済みを先に（1回に1件）
  assert.deepEqual(prepareVideosBeforePublish(now, make), [reserved]);
  addVideo(reserved, 3);
  assert.deepEqual(prepareVideosBeforePublish(now, make), [waited]);
  assert.deepEqual(made, [reserved, waited]);
  // 使える動画ができないまま（確かめに落ちた・動画を残さずに失敗した）なら、作り始めた回数で数えて2回まで。超えたら作らずに、1回だけ知らせる
  addVideo(waited, 3, { ok: 0 });
  assert.equal(VIDEO_SERVER_TRIES, 2);
  assert.deepEqual(prepareVideosBeforePublish(now, make), [waited], "2回目");
  assert.deepEqual(prepareVideosBeforePublish(now, make), []);
  assert.deepEqual(prepareVideosBeforePublish(now, make), []);
  assert.equal(events(waited, "video-fail").length, 1);
  assert.deepEqual(made, [reserved, waited, waited]);
  // 動画を残さずに失敗する（台本や録画で落ちる）ときも、5分ごとに作り直し続けない
  const broken = add();
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(toDbTime(now + 3_600_000), broken);
  const fail = async () => { throw new Error("録画に失敗"); };
  assert.deepEqual(prepareVideosBeforePublish(now, fail), [broken]);
  assert.deepEqual(prepareVideosBeforePublish(now, fail), [broken]);
  assert.deepEqual(prepareVideosBeforePublish(now, fail), []);
  assert.equal(events(broken, "video-fail").length, 1);
  // ルーティンの動画が確かめに落ちたのは、サーバーの回数に数えない
  const r = add();
  db().prepare("UPDATE projects SET publish_at = ? WHERE id = ?").run(toDbTime(now + 3_600_000), r);
  addVideo(r, 3, { ok: 0, source: "routine" });
  addVideo(r, 3, { ok: 0, source: "routine" });
  assert.deepEqual(prepareVideosBeforePublish(now, make), [r]);
  // 公開中・ほかのねらいは見ない
  const live = add({ published: true });
  addPublishApproval(live, now - 2 * 3_600_000);
  addVideo(r, 3);
  assert.deepEqual(prepareVideosBeforePublish(now, make), []);
});

test("動画の指示: 300文字まで。空にしたら消す。台本の AI に渡す文（手順が決まっているときは、一言と投稿文に反映させる）", () => {
  reset();
  const id = add();
  assert.throws(() => setVideoNote(id, "あ".repeat(VIDEO_NOTE_MAX + 1)), /300文字まで/);
  assert.throws(() => setVideoNote(id, 3), /文字で/);
  setVideoNote(id, "  見せ場は埃をずるっと取る所。最後は「90%以上汚れを落とすと…？」で終わる  ");
  const p = getProject(id)!;
  assert.equal(p.video_note, "見せ場は埃をずるっと取る所。最後は「90%以上汚れを落とすと…？」で終わる");
  assert.match(videoNoteText(p), /運営者の動画の指示（見せ場・終わり方。台本に反映する）: 見せ場は埃をずるっと/);
  assert.match(videoNoteText(p, true), /手順は変えられないので、一言と投稿文に反映する/);
  setVideoNote(id, " ");
  assert.equal(getProject(id)!.video_note, null);
  assert.equal(videoNoteText(getProject(id)!), "");
});

test("動画の確かめ: 設定でオフにすると、前と同じく動画を待たずに公開し、公開の前に動画も作らない", async () => {
  reset();
  saveSettings({ videoBeforePublish: false });
  try {
    const id = add();
    assert.equal(needsVideoConfirm(getProject(id)!), false);
    const ap = addPublishApproval(id, Date.now() - 2 * 3_600_000);
    assert.deepEqual(prepareVideosBeforePublish(Date.now(), async () => undefined), []);
    await decide(ap, "approve", undefined, { publishAt: "ai" });
    db().prepare("UPDATE projects SET publish_at = ?, publish_at_by = 'human' WHERE id = ?").run(toDbTime(Date.now() - 60_000), id);
    assert.equal(await publishScheduledDue(), 1);
  } finally {
    saveSettings({ videoBeforePublish: true });
  }
});

test("動画の確かめ: カードの動画が替わって承認を断ったときは、ツールに添えた AI への指示も承認しない（手元のレビューの指摘）", async () => {
  reset();
  const html = '<div id="a"></div><script>window.labAi && window.labAi.ask("x")</script>';
  const needs = JSON.stringify([{ kind: "ai", what: "あだ名を付ける", why: "入力ごとに変えるため" }]);
  const id = add();
  db().prepare("UPDATE projects SET needs = ?, needs_done = 1, lp = ? WHERE id = ?").run(needs, JSON.stringify({ headline: "h", tool: { html, shareText: "s" } }), id);
  replaceAiSpec(id, html, { instruction: "入力された名前に、あだ名を1つ付ける", inputMax: 40, outputMax: 80 });
  const digest = currentAiDigest(getProject(id)!)!;
  const seen = addVideo(id, 3);
  addVideo(id, 3, { source: "routine" });
  const ap = addPublishApproval(id);
  await assert.rejects(decide(ap, "approve", undefined, { publishAt: "ai", aiDigest: digest, videoId: seen }), /動画が替わりました/);
  assert.equal(aiSpecFor(id, html)?.approved, false);
  assert.equal(db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(ap), "pending");
});
