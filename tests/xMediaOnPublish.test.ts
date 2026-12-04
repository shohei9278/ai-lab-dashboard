import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { db, getSettings, monthSpendUsd, saveSettings } from "../src/lib/db";
import { firstChannelMedia, postXOnPublish } from "../src/lib/sns";
import { postToX, uploadXImage, uploadXVideo } from "../src/lib/xPost";
import { ensurePlayMedia, latestPlayMedia, playShotPath, playVideoPath } from "../src/lib/playVideo";
import { getProject } from "../src/lib/loop";

// 公開したときの X の宣伝に、最初の届け方に合わせて、遊ぶ様子の録画の本物の画面・動画を付ける（12/4 に運営者が決めた）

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

test("公開したときの X の宣伝: 届け方が画像なら、録画の最後の画面を付けて出す。上げられなければ文とリンクだけで出す", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000 });
  const add = (title: string, firstChannel: string) => {
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, first_channel) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?, ?)").run(title, `t${Date.now()}${Math.random()}`.replace(".", ""), firstChannel).lastInsertRowid);
    db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'x', ?, '石を割ると、中から鉱物が出てきます', 'draft', 'ai')").run(id, `c${id}`);
    return id;
  };
  // 録画（確かめが通ったもの）と、その最後の画面
  const id = add("画像つき", "結果・完成見本を見せる切り口で、現像写真画像を添えて投稿する");
  const file = `play-${id}-${Date.now()}000001.mp4`;
  fs.writeFileSync(playVideoPath(file)!, "mp4");
  fs.writeFileSync(playShotPath(file)!, "jpeg-result");
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id, file);
  assert.equal(latestPlayMedia(id, 1)?.shot, playShotPath(file));
  const posted = (pid: number) => db().prepare("SELECT status, post_url FROM sns_posts WHERE project_id = ? AND platform = 'x'").get(pid) as { status: string; post_url: string | null };
  const cost = (pid: number) => (db().prepare("SELECT cost_usd FROM ai_calls WHERE project_id = ? AND purpose = 'Xへの自動投稿' ORDER BY id DESC LIMIT 1").get(pid) as { cost_usd: number } | undefined)?.cost_usd;
  const noon = Date.parse("2026-12-04T12:00:00+09:00");
  const files = [file];
  try {
    await withX((c) => (c.url.endsWith("/2/media/upload") ? { data: { id: "img1" } } : { data: { id: "tw1" } }), async (calls) => {
      await postXOnPublish(getProject(id)!, () => noon, { background: false });
      assert.deepEqual(calls[0].json, { media: Buffer.from("jpeg-result").toString("base64"), media_category: "tweet_image" });
      const tweet = calls.find((c) => c.url.endsWith("/2/tweets"))!;
      assert.deepEqual((tweet.json?.media as { media_ids: string[] }).media_ids, ["img1"]);
      assert.equal(posted(id).status, "posted");
      assert.ok(Math.abs((cost(id) ?? 0) - 0.215) < 1e-9, "リンク付きの投稿 $0.20 と、画像1つ $0.015");
      // もう出した案件には、2回目は出さない
      await postXOnPublish(getProject(id)!, () => noon, { background: false });
      assert.equal(calls.filter((c) => c.url.endsWith("/2/tweets")).length, 1);
    });

    // 画像を上げられないときは、文とリンクだけで出す
    const id2 = add("上げられない", "完成見本の画像を添えて投稿する");
    const file2 = `play-${id2}-${Date.now()}000002.mp4`;
    files.push(file2);
    fs.writeFileSync(playVideoPath(file2)!, "mp4");
    fs.writeFileSync(playShotPath(file2)!, "jpeg");
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id2, file2);
    await withX((c) => (c.url.endsWith("/2/media/upload") ? { errors: [{ message: "no" }] } : { data: { id: "tw2" } }), async (calls) => {
      await postXOnPublish(getProject(id2)!, () => noon, { background: false });
      const tweet = calls.find((c) => c.url.endsWith("/2/tweets"))!;
      assert.equal(tweet.json?.media, undefined);
      assert.equal(posted(id2).status, "posted");
      assert.ok(Math.abs((cost(id2) ?? 0) - 0.2) < 1e-9);
      assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'sns-media-error'").get(id2));
    });

    // 届け方に画像・動画がなければ、録画を作らずに文とリンクだけで出す
    const id3 = add("文だけ", "知人3人に個別リンクで試してもらう");
    await withX(() => ({ data: { id: "tw3" } }), async (calls) => {
      await postXOnPublish(getProject(id3)!, () => noon);
      assert.deepEqual(calls.map((c) => c.url), ["https://api.x.com/2/tweets"]);
      assert.equal(posted(id3).status, "posted");
    });

    // 宣伝を止めている場所には出さない
    saveSettings({ promoOff: "x" });
    const id4 = add("止めている", "画像を添えて");
    await withX(() => ({ data: { id: "tw4" } }), async (calls) => {
      await postXOnPublish(getProject(id4)!, () => noon, { background: false });
      assert.equal(calls.length, 0);
    });
  } finally {
    saveSettings({ promoOff: "" });
    for (const f of files) { fs.rmSync(playVideoPath(f)!, { force: true }); fs.rmSync(playShotPath(f)!, { force: true }); }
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

test("公開時の X の宣伝: 画像を上げている間に宣伝を止めたら送らない。同じ案件を同時に2回は送らない（PR #310 の ai-review の指摘）", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });
  const noon = Date.parse("2026-12-04T12:00:00+09:00");
  const files: string[] = [];
  const add = (title: string) => {
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, first_channel) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?, '完成見本の画像を添えて投稿する')").run(title, `u${Date.now()}${Math.random()}`.replace(".", "")).lastInsertRowid);
    db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'x', ?, '石を割ると、中から鉱物が出てきます', 'draft', 'ai')").run(id, `d${id}`);
    const file = `play-${id}-${Date.now()}000003.mp4`;
    files.push(file);
    fs.writeFileSync(playVideoPath(file)!, "mp4");
    fs.writeFileSync(playShotPath(file)!, "jpeg");
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id, file);
    return id;
  };
  try {
    // 上げている間に、運営者が X の宣伝を止めた
    const id = add("途中で止めた");
    await withX((c) => {
      if (c.url.endsWith("/2/media/upload")) { saveSettings({ promoOff: "x" }); return { data: { id: "m1" } }; }
      return { data: { id: "t1" } };
    }, async (calls) => {
      await postXOnPublish(getProject(id)!, () => noon, { background: false });
      assert.equal(calls.filter((c) => c.url.endsWith("/2/tweets")).length, 0);
      const st = db().prepare("SELECT status FROM sns_posts WHERE project_id = ? AND platform = 'x'").get(id) as { status: string };
      assert.equal(st.status, "draft");
      const cost = db().prepare("SELECT cost_usd, error FROM ai_calls WHERE project_id = ? AND purpose = 'Xへの画像・動画（投稿は見送り）'").get(id) as { cost_usd: number; error: string | null };
      assert.ok(Math.abs(cost.cost_usd - 0.015) < 1e-9 && cost.error === null, "上げた分の費用は残し、失敗の記録にはしない");
      assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'sns-auto' AND message LIKE '%X の宣伝を止めている%'").get(id));
    });
    saveSettings({ promoOff: "" });

    // 同じ案件の公開時の宣伝が同時に2つ動いても、送るのは1回
    const id2 = add("同時に2つ");
    await withX((c) => (c.url.endsWith("/2/media/upload") ? { data: { id: "m2" } } : { data: { id: "t2" } }), async (calls) => {
      await Promise.all([postXOnPublish(getProject(id2)!, () => noon, { background: false }), postXOnPublish(getProject(id2)!, () => noon, { background: false })]);
      assert.equal(calls.filter((c) => c.url.endsWith("/2/tweets")).length, 1);
    });

    // 時刻が22時を過ぎていれば送らない
    const id3 = add("夜");
    await withX(() => ({ data: { id: "t3" } }), async (calls) => {
      await postXOnPublish(getProject(id3)!, () => Date.parse("2026-12-04T22:30:00+09:00"), { background: false });
      assert.equal(calls.length, 0);
    });
  } finally {
    saveSettings({ promoOff: "" });
    for (const f of files) { fs.rmSync(playVideoPath(f)!, { force: true }); fs.rmSync(playShotPath(f)!, { force: true }); }
  }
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

test("公開時の X の宣伝: 上げるのに失敗しても送る直前に確かめ直す。文だけなら画像の分は見込まない。録画の間に新しい版が出たら送らない（PR #310 の ai-review の指摘）", async () => {
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });
  const noon = Date.parse("2026-12-04T12:00:00+09:00");
  const files: string[] = [];
  const add = (title: string, firstChannel: string, withVideo: boolean) => {
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, first_channel) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1, 1, ?, ?)").run(title, `v${Date.now()}${Math.random()}`.replace(".", ""), firstChannel).lastInsertRowid);
    db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'x', ?, '石を割ると、中から鉱物が出てきます', 'draft', 'ai')").run(id, `e${id}`);
    if (withVideo) {
      const file = `play-${id}-${Date.now()}000005.mp4`;
      files.push(file);
      fs.writeFileSync(playVideoPath(file)!, "mp4");
      fs.writeFileSync(playShotPath(file)!, "jpeg");
      db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id, file);
    }
    return id;
  };
  const tweets = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/2/tweets")).length;
  try {
    // 画像を上げるのに失敗している間に22時を過ぎたら、文だけでも送らない
    const id = add("失敗して夜", "完成見本の画像を添えて", true);
    let clock = noon;
    await withX((c) => {
      if (c.url.endsWith("/2/media/upload")) { clock = Date.parse("2026-12-04T22:10:00+09:00"); return { errors: [{ message: "no" }] }; }
      return { data: { id: "t5" } };
    }, async (calls) => {
      await postXOnPublish(getProject(id)!, () => clock, { background: false });
      assert.equal(tweets(calls), 0);
    });

    // 予算の残りが、投稿1件分（$0.20）はあるが画像の分（$0.015）まではないとき: 文だけの案件は出し、画像つきの案件は出さない
    const usdJpy = getSettings().usdJpy;
    saveSettings({ monthlyBudgetJpy: Math.floor((monthSpendUsd() + 0.207) * usdJpy) });
    const plain = add("文だけ", "知人に試してもらう", false);
    const withImage = add("画像つき", "完成見本の画像を添えて", true);
    await withX((c) => (c.url.endsWith("/2/media/upload") ? { data: { id: "m6" } } : { data: { id: "t6" } }), async (calls) => {
      await postXOnPublish(getProject(withImage)!, () => noon, { background: false });
      assert.equal(calls.length, 0, "画像つきは、画像の分まで見込むと予算を超えるので出さない");
      await postXOnPublish(getProject(plain)!, () => noon, { background: false });
      assert.equal(tweets(calls), 1, "文だけなら、投稿の分だけで見込む");
    });
    saveSettings({ monthlyBudgetJpy: 100000 });

    // 画像を上げている間に新しい版が公開されたら、古い版の画面を付けて出さない
    const id3 = add("新しい版", "完成見本の画像を添えて", true);
    await withX((c) => {
      if (c.url.endsWith("/2/media/upload")) { db().prepare("UPDATE projects SET public_version = 2, lp_version = 2 WHERE id = ?").run(id3); return { data: { id: "m7" } }; }
      return { data: { id: "t7" } };
    }, async (calls) => {
      await postXOnPublish(getProject(id3)!, () => noon, { background: false });
      assert.equal(tweets(calls), 0);
      assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND message LIKE '%新しい版が公開された%'").get(id3));
    });
  } finally {
    saveSettings({ monthlyBudgetJpy: 100000 });
    for (const f of files) { fs.rmSync(playVideoPath(f)!, { force: true }); fs.rmSync(playShotPath(f)!, { force: true }); }
  }
});
