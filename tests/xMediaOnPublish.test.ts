import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { db, getSettings, monthSpendUsd, saveSettings } from "../src/lib/db";
import { firstChannelMedia, postXOnPublish } from "../src/lib/sns";
import { X_HAND_NOTE, postAllowed, xWaitsForHand } from "../src/lib/snsApi";
import { postToX, uploadXImage, uploadXVideo } from "../src/lib/xPost";
import { ensurePlayMedia, latestPlayMedia, playShotPath, playVideoPath } from "../src/lib/playVideo";
import { asksFirstChannel, getProject } from "../src/lib/loop";

// 公開したときの X の宣伝と、X に画像・動画を上げる部品
// 最初の届け方に画像・動画がある案件は、運営者が手で X に出すまで自動の宣伝をしない（#88 で録画が確かめに通らず、画像が付かなかった。12/4 に運営者が決めた）

const X_ENV = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];
type Call = { url: string; method: string; auth: string; json?: Record<string, unknown>; form?: Record<string, string> };

async function withX<T>(handler: (c: Call) => unknown, fn: (calls: Call[]) => Promise<T>): Promise<T> {
  X_ENV.forEach((k) => { process.env[k] = "test-dummy"; });
  const realFetch = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const c: Call = { url: String(input), method: init?.method ?? "GET", auth: headers.Authorization ?? "" };
    if (typeof init?.body === "string") c.json = JSON.parse(init.body) as Record<string, unknown>;
    if (init?.body instanceof FormData) c.form = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `blob:${(v as Blob).size}`]));
    calls.push(c);
    const body = handler(c);
    return new Response(JSON.stringify(body ?? {}), { status: 200 });
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    X_ENV.forEach((k) => { delete process.env[k]; });
  }
}

test("最初の届け方の文から、付けるもの（動画・画像・なし）を読む", () => {
  assert.equal(firstChannelMedia("夜に『結果・完成見本を見せる』切り口で投稿する（講評が書き込まれた現像写真画像を添えて）"), "image");
  assert.equal(firstChannelMedia("最高レアの断面がゆっくり開く瞬間の6秒動画を添えて自動投稿する"), "video");
  assert.equal(firstChannelMedia("動画と画像の両方"), "video");
  assert.equal(firstChannelMedia("知人3人に個別リンクで試してもらう"), null);
  // 付けない書き方（画面・見本だけ）では、画像付きの手の投稿を頼まない（PR #312 の ai-review の指摘）
  assert.equal(firstChannelMedia("結果画面へのリンクを投稿する"), null);
  assert.equal(firstChannelMedia("完成見本を見せる切り口で投稿する"), null);
  assert.equal(firstChannelMedia("10秒の画面録画と結果カードを見せる"), "video");
  assert.equal(firstChannelMedia(null), null);
});

test("X に画像を上げる: JSON で base64 と tweet_image だけを送り、data.id を返す。投稿には media_ids を付ける", async () => {
  await withX((c) => (c.url.endsWith("/2/media/upload") ? { data: { id: "111" } } : { data: { id: "999" } }), async (calls) => {
    assert.equal(await uploadXImage(Buffer.from("jpeg-bytes")), "111");
    assert.deepEqual(calls[0].json, { media: Buffer.from("jpeg-bytes").toString("base64"), media_category: "tweet_image" });
    assert.match(calls[0].auth, /^OAuth /);
    await postToX("本文\nhttps://example.com/p1", ["111"]);
    assert.deepEqual(calls[1].json, { text: "本文\nhttps://example.com/p1", media: { media_ids: ["111"] } });
    // 付けないときは、今までどおり text だけ
    await postToX("本文");
    assert.deepEqual(calls[2].json, { text: "本文" });
  });
});

test("X に動画を上げる: 始め・送る（4MBずつ）・終わり、X の処理が終わるまで様子を聞く", async () => {
  let status = 0;
  await withX((c) => {
    if (c.url.endsWith("/initialize")) return { data: { id: "222" } };
    if (c.url.endsWith("/finalize")) return { data: { id: "222", processing_info: { state: "pending", check_after_secs: 1 } } };
    if (c.url.includes("command=STATUS")) return { data: { id: "222", processing_info: { state: ++status < 2 ? "in_progress" : "succeeded", check_after_secs: 1 } } };
    return {};
  }, async (calls) => {
    const bytes = Buffer.alloc(9 * 1024 * 1024, 1); // 3回に分けて送る
    const waited: number[] = [];
    assert.equal(await uploadXVideo(bytes, { wait: async (ms) => { waited.push(ms); } }), "222");
    assert.deepEqual(calls[0].json, { media_type: "video/mp4", total_bytes: bytes.length, media_category: "tweet_video" });
    const appends = calls.filter((c) => c.url.endsWith("/222/append"));
    assert.deepEqual(appends.map((c) => c.form?.segment_index), ["0", "1", "2"]);
    assert.equal(appends[0].form?.media, `blob:${4 * 1024 * 1024}`);
    assert.ok(calls.some((c) => c.url.endsWith("/222/finalize") && c.method === "POST"));
    assert.equal(calls.filter((c) => c.url.includes("command=STATUS") && c.method === "GET").length, 2);
    assert.deepEqual(waited, [1000, 1000]);
  });
  // X が処理に失敗したら、上げられなかったことにする
  await withX((c) => (c.url.endsWith("/initialize") ? { data: { id: "333" } } : c.url.endsWith("/finalize") ? { data: { id: "333", processing_info: { state: "failed", error: { message: "bad video" } } } } : {}), async () => {
    await assert.rejects(uploadXVideo(Buffer.alloc(10), { wait: async () => {} }), /処理できませんでした: bad video/);
  });
});

const PUBLISH_COLS = "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, first_channel) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, 1, 1, ?, ?)";
const addLive = (title: string, firstChannel: string, aim = "spread") => {
  const id = Number(db().prepare(PUBLISH_COLS).run(title, aim, `t${Date.now()}${Math.random()}`.replace(".", ""), firstChannel).lastInsertRowid);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'x', ?, '石を割ると、中から鉱物が出てきます', 'draft', 'ai')").run(id, `c${id}`);
  return id;
};
// 公開したときに提案箱へ入れる、最初の届け方のお願い（loop.ts の announcePublish と同じ形）。hand: X に手で出すよう頼んだ印を入れるか
const askHand = (id: number, status = "open", hand = true) =>
  db().prepare("INSERT INTO plan_requests (title, how, status, source, target, scene, project_id) VALUES (?, ?, ?, 'plan', 'human', '公開', ?)").run(`「案件${id}」を、対象の人がいる場所に届ける`, `${hand ? `${X_HAND_NOTE}\n` : ""}Xで画像を添えて投稿する`, status, id);
const posted = (pid: number) => (db().prepare("SELECT status FROM sns_posts WHERE project_id = ? AND platform = 'x'").get(pid) as { status: string }).status;
const tweets = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/2/tweets"));
const noon = Date.parse("2026-12-04T12:00:00+09:00");

test("最初の届け方に画像・動画がある案件は、運営者に頼み、手で出すまで X の自動の宣伝をしない（12/4 に運営者が決めた）", () => {
  // 「広がる」でも、画像・動画があれば頼む。なければ今までどおり頼まない
  assert.equal(asksFirstChannel({ aim: "spread", first_channel: "現像写真画像を添えて投稿する" }), true);
  assert.equal(asksFirstChannel({ aim: "spread", first_channel: "知人3人に個別リンクで試してもらう" }), false);
  assert.equal(asksFirstChannel({ aim: "useful", first_channel: "知人3人に個別リンクで試してもらう" }), true);
  saveSettings({ promoOff: "" });
  const id = addLive("待つ", "10秒の画面録画を見せる投稿をする");
  assert.equal(xWaitsForHand(id), false, "お願いがない（前に公開した案件）なら待たない");
  askHand(id);
  assert.equal(xWaitsForHand(id), true);
  assert.equal(postAllowed("x", "promo", id), false, "毎日の計画の X の宣伝も止まる");
  assert.equal(postAllowed("threads", "promo", id), true, "無料の場所は止めない");
  assert.equal(postAllowed("x", "plain", null), true);
  db().prepare("UPDATE plan_requests SET status = 'done' WHERE project_id = ?").run(id);
  assert.equal(xWaitsForHand(id), false, "済みにしたら始める");
  // X に手で出すよう頼んでいない、前からある最初の届け方のお願いでは止めない（PR #312 の ai-review の指摘）
  const old = addLive("前からのお願い", "完成見本の画像を添えて投稿する", "useful");
  askHand(old, "open", false);
  assert.equal(xWaitsForHand(old), false);
});

test("公開したときの X の宣伝: 運営者の手を待つ案件は出さずに記録を残す。それ以外は文とリンクだけで出す（画像・動画は自動で付けない）", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });
  const cost = (pid: number) => (db().prepare("SELECT cost_usd FROM ai_calls WHERE project_id = ? AND purpose = 'Xへの自動投稿' ORDER BY id DESC LIMIT 1").get(pid) as { cost_usd: number } | undefined)?.cost_usd;
  try {
    const wait = addLive("画像は手で", "結果・完成見本を見せる切り口で、現像写真画像を添えて投稿する");
    askHand(wait);
    await withX(() => ({ data: { id: "tw0" } }), async (calls) => {
      await postXOnPublish(getProject(wait)!, () => noon);
      assert.equal(calls.length, 0);
      assert.equal(posted(wait), "draft");
      assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'sns-auto' AND message LIKE '%手で投稿するのを待ちます%'").get(wait));
    });

    // 前に公開した案件（お願いがない）は、画像を付けずに文とリンクだけで出す
    const old = addLive("前の案件", "完成見本の画像を添えて投稿する");
    await withX(() => ({ data: { id: "tw1" } }), async (calls) => {
      await postXOnPublish(getProject(old)!, () => noon);
      assert.deepEqual(calls.map((c) => c.url), ["https://api.x.com/2/tweets"]);
      assert.equal(tweets(calls)[0].json?.media, undefined);
      assert.equal(posted(old), "posted");
      assert.ok(Math.abs((cost(old) ?? 0) - 0.2) < 1e-9);
      // もう出した案件には、2回目は出さない
      await postXOnPublish(getProject(old)!, () => noon);
      assert.equal(tweets(calls).length, 1);
    });

    // 宣伝を止めている場所には出さない
    saveSettings({ promoOff: "x" });
    const off = addLive("止めている", "知人に試してもらう", "useful");
    await withX(() => ({ data: { id: "tw2" } }), async (calls) => {
      await postXOnPublish(getProject(off)!, () => noon);
      assert.equal(calls.length, 0);
    });
  } finally {
    saveSettings({ promoOff: "" });
  }
});

test("公開時の X の宣伝: 同じ案件を同時に2回は送らない。22時を過ぎたら送らない。予算を超えるなら送らない（PR #310 の ai-review の指摘）", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });
  try {
    const twice = addLive("同時に2つ", "知人に試してもらう", "useful");
    await withX(() => ({ data: { id: "t2" } }), async (calls) => {
      await Promise.all([postXOnPublish(getProject(twice)!, () => noon), postXOnPublish(getProject(twice)!, () => noon)]);
      assert.equal(tweets(calls).length, 1);
    });
    const night = addLive("夜", "知人に試してもらう", "useful");
    await withX(() => ({ data: { id: "t3" } }), async (calls) => {
      await postXOnPublish(getProject(night)!, () => Date.parse("2026-12-04T22:30:00+09:00"));
      assert.equal(calls.length, 0);
    });
    // 予算の残りが投稿1件分（$0.20）に足りなければ出さない
    saveSettings({ monthlyBudgetJpy: Math.floor((monthSpendUsd() + 0.1) * getSettings().usdJpy) });
    const poor = addLive("予算", "知人に試してもらう", "useful");
    await withX(() => ({ data: { id: "t4" } }), async (calls) => {
      await postXOnPublish(getProject(poor)!, () => noon);
      assert.equal(calls.length, 0);
    });
  } finally {
    saveSettings({ monthlyBudgetJpy: 100000 });
  }
});

test("X の動画の処理待ち: 状態のない答えでは使わずに聞き直す。期限を過ぎたら上げられなかったことにする（PR #310 の ai-review の指摘）", async () => {
  let n = 0;
  await withX((c) => {
    if (c.url.endsWith("/initialize")) return { data: { id: "444" } };
    if (c.url.endsWith("/finalize")) return { data: { id: "444", processing_info: { state: "pending", check_after_secs: 1 } } };
    if (c.url.includes("command=STATUS")) return ++n < 3 ? {} : { data: { processing_info: { state: "succeeded" } } };
    return {};
  }, async () => {
    assert.equal(await uploadXVideo(Buffer.alloc(10), { wait: async () => {} }), "444");
    assert.equal(n, 3, "状態のない答え2回では使わず、succeeded まで聞いた");
  });
  await withX((c) => (c.url.endsWith("/initialize") ? { data: { id: "555" } } : c.url.endsWith("/finalize") ? { data: { id: "555", processing_info: { state: "in_progress", check_after_secs: 5 } } } : { data: { processing_info: { state: "in_progress" } } }), async () => {
    const waited: number[] = [];
    await assert.rejects(uploadXVideo(Buffer.alloc(10), { maxWaitMs: 50, wait: async (ms) => { waited.push(ms); await new Promise((r) => setTimeout(r, ms)); } }), /終わりませんでした/);
    assert.ok(waited.every((ms) => ms <= 50), "待つ時間は、期限までの残りに縮める");
  });
});

test("録画の用意: 予算の自動運転が「節約」なら新しくは作らない。最後の画面がない前の録画は、動画の終わりから取り出す", async (t) => {
  saveSettings({ budgetAutopilot: true, monthlyBudgetJpy: 100 });
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version) VALUES ('節約', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1)").run().lastInsertRowid);
  db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd) VALUES (?, '試し', 'claude', 0, 0, 100)").run(id);
  try {
    await assert.rejects(ensurePlayMedia(id, 1, "image"), /節約/);
  } finally {
    db().prepare("DELETE FROM ai_calls WHERE project_id = ?").run(id);
    saveSettings({ budgetAutopilot: false, monthlyBudgetJpy: 100000 });
  }
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  const file = `play-${id}-${Date.now()}000004.mp4`;
  const video = playVideoPath(file)!;
  spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=30", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id, file);
  try {
    assert.equal(latestPlayMedia(id, 1)?.shot, null);
    const got = await ensurePlayMedia(id, 1, "image");
    assert.equal(got.shot, playShotPath(file));
    assert.ok(fs.statSync(got.shot!).size > 0);
  } finally {
    fs.rmSync(video, { force: true });
    fs.rmSync(playShotPath(file)!, { force: true });
  }
});

test("X の動画の「終わり」の答えが読めないときは、上げられなかったことにする（PR #310 の ai-review の指摘）", async () => {
  await withX((c) => (c.url.endsWith("/initialize") ? { data: { id: "666" } } : {}), async () => {
    await assert.rejects(uploadXVideo(Buffer.alloc(10), { wait: async () => {} }), /動画を上げられません/);
  });
});

