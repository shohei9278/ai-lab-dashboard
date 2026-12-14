import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { promoObserveLeft, promoStoppedFor, promoStops, promoStopsText, reserveObserve, settleObserve } from "../src/lib/promoStop";
import { attributePosts } from "../src/lib/sns";
import { postAllowed } from "../src/lib/snsApi";

const project = (kind: string, aim: string | null) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)").run(kind, aim).lastInsertRowid);
let code = 0;
const post = (pid: number, platform: string, visits: number, conversions: number, ago = "-1 days") =>
  Number(db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, visits, conversions) VALUES (?, ?, ?, '本文', 'posted', 'ai', datetime('now', ?), ?, ?, ?)")
    .run(pid, platform, `s${++code}`, ago, `https://example.com/${code}`, visits, conversions).lastInsertRowid);

const reset = () => {
  db().prepare("DELETE FROM sns_posts").run();
  db().prepare("DELETE FROM settings WHERE key = 'promoStops'").run();
  db().prepare("DELETE FROM promo_observe_holds").run();
};

test("直近14日で宣伝10件以上・利用0の場所×案件の型は、自動の宣伝を止め、観測の1件だけ残す（提案箱 #228）", () => {
  reset();
  const play = project("tool", "spread");
  const useful = project("tool", "useful");
  for (let i = 0; i < 10; i++) post(play, "threads", 1, 0, `-${8 + (i % 5)} days`); // 直近7日には投稿がない
  for (let i = 0; i < 9; i++) post(play, "bluesky", 1, 0, "-2 days"); // 9件はまだ止めない
  for (let i = 0; i < 12; i++) post(useful, "threads", 1, i === 0 ? 1 : 0, "-3 days"); // 利用が出た組は止めない
  post(play, "threads", 5, 0, "-20 days"); // 14日より前は数えない

  const stops = promoStops();
  assert.deepEqual(stops.map((s) => `${s.platform}:${s.type}:${s.posts}`), ["threads:play:10"]);
  // 直近7日に投稿がないので、観測の1件はまだ出せる
  assert.equal(promoObserveLeft("threads", "play"), 1);
  assert.equal(promoStoppedFor("threads", play), null);
  assert.equal(postAllowed("threads", "promo", play), true);
  assert.match(promoStopsText(), /Threads×遊ぶツール: .*から止めている（止めたとき: 直近14日で投稿10件・訪問10人・登録・利用0）・観測の1件: 今週はまだ使っていない/);

  // 観測の1件を出したら、直近7日はもう出さない
  post(play, "threads", 0, 0, "-1 hours");
  assert.equal(promoObserveLeft("threads", "play"), 0);
  assert.ok(promoStoppedFor("threads", play));
  assert.equal(postAllowed("threads", "promo", play), false);
  assert.equal(postAllowed("threads", "promo"), true); // 案件を渡さないときは止めない（場所ごとの設定だけ）
  assert.equal(postAllowed("threads", "promo", useful), true); // ほかの型は止めない
  assert.equal(postAllowed("bluesky", "promo", play), true);
  assert.equal(postAllowed("threads", "plain"), true); // 普通の投稿は止めない
  assert.match(promoStopsText(), /観測の1件: 今週はもう使った/);
});

test("止めたあと投稿が減って10件を下回っても止めたまま。利用が1件でも出たら元に戻す（提案箱 #228）", () => {
  reset();
  const play = project("tool", "return");
  const ids = Array.from({ length: 10 }, () => post(play, "bluesky", 1, 0, "-10 days"));
  assert.equal(promoStops().length, 1);
  // 古い投稿が14日の外に出て、直近14日は観測の1件だけになっても、止めたまま
  db().prepare("UPDATE sns_posts SET posted_at = datetime('now', '-20 days') WHERE id IN (" + ids.join(",") + ")").run();
  post(play, "bluesky", 1, 0, "-2 days");
  assert.equal(promoStops().length, 1);
  assert.equal(postAllowed("bluesky", "promo", play), false);
  // 直近14日に投稿がまったくなくても、止めたまま
  db().prepare("DELETE FROM sns_posts WHERE posted_at >= datetime('now', '-14 days')").run();
  assert.equal(promoStops().length, 1);
  // 観測の投稿から利用が出たら戻す
  post(play, "bluesky", 1, 1, "-1 days");
  assert.deepEqual(promoStops(), []);
  assert.equal(postAllowed("bluesky", "promo", play), true);
  assert.equal(promoStopsText(), "");
  // 経過に、止めた・戻したを残す
  const logs = db().prepare("SELECT message FROM events WHERE kind = 'promo-stop' ORDER BY id").pluck().all() as string[];
  assert.ok(logs.some((m) => /Bluesky×遊ぶツールの自動の宣伝を止めました/.test(m)));
  assert.ok(logs.some((m) => /Bluesky×遊ぶツールで登録・利用が出たので、自動の宣伝を止めるのをやめ/.test(m)));
});

test("観測の1件は、空きの確かめと予約を一度に行い、重なった2件目は送らない。送らなかったら予約を外す（PR #425 のレビューの指摘）", () => {
  reset();
  const play = project("tool", "spread");
  const useful = project("tool", "useful");
  for (let i = 0; i < 10; i++) post(play, "threads", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  assert.equal(reserveObserve("threads", useful, 9001), "free"); // 止めていない組は予約しない
  // 公開時の宣伝と計画の予定が重なっても、先に予約したほうだけが送れる
  assert.equal(reserveObserve("threads", play, 9002), "held");
  assert.equal(reserveObserve("threads", play, 9003), "full");
  assert.equal(promoObserveLeft("threads", "play"), 0);
  assert.equal(postAllowed("threads", "promo", play), false);
  // 送れなかったら予約を外し、次が使える
  settleObserve(9002, false, null);
  assert.equal(promoObserveLeft("threads", "play"), 1);
  // 送れて URL が分からなかったときは、予約を残して観測の1件に数える
  assert.equal(reserveObserve("threads", play, 9004), "held");
  settleObserve(9004, true, null);
  assert.equal(reserveObserve("threads", play, 9005), "full");
  db().prepare("DELETE FROM promo_observe_holds").run();
  // 送っている途中の予約は1時間で切れる
  assert.equal(reserveObserve("threads", play, 9006), "held");
  db().prepare("UPDATE promo_observe_holds SET created_at = datetime('now', '-2 hours')").run();
  assert.equal(reserveObserve("threads", play, 9007), "held");
});

test("URL のない「出した」行は、止める判定と同じく、観測の1件にも数えない（PR #425 のレビューの指摘）", () => {
  reset();
  const play = project("tool", "spread");
  for (let i = 0; i < 10; i++) post(play, "bluesky", 1, 0, "-10 days");
  const id = post(play, "bluesky", 0, 0, "-1 hours");
  db().prepare("UPDATE sns_posts SET post_url = NULL WHERE id = ?").run(id);
  assert.equal(promoStops().length, 1);
  assert.equal(promoObserveLeft("bluesky", "play"), 1);
  assert.match(promoStopsText(), /観測の1件: 今週はまだ使っていない/);
});

test("止めた組は、元の宣伝の投稿日が14日より前でも、直近14日に登録・利用が出たら戻す（PR #425 のレビューの指摘）", () => {
  reset();
  const play = project("tool", "spread");
  const ids = Array.from({ length: 10 }, () => post(play, "threads", 1, 0, "-10 days"));
  assert.equal(promoStops().length, 1);
  db().prepare(`UPDATE sns_posts SET posted_at = datetime('now', '-15 days') WHERE id IN (${ids.join(",")})`).run();
  const code = db().prepare("SELECT code FROM sns_posts WHERE id = ?").pluck().get(ids[0]) as string;
  const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  // 20日前の登録・利用は、直近14日の成果ではない
  attributePosts(play, [{ visitor_id: "v", source: code }], [{ visitor_id: "v", day: "2000-01-01" }]);
  assert.equal(db().prepare("SELECT last_conversion_day FROM sns_posts WHERE id = ?").pluck().get(ids[0]), "2000-01-01");
  assert.equal(promoStops().length, 1);
  // 15日前の宣伝から、今日はじめて利用が出たら戻す
  attributePosts(play, [{ visitor_id: "v", source: code }], [{ visitor_id: "v", day: "2000-01-01" }, { visitor_id: "v", day: today }]);
  assert.deepEqual(promoStops(), []);
});
