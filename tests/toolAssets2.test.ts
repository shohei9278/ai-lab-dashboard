import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { dataDir, db, getSettings, saveSettings } from "../src/lib/db";
import { devRequestText, getProject, ownAssetContent } from "../src/lib/loop";
import { checkLook, lookGaps, OWN_GAP, parseLook, type Look, type LookDeps } from "../src/lib/lookCheck";
import { LOOK_SCORES } from "../src/lib/lookScores";
import { designRequestText, type DesignJob } from "../src/lib/designRoutine";
import { addToolAsset, assetNoteOf, assetsResponse, panelAssets, removeToolAsset, saveToolAsset, toolAssetBody, toolAssets, toolImages, toolVisionImages } from "../src/lib/toolAssets";
const toolAssetsList = async (id: number) => toolAssets(id).find((a) => a.name === "dome")!;
import { GET } from "../src/app/api/tool-jobs/[id]/route";
import { TOOL_IMAGES_TOTAL_MAX, TOOL_REF_BYTES_MAX } from "../lp-site/src/lp/content";

// ツールの画像の仕組みを作り直す 段1（12/24 に運営者が決めた。docs/design-tool-assets-2.md）
// #116 で、見本の写真を入れて「この質感に近づけて」と頼んだが、作る側は画像の名前しか知らず、描き方が変わらなかった

const URL1 = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/bg-0123456789.jpg";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6]);
const LAB = "x".repeat(40);

const addProject = (deep = 1) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('コップ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', ?, 'spread')",
).run(deep).lastInsertRowid);
// 本物の ffmpeg を使うテストは、ffmpeg がない所では飛ばす（routineVideo.test.ts と同じ）
const noFfmpeg = spawnSync("ffmpeg", ["-version"]).status !== 0;
const refFiles = (id: number) => fs.readdirSync(dataDir("tool-refs", `p${id}`));

test("見本: 公開せずデータの場所に置き、ツールには渡さない。種類ごとの枚数・大きさ・素材の合計を確かめる", async () => {
  const id = addProject();
  const a = await addToolAsset(id, "dome", PNG.toString("base64"), { kind: "ref", note: "水の丘の\n質感の目標" });
  assert.deepEqual([a.kind, a.url, a.note], ["ref", "", "水の丘の 質感の目標"]);
  assert.match(a.file!, /^dome-[0-9a-f]{10}\.png$/);
  assert.deepEqual(refFiles(id), [a.file]);
  // ツールに渡す一覧（公開する版に付くもの）には入らない
  assert.equal(toolImages(id), undefined);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'tool-asset'").get(id) as { message: string }).message, /見本「dome」.*水の丘の 質感の目標.*公開しません/);
  // 見本は1枚5MBまで（素材の2MBより大きくてよい）
  await assert.rejects(addToolAsset(id, "big", Buffer.concat([PNG, Buffer.alloc(TOOL_REF_BYTES_MAX)]).toString("base64"), { kind: "ref" }), /見本は5MB まで/);
  await assert.rejects(addToolAsset(id, "big", Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]).toString("base64")), /素材は2MB まで/);
  // 見本は8枚まで（素材の枠とは別）
  for (const n of ["b", "c", "d", "e", "f", "g", "h"]) saveToolAsset(id, n, "", "image/png", 10, { kind: "ref", file: `${n}-0123456789.png` });
  await assert.rejects(addToolAsset(id, "i", PNG.toString("base64"), { kind: "ref" }), /見本は8枚まで/);
  assert.throws(() => saveToolAsset(id, "i", "", "image/png", 10, { kind: "ref" }), /見本は8枚まで/);
  // 素材の合計は上限まで（見本は数えない。12/25 に 8MB から 16MB にした）
  const third = Math.floor(TOOL_IMAGES_TOTAL_MAX / 4);
  for (const n of ["s1", "s2", "s3"]) saveToolAsset(id, n, URL1, "image/jpeg", third);
  assert.throws(() => saveToolAsset(id, "s4", URL1, "image/jpeg", TOOL_IMAGES_TOTAL_MAX - 3 * third + 1), /素材の合計が大きすぎます/);
  assert.equal(saveToolAsset(id, "s4", URL1, "image/jpeg", TOOL_IMAGES_TOTAL_MAX - 3 * third), false);
  // 同じ名前の差し替えは、前の大きさを数えない
  assert.equal(saveToolAsset(id, "s1", URL1, "image/jpeg", third), true);
  assert.deepEqual(Object.keys(toolImages(id)!), ["s1", "s2", "s3", "s4"]);
});

test("見本: 差し替えと外すときに前のファイルを消し、素材に種類を変えて入れ直せる", async () => {
  const id = addProject();
  const first = await addToolAsset(id, "dome", PNG.toString("base64"), { kind: "ref" });
  const second = await addToolAsset(id, "dome", JPG.toString("base64"), { kind: "ref", note: "撮り直し" });
  assert.notEqual(first.file, second.file);
  assert.deepEqual(refFiles(id), [second.file]);
  assert.deepEqual((await toolAssetBody(id, "dome"))?.type, "image/jpeg");
  removeToolAsset(id, "dome");
  assert.deepEqual(refFiles(id), []);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'tool-asset' ORDER BY id DESC").get(id) as { message: string }).message, /見本「dome」を外しました。作る側に見せなくなります/);
  // 見本から素材へ: 素材は公開用の置き場に置くので、テストでは置く所で止まり、見本はそのまま残る
  await addToolAsset(id, "bg", PNG.toString("base64"), { kind: "ref" });
  await assert.rejects(addToolAsset(id, "bg", PNG.toString("base64"), { kind: "asset" }), /Supabase の設定がない/);
  assert.equal(panelAssets(id)[0].kind, "ref");
  // 一覧に書けば、素材に変わり、見本のファイルは消える
  saveToolAsset(id, "bg", URL1, "image/png", 12, { kind: "asset", note: "背景" });
  assert.deepEqual(panelAssets(id), [{ name: "bg", url: URL1, bytes: 12, kind: "asset", note: "背景", ai: false, credit: null, file3d: false, shelf: null }]);
  assert.deepEqual(refFiles(id), []);
});

test("種類: 書いたのに素材・見本のどちらでもなければ、置く前に断る", async () => {
  const id = addProject();
  await assert.rejects(addToolAsset(id, "dome", PNG.toString("base64"), { kind: "reference" }), /素材（asset）か見本（ref）/);
  assert.deepEqual(panelAssets(id), []);
});

test("使い道: 改行・制御文字を空白にし、100文字で切る", () => {
  assert.equal(assetNoteOf("  a\n\tb c  "), "a b c");
  assert.equal(assetNoteOf(""), null);
  assert.equal(assetNoteOf(3), null);
  assert.equal([...assetNoteOf("あ".repeat(150))!].length, 100);
});

test("入口: 一覧と画像そのものを返す（素材は置き場から取り、見本はデータの場所から読む）", async () => {
  const id = addProject();
  await addToolAsset(id, "dome", PNG.toString("base64"), { kind: "ref", note: "目標" });
  saveToolAsset(id, "bg", URL1, "image/jpeg", 6, { kind: "asset" });
  const u = (q: string) => new URL(`http://x/api?${q}`);
  const list = await (await assetsResponse(id, u("file=assets")))!.json();
  assert.deepEqual(list.map((x: { id: string | null }) => ({ ...x, id: x.id && x.id.length })), [{ name: "bg", kind: "asset", note: null, type: "image/jpeg", bytes: 6, id: 17 }, { name: "dome", kind: "ref", note: "目標", type: "image/png", bytes: PNG.length, id: 17 }]);
  const ref = (await assetsResponse(id, u("file=asset&name=dome")))!;
  assert.equal(ref.headers.get("content-type"), "image/png");
  assert.match(ref.headers.get("content-disposition")!, /attachment; filename="dome\.png"/);
  assert.deepEqual(Buffer.from(await ref.arrayBuffer()), PNG);
  let fetched = "";
  const fake = (async (url: string) => { fetched = url; return new Response(new Uint8Array(JPG)); }) as unknown as typeof fetch;
  const asset = (await assetsResponse(id, u("file=asset&name=bg"), fake))!;
  assert.deepEqual([fetched, asset.headers.get("content-type")], [URL1, "image/jpeg"]);
  // 画像でない中身・ない名前・形の違う名前
  const html = (async () => new Response("<html>")) as unknown as typeof fetch;
  assert.equal((await assetsResponse(id, u("file=asset&name=bg"), html))!.status, 404);
  assert.equal((await assetsResponse(id, u("file=asset&name=none")))!.status, 404);
  assert.equal((await assetsResponse(id, u("file=asset&name=../x")))!.status, 400);
  assert.equal(await assetsResponse(id, u("file=request")), null);
  // 一覧の id を付けて取るとき、版が違えば 409（一覧を取り直してもらう）
  const cur = list[1].id;
  assert.equal((await assetsResponse(id, u(`file=asset&name=dome&id=${cur}`)))!.status, 200);
  assert.equal((await assetsResponse(id, u("file=asset&name=dome&id=0000000000")))!.status, 409);
  // 中身の印は、同じ名前・形式・大きさで差し替えても変わる
  const before = list[1].id;
  await addToolAsset(id, "dome", Buffer.from([...PNG.subarray(0, 8), 9, 9, 9, 9]).toString("base64"), { kind: "ref", note: "目標" });
  const after = (await (await assetsResponse(id, u("file=assets")))!.json())[1];
  assert.equal(after.bytes, PNG.length);
  assert.notEqual(after.id, before);
  // 同じ中身のまま、使い道だけを変えても、版の印は変わる（PR #533 の ai-review の指摘）
  saveToolAsset(id, "dome", "", "image/png", PNG.length, { kind: "ref", note: "別の目標", file: (await toolAssetsList(id)).file });
  const third = (await (await assetsResponse(id, u("file=assets")))!.json())[1];
  assert.equal(third.id.slice(0, 10), after.id.slice(0, 10));
  assert.notEqual(third.id, after.id);
});

test("ツールのルーティンの入口: 合言葉がなければ読めず、開発待ちの案件の画像だけを返す", async () => {
  const keep = process.env.LAB_TOOL_TOKEN;
  process.env.LAB_TOOL_TOKEN = LAB;
  try {
    const id = addProject();
    const other = addProject();
    await addToolAsset(id, "dome", PNG.toString("base64"), { kind: "ref" });
    await addToolAsset(other, "secret", JPG.toString("base64"), { kind: "ref" });
    const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', '直す', 'r', ?)").run(id, JSON.stringify({ design: "## 一言で\nコップ" })).lastInsertRowid);
    const get = (q: string, auth?: string) => GET(new Request(`http://x/api/tool-jobs/${dev}?${q}`, { headers: auth ? { authorization: auth } : {} }), { params: Promise.resolve({ id: String(dev) }) });
    assert.equal((await get("file=asset&name=dome")).status, 401);
    const r = await get("file=asset&name=dome", `Bearer ${LAB}`);
    assert.deepEqual([r.status, Buffer.from(await r.arrayBuffer())], [200, PNG]);
    assert.equal((await get("file=asset&name=secret", `Bearer ${LAB}`)).status, 404);
    // 依頼文に、見本と、取り方・見比べ方を書く
    const req = await (await get("file=request", `Bearer ${LAB}`)).text();
    assert.match(req, /### 見本（作る側が見て寄せる目標。公開しない。ツールからは読めない・画面に貼らない）\n- dome: image\/png/);
    assert.match(req, /`\?file=asset&name=名前&id=一覧のid`/);
    assert.match(req, /見本と並べて見比べます/);
    assert.doesNotMatch(req, /window\.labAssets\.images\.dome/);
  } finally {
    if (keep === undefined) delete process.env.LAB_TOOL_TOKEN; else process.env.LAB_TOOL_TOKEN = keep;
  }
});

test("依頼文: 人が手元で作るときは、画面で見る案内にする。素材だけなら見比べの文は書かない", () => {
  const id = addProject();
  saveToolAsset(id, "bg", URL1, "image/jpeg", 2048, { kind: "asset", note: "背景にそのまま使う" });
  const t = devRequestText(id, "## 一言で\nコップ", null);
  assert.match(t, /### 素材（ツールの中で使う。公開する）\n- bg: image\/jpeg・2KB → window\.labAssets\.images\.bg（使い道: 背景にそのまま使う）/);
  assert.match(t, /案件の画面か開発のカードの「画像（素材と見本）」で開いて見られます/);
  assert.doesNotMatch(t, /見本と並べて見比べます/);
  assert.match(t, /crossOrigin = "anonymous"/);
});

test("設計書: API の AI には入れた画像を見せ、ルーティンの依頼文には取り方を書く", async () => {
  const id = addProject();
  await addToolAsset(id, "dome", PNG.toString("base64"), { kind: "ref", note: "質感の目標" });
  const own = await toolVisionImages(id, { shrink: async () => JPG });
  assert.deepEqual(own.images.map((x) => [x.name, x.kind, x.type]), [["dome", "ref", "image/jpeg"]]);
  const c = ownAssetContent(own);
  assert.match((c[0] as { text: string }).text, /運営者がこの作品に入れた画像/);
  assert.match((c[1] as { text: string }).text, /見本「dome」（使い道: <asset_note>質感の目標<\/asset_note>）/);
  assert.equal(c[2].type, "image");
  assert.deepEqual(ownAssetContent({ images: [], skipped: [] }), []);
  // 並べられなかった画像は、名前を書いて知らせる（黙って落とさない。PR #533 の ai-review の指摘）
  assert.match(JSON.stringify(ownAssetContent({ images: [], skipped: ["spill"] })), /ここに並べていない画像: spill/);
  const j = { id: 9, project_id: id, kind: "design", comment: null, prev: null, instruction: null, status: "waiting", version: null, auto: 1, look: null, snapshot: null, job_key: "k", routine_at: null, routine_url: null, routine_tries: 0, fire_errors: 0, fire_retry_at: 0, api_at: 0, error: null, created_at: "2026-12-24 00:00:00" } as DesignJob;
  const t = designRequestText(j);
  assert.match(t, /## 運営者が入れた画像（書く前に、全部を取って目で見る）\n- dome（見本・使い道: 質感の目標）/);
  assert.match(t, /api\/design-jobs\/9\?file=assets/);
});

test("AI に見せる画像: どれも読み直して JPEG にし、壊れた画像だけを飛ばす", async () => {
  const id = addProject();
  saveToolAsset(id, "good", URL1, "image/jpeg", 6, { kind: "asset" });
  saveToolAsset(id, "broken", URL1.replace("bg-", "x-"), "image/jpeg", 6, { kind: "asset" });
  const ok = (async (url: string) => new Response(new Uint8Array(url.includes("/x-") ? Buffer.from([0xff, 0xd8, 0xff, 0, 0]) : JPG))) as unknown as typeof fetch;
  const read = async (b: Buffer) => { if (b.length < JPG.length) throw new Error("読めない"); return JPG; };
  const got = await toolVisionImages(id, { fetchImpl: ok, shrink: read });
  assert.deepEqual([got.images.map((x) => x.name), got.skipped], [["good"], ["broken"]]);
});

test("AI に見せる画像: 本物の ffmpeg で、透明な所を灰色の背景に重ねて JPEG にする", { skip: noFfmpeg }, async () => {
  const id = addProject();
  const dir = dataDir("tool-refs", `p${id}`);
  const png = path.join(dir, "clear-0123456789.png");
  // 全部が透明な、64x64 の PNG
  const made = spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black@0.0:s=64x64,format=rgba", "-frames:v", "1", png]);
  assert.equal(made.status, 0, String(made.stderr));
  saveToolAsset(id, "clear", "", "image/png", fs.statSync(png).size, { kind: "ref", file: "clear-0123456789.png" });
  const got = await toolVisionImages(id);
  assert.deepEqual([got.images.map((x) => [x.name, x.type]), got.skipped], [[["clear", "image/jpeg"]], []]);
  const gray = spawnSync("ffmpeg", ["-loglevel", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"], { input: got.images[0].body });
  const mid = gray.stdout[32 * 64 + 32];
  assert.ok(mid > 100 && mid < 156, `透明な所が灰色でない（${mid}）`);
});

test("AI に見せる画像: 本物の ffmpeg で、半透明の色を、不透明な灰色の上に重ねた色にする", { skip: noFfmpeg }, async () => {
  const id = addProject();
  const png = path.join(dataDir("tool-refs", `p${id}`), "half-0123456789.png");
  // 半分だけ透けた赤（灰色 128 に重ねると、約 191・64・64 になる。PR #533 の ai-review の指摘）
  assert.equal(spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red@0.5:s=64x64,format=rgba", "-frames:v", "1", png]).status, 0);
  saveToolAsset(id, "half", "", "image/png", fs.statSync(png).size, { kind: "ref", file: "half-0123456789.png" });
  const got = await toolVisionImages(id);
  const rgb = spawnSync("ffmpeg", ["-loglevel", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { input: got.images[0].body }).stdout;
  const [r, g, b] = [...rgb.subarray((32 * 64 + 32) * 3, (32 * 64 + 32) * 3 + 3)];
  assert.ok(Math.abs(r - 191) < 12 && Math.abs(g - 64) < 12 && Math.abs(b - 64) < 12, `${r},${g},${b}`);
});

test("AI に見せる画像: 本物の ffmpeg で、先頭だけ正しい壊れた画像を断る", { skip: noFfmpeg }, async () => {
  const id = addProject();
  const bad = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
  fs.writeFileSync(path.join(dataDir("tool-refs", `p${id}`), "bad-0123456789.png"), bad);
  saveToolAsset(id, "bad", "", "image/png", bad.length, { kind: "ref", file: "bad-0123456789.png" });
  assert.deepEqual(await toolVisionImages(id), { images: [], skipped: ["bad"] });
});

test("AI に見せる画像: 大きい画像は縮め、読めないものは飛ばし、見本を先に並べる", async () => {
  const id = addProject();
  saveToolAsset(id, "a_asset", URL1, "image/jpeg", 6, { kind: "asset" });
  const big = Buffer.concat([PNG, Buffer.alloc(3_600_000)]);
  const dir = dataDir("tool-refs", `p${id}`);
  fs.writeFileSync(path.join(dir, "z_ref-0123456789.png"), big);
  saveToolAsset(id, "z_ref", "", "image/png", big.length, { kind: "ref", file: "z_ref-0123456789.png" });
  const down = (async () => { throw new Error("通信できない"); }) as unknown as typeof fetch;
  const shrunk = await toolVisionImages(id, { fetchImpl: down, shrink: async () => JPG });
  assert.deepEqual(shrunk.images.map((x) => [x.name, x.type, x.body.length]), [["z_ref", "image/jpeg", JPG.length]]);
  assert.deepEqual(shrunk.skipped, ["a_asset"]);
  // 縮められなければ見せず、名前を残す
  assert.deepEqual(await toolVisionImages(id, { fetchImpl: down, shrink: async () => { throw new Error("x"); } }), { images: [], skipped: ["z_ref", "a_asset"] });
  // 種類で絞る
  const ok = (async () => new Response(new Uint8Array(JPG))) as unknown as typeof fetch;
  assert.deepEqual((await toolVisionImages(id, { kinds: ["asset"], fetchImpl: ok, shrink: async () => JPG })).images.map((x) => x.name), ["a_asset"]);
  // 全部の量に収まらないものは、名前順で黙って落とさず、skipped に残す
  const tight = await toolVisionImages(id, { fetchImpl: ok, shrink: async () => JPG, budget: JPG.length });
  assert.deepEqual([tight.images.map((x) => x.name), tight.skipped], [["z_ref"], ["a_asset"]]);
});

const SCORES = Object.fromEntries(Object.keys(LOOK_SCORES).map((k) => [k, 2])) as Look["scores"];

test("見た目のチェック: 運営者の見本にはっきり届いていなければ、直す文を出す", () => {
  const l = parseLook(JSON.stringify({ ...SCORES, hero: 3, own: 0 }), 0, false, false, true)!;
  assert.equal(l.own, 0);
  assert.deepEqual(lookGaps(l), [OWN_GAP]);
  assert.deepEqual(lookGaps(parseLook(JSON.stringify({ ...SCORES, hero: 3, own: 1 }), 0, false, false, true)!), []);
  // 見本がないときは own を読まない
  assert.equal(parseLook(JSON.stringify({ ...SCORES, own: 0 }), 0)!.own, undefined);
  assert.equal(parseLook(JSON.stringify({ ...SCORES, own: 5 }), 0, false, false, true)!.own, null);
});

test("見た目のチェック: 見本を最後に並べて聞き、届き方を記録する", async () => {
  const keep = { key: process.env.ANTHROPIC_API_KEY, s: getSettings().killSwitch };
  process.env.ANTHROPIC_API_KEY = "test";
  saveSettings({ killSwitch: false });
  try {
    const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: "<p>t</p>", shareText: "x" } });
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim, lp, lp_version) VALUES ('コップ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread', ?, 1)").run(lp).lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
    let system = "", content: unknown[] = [];
    const deps: Partial<LookDeps> = {
      images: async () => [JPG],
      shelf: () => [],
      refs: async () => ({ kind: "level", images: [] }),
      motions: () => [],
      own: async () => ({ images: [{ name: "dome", kind: "ref", note: "水の丘", type: "image/png", body: PNG }], skipped: ["spill"] }),
      call: (async (o: { system: string; content: unknown[] }) => { system = o.system; content = o.content; return JSON.stringify({ ...SCORES, hero: 3, own: 0 }); }) as unknown as LookDeps["call"],
    };
    const gaps = await checkLook(getProject(id)!, 1, deps);
    assert.deepEqual(gaps, [OWN_GAP]);
    assert.match(system, /own: 作品の画面を、最後に並べた「この作品の見本」/);
    assert.match(JSON.stringify(content), /この作品の見本.*見本「dome」/);
    const last = () => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC").get(id) as { message: string }).message;
    assert.match(last(), /運営者の見本（dome）への届き方 0\/2（見せていない見本: spill）/);
    // 見本が1枚も読めなかったときも、比べられなかったことを残す
    await checkLook(getProject(id)!, 1, { ...deps, own: async () => ({ images: [], skipped: ["dome", "spill"] }) });
    assert.match(last(), /運営者の見本（dome・spill）とは比べられなかった/);
    // AI に断られて見本を外して聞き直したときも、残す
    let n = 0;
    await checkLook(getProject(id)!, 1, { ...deps, call: (async () => { if (n++ === 0) throw new Error("画像が大きすぎる"); return JSON.stringify({ ...SCORES, hero: 3 }); }) as unknown as LookDeps["call"] });
    assert.match(last(), /運営者の見本（dome・spill）とは比べられなかった/);
  } finally {
    if (keep.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep.key;
    saveSettings({ killSwitch: keep.s });
  }
});
