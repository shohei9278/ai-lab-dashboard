import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { WANT_IMAGES_RULE, generateWantedAssets, parseWantImages, queueWants, routineWants } from "../src/lib/assetImages";
import { fetchStock, pickStock, readCapped } from "../src/lib/stockAssets";
import { toolAssets, toolCredits, toolFiles } from "../src/lib/toolAssets";

// Poly Haven（CC0）から、景色（HDR）と写真の質感を取る（12/25。docs/design-graphics-assets.md の道B）

const HDR = Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n12345678", "latin1");
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const HDRIS = {
  brown_photostudio_02: { name: "Brown Photostudio 02", categories: ["indoor", "studio"], tags: ["photo", "studio"], download_count: 9000 },
  shanghai_bund: { name: "Shanghai Bund", categories: ["outdoor", "urban", "night"], tags: ["city", "river", "lights"], download_count: 5000 },
  dikhololo_night: { name: "Dikhololo Night", categories: ["outdoor", "night", "nature"], tags: ["stars", "city lights"], download_count: 8000 },
};
const TEXTURES = { red_brick_03: { name: "Red Brick 03", categories: ["brick", "wall"], tags: ["red", "old"], download_count: 100 } };
const DL = "https://dl.polyhaven.org/file/ph-assets";
// Poly Haven の API と置き場のまね。呼ばれた URL を残す
const fakeHaven = (o: { files?: Record<string, unknown> } = {}) => {
  const urls: string[] = [];
  const f = (async (u: string) => {
    urls.push(u);
    if (u === "https://api.polyhaven.com/assets?type=hdris") return Response.json(HDRIS);
    if (u === "https://api.polyhaven.com/assets?type=textures") return Response.json(TEXTURES);
    const id = u.match(/\/files\/(\w+)$/)?.[1];
    if (id) return Response.json(o.files?.[id] ?? (id in HDRIS ? { hdri: { "1k": { hdr: { url: `${DL}/HDRIs/hdr/1k/${id}_1k.hdr` } } } } : { Diffuse: { "1k": { jpg: { url: `${DL}/Textures/jpg/1k/${id}/${id}_diff_1k.jpg` } } }, nor_gl: { "1k": { jpg: { url: `${DL}/Textures/jpg/1k/${id}/${id}_nor_gl_1k.jpg` } } } }));
    if (u.endsWith(".hdr")) return new Response(new Uint8Array(HDR));
    if (u.endsWith(".jpg")) return new Response(new Uint8Array(JPG));
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, urls };
};
const addProject = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('夜の街', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run().lastInsertRowid);
const clearWants = () => db().prepare("UPDATE asset_wants SET status = 'skipped' WHERE status IN ('waiting', 'working')").run();
// 素材の置き場（Supabase）のまね。上げた先の名前を残す
const withStore = async (fn: (uploaded: string[]) => Promise<void>, patch: Parameters<typeof saveSettings>[0] = {}) => {
  const keep = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, fetch: globalThis.fetch, s: getSettings() };
  process.env.SUPABASE_URL = "https://abc.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  const uploaded: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => {
    const url = String(u instanceof Request ? u.url : u);
    if (!url.startsWith("https://abc.supabase.co/")) throw new Error(`外に出ていく: ${url}`);
    uploaded.push(url);
    return Response.json({ Key: "lp-images/x", Id: "1" });
  }) as typeof fetch;
  saveSettings({ killSwitch: false, assetImagesAuto: true, ...patch });
  try { await fn(uploaded); } finally {
    globalThis.fetch = keep.fetch;
    if (keep.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = keep.url;
    if (keep.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = keep.key;
    saveSettings({ killSwitch: keep.s.killSwitch, assetImagesAuto: keep.s.assetImagesAuto });
  }
};

test("要る画像: stock: polyhaven は prompt なしで読む。素材だけ・質感の写真は地図の種類が要る", () => {
  const got = parseWantImages([
    { name: "sky", kind: "asset", use: "夜の街の光", stock: "polyhaven", type: "hdri", query: "night city" },
    { name: "wall", stock: "polyhaven", type: "texture", map: "nor_gl", query: "red brick wall" },
    { name: "nomap", stock: "polyhaven", type: "texture", query: "brick" },
    { name: "badmap", stock: "polyhaven", type: "texture", map: "color", query: "brick" },
    { name: "asref", kind: "ref", stock: "polyhaven", type: "hdri", query: "studio" },
    { name: "noquery", stock: "polyhaven", type: "hdri", query: " " },
    { name: "other", stock: "sketchfab", type: "hdri", query: "x", prompt: "x" },
    { name: "model", stock: "polyhaven", type: "model", query: "chair" },
  ]);
  assert.deepEqual(got.map((w) => [w.name, w.kind, w.stock]), [
    ["sky", "asset", { type: "hdri", query: "night city", map: null }],
    ["wall", "asset", { type: "texture", query: "red brick wall", map: "nor_gl" }],
  ]);
  assert.equal(got[0].prompt, "Poly Haven の景色（HDR）「night city」");
  assert.equal(got[0].use, "夜の街の光");
  // 設計書の決まりに、頼み方を書く
  assert.match(WANT_IMAGES_RULE, /Poly Haven（CC0・無料）から取れる/);
  assert.match(WANT_IMAGES_RULE, /"stock":"polyhaven","type":"texture","map":"nor_gl"/);
});

test("探す: 名前がそのまま合えばそれ。言葉なら半分以上が合うもののうち、よく使われているもの", () => {
  assert.equal(pickStock(HDRIS, "brown_photostudio_02"), "brown_photostudio_02");
  assert.equal(pickStock(HDRIS, "Brown Photostudio 02"), "brown_photostudio_02");
  // night と city の両方に合う2つのうち、よく使われている方
  assert.equal(pickStock(HDRIS, "night city"), "dikhololo_night");
  assert.equal(pickStock(HDRIS, "city river at night"), "shanghai_bund");
  // 言葉の半分に届かない・何も合わない
  assert.equal(pickStock(HDRIS, "snow mountain forest"), null);
  assert.equal(pickStock(HDRIS, "!!"), null);
  // 複数形・単数形の違いは合う
  assert.equal(pickStock(TEXTURES, "red bricks"), "red_brick_03");
});

test("取る: Poly Haven の置き場の URL だけを取る。地図がない・ほかの場所を指すときは断る", async () => {
  const { f, urls } = fakeHaven();
  const cache = new Map();
  const sky = await fetchStock({ type: "hdri", query: "night city", map: null }, { fetchImpl: f, cache });
  assert.equal(sky.id, "dikhololo_night");
  assert.ok(sky.bytes.equals(HDR));
  assert.ok(urls.includes(`${DL}/HDRIs/hdr/1k/dikhololo_night_1k.hdr`));
  // 一覧は1回の見回りで1度だけ読む
  await fetchStock({ type: "hdri", query: "studio", map: null }, { fetchImpl: f, cache });
  assert.equal(urls.filter((u) => u.includes("assets?type=hdris")).length, 1);
  await assert.rejects(fetchStock({ type: "texture", query: "red brick", map: "rough" }, { fetchImpl: f }), /1k の rough の写真がありません/);
  await assert.rejects(fetchStock({ type: "hdri", query: "snow", map: null }, { fetchImpl: f }), /「snow」に合う景色が見つかりませんでした/);
  const evil = fakeHaven({ files: { shanghai_bund: { hdri: { "1k": { hdr: { url: "https://evil.example.com/x.hdr" } } } } } });
  await assert.rejects(fetchStock({ type: "hdri", query: "shanghai_bund", map: null }, { fetchImpl: evil.f }), /1k の HDR がありません/);
  assert.ok(!evil.urls.some((u) => u.includes("evil")));
});

test("見回り: Poly Haven から取って素材に入れる。入手先と権利を書き、画像AIの費用には数えない", async () => {
  clearWants();
  const id = addProject();
  const { f } = fakeHaven();
  await withStore(async (uploaded) => {
    queueWants(id, null, parseWantImages([
      { name: "sky", use: "夜の街の光", stock: "polyhaven", type: "hdri", query: "night city" },
      { name: "wall_nor", stock: "polyhaven", type: "texture", map: "nor_gl", query: "red brick" },
      { name: "nothing", stock: "polyhaven", type: "hdri", query: "snow mountain forest" },
    ]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, draw: async () => { throw new Error("画像AIは呼ばない"); } }), 2);
    assert.equal(uploaded.length, 2);
  });
  const wants = db().prepare("SELECT name, status, error, result FROM asset_wants WHERE project_id = ? ORDER BY id").all(id) as { name: string; status: string; error: string | null; result: string | null }[];
  assert.deepEqual(wants.map((w) => [w.name, w.status]), [["sky", "done"], ["wall_nor", "done"], ["nothing", "failed"]]);
  assert.match(wants[2].error!, /見つかりませんでした/);
  assert.ok(wants[0].result);
  const assets = toolAssets(id);
  assert.deepEqual(assets.map((a) => [a.name, a.type, a.source, a.credit, a.note]), [
    ["sky", "image/vnd.radiance", "stock", "Poly Haven・CC0（dikhololo_night）", "夜の街の光"],
    ["wall_nor", "image/jpeg", "stock", "Poly Haven・CC0（red_brick_03）", null],
  ]);
  assert.deepEqual(Object.keys(toolFiles(id) ?? {}), ["sky"]);
  assert.deepEqual(toolCredits(id), ["sky: Poly Haven・CC0（dikhololo_night）", "wall_nor: Poly Haven・CC0（red_brick_03）"]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ?").get(id) as { n: number }).n, 0);
  const events = (db().prepare("SELECT message FROM events WHERE project_id = ? ORDER BY id").all(id) as { message: string }[]).map((e) => e.message).join("\n");
  assert.match(events, /Poly Haven（CC0）から取る素材を頼みました（設計書）: sky（Poly Haven の景色（HDR）「night city」）/);
  assert.match(events, /Poly Haven から取ったツールの素材「sky」/);
  assert.match(events, /Poly Haven から素材「nothing」を取れませんでした/);
});

test("見回り: 設定で止めた・置き場がない・開発待ちが終わったときは取らない", async () => {
  clearWants();
  const id = addProject();
  const { f, urls } = fakeHaven();
  await withStore(async () => {
    queueWants(id, null, parseWantImages([{ name: "sky", stock: "polyhaven", type: "hdri", query: "studio" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f }), 0);
  }, { assetImagesAuto: false });
  assert.match((db().prepare("SELECT error FROM asset_wants WHERE project_id = ?").get(id) as { error: string }).error, /要る画像を自動で作る/);
  // 置き場がない
  const keep = { url: process.env.SUPABASE_URL };
  delete process.env.SUPABASE_URL;
  try {
    queueWants(id, null, parseWantImages([{ name: "sky2", stock: "polyhaven", type: "hdri", query: "studio" }]), "design");
    await generateWantedAssets({ fetchImpl: f });
  } finally { if (keep.url !== undefined) process.env.SUPABASE_URL = keep.url; }
  assert.match((db().prepare("SELECT error FROM asset_wants WHERE project_id = ? AND name = 'sky2'").get(id) as { error: string }).error, /Supabase/);
  // 開発待ちが終わった
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'dev', 't', 'b', 'decided')").run(id).lastInsertRowid);
  queueWants(id, ap, parseWantImages([{ name: "sky3", stock: "polyhaven", type: "hdri", query: "studio" }]), "routine");
  await withStore(async () => { await generateWantedAssets({ fetchImpl: f }); });
  assert.equal((db().prepare("SELECT status FROM asset_wants WHERE project_id = ? AND name = 'sky3'").get(id) as { status: string }).status, "skipped");
  assert.equal(urls.length, 0);
  assert.equal(toolAssets(id).length, 0);
});

test("ルーティン: 作る途中でも Poly Haven の素材を頼める", () => {
  clearWants();
  const id = addProject();
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'dev', 't', 'b', 'pending')").run(id).lastInsertRowid);
  const got = routineWants(id, ap, [{ name: "floor", stock: "polyhaven", type: "texture", map: "diff", query: "wood floor" }]);
  assert.deepEqual(got.map((w) => [w.name, w.stock?.map]), [["floor", "diff"]]);
  assert.equal((db().prepare("SELECT stock FROM asset_wants WHERE id = ?").get(got[0].id) as { stock: string }).stock, JSON.stringify({ type: "texture", query: "wood floor", map: "diff" }));
  assert.throws(() => routineWants(id, ap, [{ name: "x", stock: "polyhaven", type: "texture", query: "wood" }]), /stock: "polyhaven"・type・query（texture は map も）/);
});

test("取り方: 転送には付いていかず、上限を超えるファイルは読み切る前にやめる（PR #545 の ai-review の指摘）", async () => {
  const opts: (RequestInit | undefined)[] = [];
  const { f } = fakeHaven();
  const spy = (async (u: string, o?: RequestInit) => { opts.push(o); return f(u, o); }) as unknown as typeof fetch;
  await fetchStock({ type: "hdri", query: "studio", map: null }, { fetchImpl: spy });
  assert.ok(opts.length >= 3 && opts.every((o) => o?.redirect === "error"));
  // 大きさを先に名乗った返事は、読まずに断る
  await assert.rejects(readCapped(new Response("x", { headers: { "content-length": "999" } }), 10), /大きすぎます/);
  // 名乗らない返事も、読みながら上限で止める
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({ pull(c) { pulled++; if (pulled > 100) c.close(); else c.enqueue(new Uint8Array(4)); } });
  await assert.rejects(readCapped(new Response(stream), 10), /大きすぎます/);
  assert.ok(pulled < 10);
  assert.equal((await readCapped(new Response(new Uint8Array(8)), 10)).length, 8);
});

test("見回り: 取っている間に設定を切ったら、入れない（PR #545 の ai-review の指摘）", async () => {
  clearWants();
  const id = addProject();
  const { f } = fakeHaven();
  const slow = (async (u: string, o?: RequestInit) => { if (u.endsWith(".hdr")) saveSettings({ assetImagesAuto: false }); return f(u, o); }) as unknown as typeof fetch;
  await withStore(async (uploaded) => {
    queueWants(id, null, parseWantImages([{ name: "sky", stock: "polyhaven", type: "hdri", query: "studio" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: slow }), 0);
    assert.equal(uploaded.length, 0);
  });
  const w = db().prepare("SELECT status, error FROM asset_wants WHERE project_id = ?").get(id) as { status: string; error: string };
  assert.equal(w.status, "skipped");
  assert.match(w.error, /設定で止めました/);
  assert.equal(toolAssets(id).length, 0);
});

test("取り方: 頼んだ形でないファイル・大きすぎる API の返事は断り、1回の見回りで取る数に上限がある（PR #545 の「あとで直す」）", async () => {
  // HDR を頼んだのに JPEG が来た
  const { f } = fakeHaven();
  const wrong = (async (u: string, o?: RequestInit) => (u.endsWith(".hdr") ? new Response(new Uint8Array(JPG)) : f(u, o))) as unknown as typeof fetch;
  await assert.rejects(fetchStock({ type: "hdri", query: "studio", map: null }, { fetchImpl: wrong }), /頼んだ形（HDR）ではありませんでした/);
  // 一覧の返事が上限（8MB）を超える
  const huge = (async (u: string, o?: RequestInit) => (u.includes("assets?type=") ? new Response("x", { headers: { "content-length": String(9 * 1024 * 1024) } }) : f(u, o))) as unknown as typeof fetch;
  await assert.rejects(fetchStock({ type: "hdri", query: "studio", map: null }, { fetchImpl: huge }), /大きすぎます/);
  // 1回の見回りで取るのは上限まで。残りは作る前のまま次へ
  clearWants();
  const id = addProject();
  await withStore(async () => {
    queueWants(id, null, parseWantImages(["a1", "a2", "a3"].map((name) => ({ name, stock: "polyhaven", type: "hdri", query: "studio" }))), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, stockMax: 2 }), 2);
  });
  assert.deepEqual((db().prepare("SELECT name, status FROM asset_wants WHERE project_id = ? ORDER BY id").all(id) as { name: string; status: string }[]).map((w) => [w.name, w.status]), [["a1", "done"], ["a2", "done"], ["a3", "waiting"]]);
  clearWants();
});
