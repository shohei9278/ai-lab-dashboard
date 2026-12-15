import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { promoObserveLeft, promoStoppedFor, promoStops, promoStopsText, reserveObserve, settleObserve } from "../src/lib/promoStop";
import { attributePosts, postPromo } from "../src/lib/sns";
import { AUTO_PLATFORMS, postAllowed, type Posted } from "../src/lib/snsApi";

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
  assert.deepEqual(reserveObserve("threads", useful, 9001), { state: "free", token: null }); // 止めていない組は予約しない
  // 公開時の宣伝と計画の予定が重なっても、先に予約したほうだけが送れる
  const first = reserveObserve("threads", play, 9002);
  assert.equal(first.state, "held");
  assert.equal(reserveObserve("threads", play, 9003).state, "full");
  assert.equal(promoObserveLeft("threads", "play"), 0);
  assert.equal(postAllowed("threads", "promo", play), false);
  // 送れなかったら予約を外し、次が使える
  settleObserve(first.token!, false, null);
  assert.equal(promoObserveLeft("threads", "play"), 1);
  // 送れて URL が分からなかったときは、予約を残して観測の1件に数える
  const second = reserveObserve("threads", play, 9004);
  assert.equal(second.state, "held");
  settleObserve(second.token!, true, null);
  assert.equal(reserveObserve("threads", play, 9005).state, "full");
  db().prepare("DELETE FROM promo_observe_holds").run();
  // 結果を確定できていない予約も、1時間では切れず、7日の間は数える（PR #425 のレビューの指摘）
  assert.equal(reserveObserve("threads", play, 9006).state, "held");
  db().prepare("UPDATE promo_observe_holds SET created_at = datetime('now', '-6 days')").run();
  assert.equal(reserveObserve("threads", play, 9007).state, "full");
  db().prepare("UPDATE promo_observe_holds SET created_at = datetime('now', '-8 days')").run();
  assert.equal(reserveObserve("threads", play, 9008).state, "held");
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

// 送る処理の途中で失敗したときの、観測の1件の予約と X の送信中の印（PR #425 のレビューの指摘）
const xSendingSet = () => (globalThis as { __aiLabXSending?: Set<number> }).__aiLabXSending ?? new Set<number>();
const publicProject = () => {
  saveSettings({ lpBaseUrl: "https://example.com" });
  const id = project("tool", "spread");
  db().prepare("UPDATE projects SET public_slug = ?, public_version = 1, lp_version = 1 WHERE id = ?").run(`s${id}x${code}`, id);
  return id;
};
const draft = (pid: number, platform: string) =>
  Number(db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, ?, ?, '短い本文', 'draft', 'ai')").run(pid, platform, `d${++code}`).lastInsertRowid);
const withPost = async (platform: "x" | "threads", fn: Posted | (() => never), body: () => Promise<void>) => {
  const def = AUTO_PLATFORMS[platform];
  const orig = def.post;
  def.post = async () => (typeof fn === "function" ? fn() : fn);
  try { await body(); } finally { def.post = orig; }
};
const holds = () => db().prepare("SELECT post_id, used FROM promo_observe_holds").all() as { post_id: number; used: number }[];

test("送れたあと投稿の行の書き込みに失敗しても、観測の1件の予約を外さず、7日数える（PR #425 のレビューの指摘）", async () => {
  reset();
  const pid = publicProject();
  for (let i = 0; i < 10; i++) post(pid, "threads", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  const id = draft(pid, "threads");
  db().exec("CREATE TEMP TRIGGER fail_post BEFORE UPDATE OF post_url ON sns_posts BEGIN SELECT RAISE(ABORT, 'disk busy'); END");
  try {
    await withPost("threads", { url: "https://threads.net/p/1" }, async () => {
      await assert.rejects(postPromo(pid, "threads", ""), /disk busy/);
    });
  } finally {
    db().exec("DROP TRIGGER fail_post");
  }
  assert.deepEqual(holds(), [{ post_id: id, used: 1 }]);
  assert.equal(promoObserveLeft("threads", "play"), 0);
  assert.equal(postAllowed("threads", "promo", pid), false);
});

test("送信が例外になったときは、送れたかもしれないとして予約を7日残す（PR #425 の協議の指摘）。予約・確定の書き込みが例外になっても、X の送信中の印は残さない（PR #425 のレビューの指摘）", async () => {
  reset();
  const pid = publicProject();
  for (let i = 0; i < 10; i++) post(pid, "x", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  draft(pid, "x");
  // 送る途中で例外になったら、相手が受け取ったあとに通信が切れたこともあるので、予約を外さず、送れたかもしれないとして7日数える
  await withPost("x", () => { throw new Error("socket hang up"); }, async () => {
    assert.equal(await postPromo(pid, "x", ""), null);
  });
  assert.equal(holds().length, 1);
  assert.equal(holds()[0].used, 1);
  assert.equal(promoObserveLeft("x", "play"), 0);
  assert.equal(xSendingSet().has(pid), false);
  db().exec("DELETE FROM promo_observe_holds");
  // 予約の書き込みが例外になっても、印を外す
  db().exec("CREATE TEMP TRIGGER fail_hold BEFORE INSERT ON promo_observe_holds BEGIN SELECT RAISE(ABORT, 'locked'); END");
  try {
    await withPost("x", { url: "https://x.com/i/web/status/1" }, async () => {
      await assert.rejects(postPromo(pid, "x", ""), /locked/);
    });
  } finally {
    db().exec("DROP TRIGGER fail_hold");
  }
  assert.equal(xSendingSet().has(pid), false);
  // 送れたか分からないときの予約の確定が例外になっても、印を外す
  db().exec("CREATE TEMP TRIGGER fail_release BEFORE UPDATE ON promo_observe_holds BEGIN SELECT RAISE(ABORT, 'locked'); END");
  try {
    await withPost("x", () => { throw new Error("rate limited"); }, async () => {
      await assert.rejects(postPromo(pid, "x", ""), /locked/);
    });
  } finally {
    db().exec("DROP TRIGGER fail_release");
  }
  assert.equal(xSendingSet().has(pid), false);
});

test("同じ投稿で、予約できなかった呼び出しは、先に予約した呼び出しの予約を消さない（PR #425 のレビューの指摘）", async () => {
  reset();
  const pid = publicProject();
  for (let i = 0; i < 10; i++) post(pid, "threads", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  draft(pid, "threads");
  // 先の呼び出しが送っている途中（予約したまま）に、後の呼び出しが同じ下書きで送ろうとする
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const orig = AUTO_PLATFORMS.threads.post;
  let calls = 0;
  AUTO_PLATFORMS.threads.post = async () => { calls++; await gate; return { url: "https://threads.net/p/1" }; };
  try {
    const firstSend = postPromo(pid, "threads", "");
    await new Promise((r) => setImmediate(r));
    assert.equal(holds().length, 1);
    assert.equal(await postPromo(pid, "threads", ""), null); // 後の呼び出しは full で送らない
    assert.equal(holds().length, 1); // 先の予約は残っている
    assert.equal(promoObserveLeft("threads", "play"), 0);
    release();
    await firstSend;
  } finally {
    AUTO_PLATFORMS.threads.post = orig;
  }
  assert.equal(calls, 1);
});

test("送れたあと、投稿の結果の保存と予約の確定が両方失敗しても、予約は7日の間、観測の1件に数える（PR #425 のレビューの指摘）", async () => {
  reset();
  const pid = publicProject();
  for (let i = 0; i < 10; i++) post(pid, "threads", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  const id = draft(pid, "threads");
  db().exec("CREATE TEMP TRIGGER fail_post BEFORE UPDATE OF post_url ON sns_posts BEGIN SELECT RAISE(ABORT, 'disk busy'); END");
  db().exec("CREATE TEMP TRIGGER fail_settle BEFORE UPDATE ON promo_observe_holds BEGIN SELECT RAISE(ABORT, 'disk busy'); END");
  try {
    await withPost("threads", { url: "https://threads.net/p/1" }, async () => {
      await assert.rejects(postPromo(pid, "threads", ""), /disk busy/);
    });
  } finally {
    db().exec("DROP TRIGGER fail_post");
    db().exec("DROP TRIGGER fail_settle");
  }
  assert.deepEqual(holds(), [{ post_id: id, used: 0 }]);
  // 1時間を過ぎても、枠は空かない
  db().prepare("UPDATE promo_observe_holds SET created_at = datetime('now', '-2 hours')").run();
  assert.equal(promoObserveLeft("threads", "play"), 0);
  assert.equal(postAllowed("threads", "promo", pid), false);
});

test("送っている間に投稿の行が消えていたら、URL があっても予約を消さず、7日数える（PR #425 の協議の指摘）", async () => {
  reset();
  const pid = publicProject();
  for (let i = 0; i < 10; i++) post(pid, "threads", 1, 0, "-10 days");
  assert.equal(promoStops().length, 1);
  const id = draft(pid, "threads");
  await withPost("threads", () => {
    db().prepare("DELETE FROM sns_posts WHERE id = ?").run(id);
    return { url: "https://threads.net/p/2" } as never;
  }, async () => {
    await postPromo(pid, "threads", "");
  });
  assert.deepEqual(holds(), [{ post_id: id, used: 1 }]);
  assert.equal(promoObserveLeft("threads", "play"), 0);
});
