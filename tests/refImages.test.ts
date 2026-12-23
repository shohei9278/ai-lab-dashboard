import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { callJsonWithImages, type ClaudeContent } from "../src/lib/ai";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { checkLook, lookGaps, parseLook, REF_GAP, type Look, type LookDeps } from "../src/lib/lookCheck";
import { LOOK_SCORES } from "../src/lib/lookScores";
import { getProject, LEVEL_DESIGN_NOTE, REF_DESIGN_NOTE } from "../src/lib/loop";
import { LEVEL_REF_DAYS, LEVEL_REF_MAX, LEVEL_REF_TRY, levelRefImages, REF_IMAGES_MAX, refImageContent, refImagesFor, viralRefImages, type RefImage } from "../src/lib/viralPosts";

// 切り口を借りた話題作の画像を、設計書と公開前の見た目の確かめに見せる（12/12 に運営者が決めた）

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const addPost = (tweet: string, app: string) => Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, status, analysis) VALUES (?, 'u', 'ok', ?)").run(tweet, JSON.stringify({ app, why: "w" })).lastInsertRowid);
const img = (body = JPEG, type = "image/jpeg") => new Response(body, { status: 200, headers: { "content-type": type } });
const fx = (tweet: object) => new Response(JSON.stringify({ tweet }), { status: 200, headers: { "content-type": "application/json" } });

test("話題作の画像: 投稿ごとに1枚目から順に、全部で2枚まで。X の画像の置き場の画像だけ（動画は止まった1枚）", async () => {
  const a = addPost(`ra${Date.now()}`, "飴細工のゲーム"), b = addPost(`rb${Date.now()}`, "石割り");
  const asked: string[] = [];
  const get = async (u: string) => {
    asked.push(u);
    if (u.endsWith(`/status/${(db().prepare("SELECT tweet_id FROM viral_posts WHERE id = ?").get(a) as { tweet_id: string }).tweet_id}`))
      return fx({ media: { photos: [{ url: "https://pbs.twimg.com/media/a1.jpg?name=orig" }, { url: "https://pbs.twimg.com/media/a2.jpg" }] } });
    if (u.includes("/status/")) return fx({ media: { photos: [{ url: "https://evil.example/x.jpg" }], videos: [{ thumbnail_url: "https://pbs.twimg.com/thumb/b1.jpg" }] } });
    return img();
  };
  const got = await viralRefImages({ viral_refs: JSON.stringify([b, a, 99999]) }, get);
  assert.equal(REF_IMAGES_MAX, 2);
  assert.deepEqual(got.map((x) => [x.postId, x.app]), [[a, "飴細工のゲーム"], [b, "石割り"]]);
  assert.ok(asked.includes("https://pbs.twimg.com/media/a1.jpg?name=small"), "小さいサイズで読む");
  assert.ok(asked.includes("https://pbs.twimg.com/thumb/b1.jpg"), "動画は止まった1枚");
  assert.ok(!asked.some((u) => u.includes("evil.example")), "X の画像の置き場でない画像は読まない");
  assert.ok(!asked.includes("https://pbs.twimg.com/media/a2.jpg"), "2枚で止める");
  // 1つの投稿だけなら、その投稿から2枚
  assert.deepEqual((await viralRefImages({ viral_refs: JSON.stringify([a]) }, get)).length, 2);
  // 読めない・画像でない・参照がないときは、ないものとして進む
  assert.deepEqual(await viralRefImages({ viral_refs: JSON.stringify([a]) }, async () => { throw new Error("通信の失敗"); }), []);
  assert.deepEqual(await viralRefImages({ viral_refs: JSON.stringify([a]) }, async (u) => (u.includes("/status/") ? get(u) : img(Buffer.from("x"), "text/html"))), []);
  assert.deepEqual(await viralRefImages({ viral_refs: null }, get), []);
  assert.deepEqual(await viralRefImages({ viral_refs: "こわれた" }, get), []);
  // AI に見せる形: どの話題作の画像かを前の1行で示す
  const c = refImageContent(got);
  assert.equal(c.length, 4);
  assert.match((c[0] as { text: string }).text, new RegExp(`^話題作${a}（<external>飴細工のゲーム</external>）の投稿の画像:`));
  assert.equal(c[1].type, "image");
});

test("画像つきの JSON: Claude なら画像も見せ、形が崩れたら1回だけ聞き直す。画像がない・Claude でないときは文だけの呼び方にする", async () => {
  const keep = { model: getSettings().loopModel, key: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_API_KEY = "test";
  saveSettings({ loopModel: "claude-opus-5-5" });
  const images: ClaudeContent = [{ type: "text", text: "参考" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA==" } }];
  const isOk = (v: unknown): v is { design: string } => typeof v === "object" && v !== null && typeof (v as { design?: unknown }).design === "string";
  try {
    const seen: { system: string; content: ClaudeContent; modelId?: string }[] = [];
    const answers = ["読めない", '{"design":"設計"}'];
    const out = await callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images }, (async (o: { system: string; content: ClaudeContent; modelId?: string }) => { seen.push(o); return answers[seen.length - 1]; }) as never);
    assert.deepEqual(out, { design: "設計" });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].modelId, "claude-opus-5-5");
    assert.match(seen[0].system, /^S\n\n出力はJSONのみ/);
    assert.deepEqual(seen[0].content, [{ type: "text", text: "U" }, ...images]);
    await assert.rejects(callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images }, (async () => "x") as never), /2回失敗/);
    // 画像がないときは、Claude の画像の呼び方を使わない
    let called = false;
    await callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images: [{ type: "text", text: "参考" }], modelId: "gpt-6.2-sol" }, (async () => { called = true; return ""; }) as never).catch(() => {});
    assert.equal(called, false);
    // Claude でないときも
    await callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images, modelId: "gpt-6.2-sol" }, (async () => { called = true; return ""; }) as never).catch(() => {});
    assert.equal(called, false);
  } finally {
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.key;
  }
  assert.match(REF_DESIGN_NOTE, /仕上がりの水準（質感・動きの細かさ・画面の作り込み）を知るためだけに見る。題材・絵柄・配色・配置・キャラクター・文言はまねしない/);
});

const SCORES = Object.fromEntries(Object.keys(LOOK_SCORES).map((k) => [k, 2])) as Look["scores"];
const answer = (ref?: unknown) => JSON.stringify({ ...SCORES, ...(ref !== undefined ? { ref } : {}) });

test("見た目の確かめ: 話題作の画像を比べる相手として並べ、はっきり及ばない（0）ときだけ直す。比べる画像がなければ今までどおり", async () => {
  // 読み取り: 比べる画像があるときだけ ref を読む（0〜2 か null）
  assert.equal(parseLook(answer(0), 0, true)?.ref, 0);
  assert.equal(parseLook(answer(null), 0, true)?.ref, null);
  for (const bad of [3, -1, 1.5, "0"]) assert.equal(parseLook(answer(bad), 0, true)?.ref, null, `${String(bad)}: 比べられないとして、ほかの答えは使う`);
  assert.equal(parseLook(answer(), 0, true)?.ref, null, "比べる画像があるのに ref がないときは、比べられないとして、ほかの答えは使う");
  assert.equal(parseLook(answer(5), 0, false)?.ref, undefined, "比べる画像がないときは ref を見ない");
  assert.deepEqual(lookGaps({ scores: SCORES, checks: [], ref: 0 }), [REF_GAP]);
  assert.deepEqual(lookGaps({ scores: SCORES, checks: [], ref: 1 }), []);
  assert.deepEqual(lookGaps({ scores: SCORES, checks: [], ref: null }), []);
  assert.match(REF_GAP, /話題作の絵柄・配色・配置はまねしない/);

  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: "<p>x</p>", shareText: "x" } });
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version) VALUES ('飴', 't', 'p', '飴をのばす', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, 1)").run(lp).lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
    const ref: RefImage[] = [{ postId: 7, app: "飴細工", type: "image/jpeg", body: JPEG }];
    const run = async (refs: RefImage[], reply: string, kind: "borrowed" | "level" = "borrowed") => {
      let sys = "", content: ClaudeContent = [];
      const gaps = await checkLook(getProject(id)!, 1, { images: async () => [JPEG], refs: async () => ({ kind, images: refs }), call: (async (o: { system: string; content: ClaudeContent }) => { sys = o.system; content = o.content; return reply; }) as unknown as LookDeps["call"] });
      return { gaps, sys, content };
    };
    const last = () => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").get(id) as { message: string }).message;
    const r = await run(ref, answer(0));
    assert.deepEqual(r.gaps, [REF_GAP]);
    assert.match(r.sys, /ref: 作品の画面の仕上がり（質感・動きの細かさ・画面の作り込み）を、最後に付けた「比べる相手」の画像と比べて/);
    assert.match(r.sys, /"ref":1\}$/);
    assert.equal(r.content.filter((x) => x.type === "image").length, 2, "自分たちの画面と、話題作の画像");
    assert.ok(r.content.some((x) => x.type === "text" && /ここから下は比べる相手: この作品がアイデアの切り口を借りた/.test(x.text)));
    assert.match(last(), /話題作と比べた仕上がり 0\/2。足りない所があります/);
    const saved = JSON.parse((db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").get(id) as { look: string }).look) as { ref: number };
    assert.equal(saved.ref, 0);
    // 似た作品がなく、水準の参考を比べるとき
    const lv = await run(ref, answer(1), "level");
    assert.ok(lv.content.some((x) => x.type === "text" && /ここから下は比べる相手: この作品とは関係のない、同じ面白さの置き場でXで伸びた作品のうち、見た目の作り込みが高いもの/.test(x.text)));
    assert.deepEqual(lv.gaps, []);
    assert.deepEqual((await run(ref, answer(null))).gaps, []);
    assert.match(last(), /話題作と比べた仕上がり 比べられない/);
    const none = await run([], answer());
    assert.deepEqual(none.gaps, []);
    assert.doesNotMatch(none.sys, /ref:/);
    assert.ok(!none.content.some((x) => x.type === "text" && /比べる相手/.test(x.text)));
    assert.doesNotMatch(last(), /話題作と比べた/);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep;
  }
});

test("水準の参考: 似た作品がない「広がる」のツールには、同じ面白さの置き場で作り込みの高い話題作の画像を1枚、いいねの多い順に（題材は参考にさせない）", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  const add = (tweet: string, a: object, likes: number, ago = 1) => Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, status, analysis, likes, at) VALUES (?, 'u', 'ok', ?, ?, datetime('now', ?))").run(tweet, JSON.stringify({ app: tweet, why: "w", ...a }), likes, `-${ago} days`).lastInsertRowid);
  const high = add("hi", { fun: "words", play: { scores: { texture: 3 } } }, 500);
  const pol = add("pol", { fun: "words", polish: "high" }, 300);
  add("big-but-flat", { fun: "words", play: { scores: { texture: 2 } } }, 9000);
  add("other-place", { fun: "look", play: { scores: { texture: 3 } } }, 9000);
  add("old", { fun: "words", play: { scores: { texture: 3 } } }, 9000, LEVEL_REF_DAYS + 5);
  const asked: string[] = [];
  const get = async (u: string) => { asked.push(u); return u.includes("/status/") ? fx({ media: { photos: [{ url: `https://pbs.twimg.com/media/${u.split("/").pop()}.jpg` }] } }) : img(); };
  const p = { aim: "spread", kind: "tool", fun_place: "words" };
  assert.equal(LEVEL_REF_MAX, 1);
  asked.length = 0;
  const got = await levelRefImages(p, get);
  assert.deepEqual(got.map((x) => x.postId), [high]);
  assert.ok(!asked.some((u) => u.endsWith("/pol")), "1枚取れたら、次の投稿は読みに行かない");
  assert.ok(!asked.some((u) => /big-but-flat|other-place|old/.test(u)), "作り込みが高くない・置き場が違う・古い投稿は選ばない");
  // 1枚目が読めなければ、次の投稿へ
  const got2 = await levelRefImages(p, async (u) => (u.endsWith("/hi") ? new Response("", { status: 404 }) : get(u)));
  assert.deepEqual(got2.map((x) => x.postId), [pol]);
  // 上のほうの投稿が読めなくても、下の投稿まで1件ずつ試す（上限 LEVEL_REF_TRY 件）
  assert.equal(LEVEL_REF_TRY, 10);
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 0; i < 4; i++) add(`n${i}`, { fun: "words", polish: "high" }, 1000 - i);
  const fourth = Number((db().prepare("SELECT id FROM viral_posts WHERE tweet_id = 'n3'").get() as { id: number }).id);
  const got3 = await levelRefImages(p, async (u) => (/\/n[012]$/.test(u) ? fx({ media: {} }) : get(u)));
  assert.deepEqual(got3.map((x) => x.postId), [fourth]);
  db().prepare("DELETE FROM viral_posts").run();
  const high2 = add("hi", { fun: "words", play: { scores: { texture: 3 } } }, 500);
  // 「広がる」のツールで、置き場が決まっているときだけ
  for (const q of [{ ...p, aim: "useful" }, { ...p, kind: "lp" }, { ...p, fun_place: null }]) assert.deepEqual(await levelRefImages(q, get), []);
  // 借りた作品があるのに画像を読めないときは、別の作品を探さない
  assert.deepEqual(await refImagesFor({ ...p, viral_refs: JSON.stringify([high2]) }, async () => { throw new Error("通信の失敗"); }), { kind: "borrowed", images: [] });
  // 切り口を借りた作品の画像があれば、そちらを使う。なければ水準の参考
  const borrowed = add("borrowed", { fun: "look" }, 10);
  assert.deepEqual(await refImagesFor({ ...p, viral_refs: JSON.stringify([borrowed]) }, get).then((r) => [r.kind, r.images.map((x) => x.postId)]), ["borrowed", [borrowed]]);
  assert.deepEqual(await refImagesFor({ ...p, viral_refs: null }, get).then((r) => [r.kind, r.images.map((x) => x.postId)]), ["level", [high2]]);
  assert.match(LEVEL_DESIGN_NOTE, /この作品とは関係のない、同じ面白さの置き場でXで伸びた作品のうち、見た目の作り込みが高いもの/);
  assert.match(LEVEL_DESIGN_NOTE, /題材・遊び方・絵柄・配色・配置・キャラクター・文言は参考にしない/);
});

test("画像の読み込みは転送を受けず、渡せない AI のときは読みに行かない（PR #407 の ai-review の指摘）", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/lib/viralPosts.ts", import.meta.url), "utf8");
  assert.match(src, /const fxGet = \(u: string\) => fetch\(u, [^\n]*redirect: "error"/);
  const loop = (await import("node:fs")).readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  // 棚の見本（12/23）があるときと、画像を渡せない AI のときは、話題作の画像を読みに行かない
  assert.match(loop, /const refs: RefSet = shelf\.length \|\| !canSendImages\(\) \? \{ kind: "level", images: \[\] \} : await refImagesFor\(p\)/);
  assert.match(loop, /const shelf = spread && canSendImages\(\) \? gameRefImages\(gameRefsFor\(p\)\) : \[\];/);
  const { canSendImages } = await import("../src/lib/ai");
  const keep = { model: getSettings().loopModel, key: process.env.ANTHROPIC_API_KEY };
  try {
    process.env.ANTHROPIC_API_KEY = "test";
    saveSettings({ loopModel: "gpt-6.2-sol" });
    assert.equal(canSendImages(), false);
    saveSettings({ loopModel: "claude-opus-5-5" });
    assert.equal(canSendImages(), true);
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(canSendImages(), false);
  } finally {
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.key;
  }
});

test("参考の画像で断られたら、画像を外して今までどおりに進める（PR #407 の ai-review の指摘）", async () => {
  const { GuardError } = await import("../src/lib/ai");
  const keep = { model: getSettings().loopModel, key: process.env.ANTHROPIC_API_KEY, fetch: globalThis.fetch };
  process.env.ANTHROPIC_API_KEY = "test";
  saveSettings({ loopModel: "claude-opus-5-5" });
  const images: ClaudeContent = [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA==" } }];
  const isOk = (v: unknown): v is { design: string } => typeof v === "object" && v !== null && typeof (v as { design?: unknown }).design === "string";
  let sent = "";
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent = String(init?.body);
    return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: '{"design":"文だけ"}' }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const out = await callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images }, (async () => { throw new Error("AIの呼び出しに失敗しました: image could not be processed"); }) as never);
    assert.deepEqual(out, { design: "文だけ" });
    assert.doesNotMatch(sent, /"type":"image"/, "画像を外して呼ぶ");
    await assert.rejects(callJsonWithImages({ purpose: "p", system: "S", user: "U", validate: isOk, images }, (async () => { throw new GuardError("今月のAI予算の上限に達しています"); }) as never), /予算/);
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.key;
  }
  // 見た目の確かめ: 参考の画像つきで断られたら、外して聞き直し、今までの確かめは行う
  const k2 = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: "<p>x</p>", shareText: "x" } });
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version) VALUES ('飴2', 't', 'p', '飴', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, 1)").run(lp).lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
    const calls: ClaudeContent[] = [];
    const gaps = await checkLook(getProject(id)!, 1, {
      images: async () => [JPEG],
      refs: async () => ({ kind: "borrowed", images: [{ postId: 1, app: "a", type: "image/jpeg", body: JPEG }] }),
      call: (async (o: { content: ClaudeContent }) => { calls.push(o.content); if (calls.length === 1) throw new Error("image could not be processed"); return JSON.stringify({ ...SCORES, full: 1 }); }) as unknown as LookDeps["call"],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].filter((x) => x.type === "image").length, 2);
    assert.equal(calls[1].filter((x) => x.type === "image").length, 1, "2回目は参考の画像を外す");
    assert.equal(gaps.length, 1, "今までの確かめ（画面の使い方）は行う");
    const msg = (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").get(id) as { message: string }).message;
    assert.doesNotMatch(msg, /話題作と比べた/);
  } finally {
    if (k2 === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = k2;
  }
});
