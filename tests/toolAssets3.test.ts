import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { devRequestText, staticToolIssues } from "../src/lib/loop";
import { addToolAsset, glbProblem, hdrProblem, panelAssets, saveToolAsset, sniffAsset, toolAssetBody, toolCredits, toolFiles, toolImages, toolVisionImages } from "../src/lib/toolAssets";
import { launchBrowser } from "../src/lib/browser";
import { TOOL_CREDIT_MAX, TOOL_FILES_MAX, TOOL_FILE_BYTES_MAX, normalizeLp, toolCreditsOf, toolFilesOf } from "../lp-site/src/lp/content";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { loadToolLibs } from "../lp-site/src/lp/toolLibs";
import { glbWithoutBin, miniGlb, miniHdr, texturedGlb } from "./fixtures/miniAssets";

// 写真らしさのための道具を足す 段3（12/25 に運営者が決めた。docs/design-tool-assets-3.md）
// three の追加の部品（three_addons）と、素材の3Dモデル（.glb）・HDR の景色（.hdr）・入手先と権利の表示

const GLB_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/tri-0123456789.glb";
const HDR_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/sky-0123456789.hdr";
const IMG_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/bg-0123456789.jpg";
const addProject = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('コップ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run().lastInsertRowid);

test("three_addons: three と一緒に書いたときだけ通し、three なしなら止める", () => {
  const html = (libs: string) => `<script>var A=window.THREE_ADDONS;var T=window.THREE;</script><script type="application/json" id="lab-libs">${libs}</script>`;
  assert.ok(!staticToolIssues(html('["three","three_addons"]'), true).some((x) => /three_addons/.test(x)));
  assert.ok(staticToolIssues(html('["three_addons"]'), true).some((x) => /three_addons は three と一緒に/.test(x)));
  // 使っているのに書き忘れたら止める
  assert.ok(staticToolIssues(`<script>var T=window.THREE;var A=window.THREE_ADDONS;</script><script type="application/json" id="lab-libs">["three"]</script>`, true).some((x) => /three_addons.*lab-libs に書いていない/.test(x)));
});

test("素材の形: 3Dモデル・HDR を先頭で見分け、外のファイルを指す・圧縮した GLB は断る", () => {
  assert.equal(sniffAsset(miniGlb()), "model/gltf-binary");
  assert.equal(sniffAsset(miniHdr()), "image/vnd.radiance");
  assert.equal(sniffAsset(Buffer.from("#?RGBE\n")), "image/vnd.radiance");
  assert.equal(sniffAsset(Buffer.from("<svg/>")), null);
  assert.equal(glbProblem(miniGlb()), null);
  assert.match(glbProblem(miniGlb({ buffers: [{ byteLength: 36, uri: "tri.bin" }] }))!, /外のファイル/);
  assert.match(glbProblem(miniGlb({ images: [{ uri: "tex.png" }] }))!, /外のファイル/);
  assert.match(glbProblem(miniGlb({ extensionsRequired: ["KHR_draco_mesh_compression"] }))!, /圧縮/);
  const v1 = miniGlb(); v1.writeUInt32LE(1, 4);
  assert.match(glbProblem(v1)!, /版2/);
  assert.match(glbProblem(miniGlb().subarray(0, 40))!, /長さ/);
  // BIN が欠けた GLB・形の違う JSON は、読み込みで止まる前に断る（PR #535 の ai-review の指摘）
  assert.match(glbProblem(glbWithoutBin())!, /BIN.*足りません/);
  assert.match(glbProblem(miniGlb({ buffers: "x" }))!, /形が違います/);
  assert.match(glbProblem(miniGlb({ asset: { version: "1.0" } }))!, /版2/);
  assert.equal(glbProblem(texturedGlb()), null);
});

test("3Dモデル・HDR を入れる: 素材だけ・入手先と権利が必須・6MB まで。画像とは別の一覧でツールに渡す", async () => {
  const id = addProject();
  await assert.rejects(addToolAsset(id, "tri", miniGlb().toString("base64"), { kind: "ref", credit: "自作" }), /素材として入れてください/);
  await assert.rejects(addToolAsset(id, "tri", miniGlb().toString("base64")), /入手先と権利を書いてください/);
  await assert.rejects(addToolAsset(id, "tri", miniGlb({ buffers: [{ byteLength: 36, uri: "x.bin" }] }).toString("base64"), { credit: "自作" }), /外のファイル/);
  // テストでは公開の置き場がないので、置く所で止まる（ここまでの確かめは通っている）
  await assert.rejects(addToolAsset(id, "tri", miniGlb().toString("base64"), { credit: "Poly Haven・CC0" }), /Supabase の設定がない/);
  saveToolAsset(id, "tri", GLB_URL, "model/gltf-binary", 120, { kind: "asset", credit: "Poly Haven・CC0" });
  saveToolAsset(id, "sky", HDR_URL, "image/vnd.radiance", 60, { kind: "asset", credit: "Poly Haven・CC0" });
  saveToolAsset(id, "bg", IMG_URL, "image/jpeg", 60, { kind: "asset" });
  assert.deepEqual(toolImages(id), { bg: IMG_URL });
  assert.deepEqual(toolFiles(id), { sky: HDR_URL, tri: GLB_URL });
  assert.deepEqual(toolCredits(id), ["sky: Poly Haven・CC0", "tri: Poly Haven・CC0"]);
  assert.deepEqual(panelAssets(id).map((a) => [a.name, a.file3d, a.credit]), [["bg", false, null], ["sky", true, "Poly Haven・CC0"], ["tri", true, "Poly Haven・CC0"]]);
  // AI に見せるのは画像だけ
  const ok = (async () => new Response(new Uint8Array(Buffer.from([0xff, 0xd8, 0xff, 1])))) as unknown as typeof fetch;
  assert.deepEqual((await toolVisionImages(id, { fetchImpl: ok, shrink: async (b) => b })).images.map((x) => x.name), ["bg"]);
  // 依頼文に、読み方と入手先を書く
  const t = devRequestText(id, "## 一言で\nコップ", null, true);
  assert.match(t, /- tri: model\/gltf-binary.* → await window\.labAssets\.file\("tri"\) を THREE_ADDONS\.GLTFLoader の parse で読む（動き（gltf\.animations）が入っていれば.*?）（入手先: Poly Haven・CC0）/);
  assert.match(t, /- sky: image\/vnd\.radiance.*RGBELoader の parse/);
});

test("公開する中身: 3Dモデル・HDR は https の .glb・.hdr だけ、入手先の表示は短い文字だけを残す", () => {
  assert.deepEqual(toolFilesOf({ tri: GLB_URL, sky: HDR_URL }), { tri: GLB_URL, sky: HDR_URL });
  for (const bad of [{ tri: "http://x/a.glb" }, { tri: "https://x/a.png" }, { tri: `${GLB_URL}?x=1` }, { Tri: GLB_URL }, Object.fromEntries(Array.from({ length: TOOL_FILES_MAX + 1 }, (_, i) => [`f${i}`, GLB_URL]))]) assert.equal(toolFilesOf(bad), undefined, JSON.stringify(bad));
  assert.equal(toolFilesOf({ tri: "data:application/octet-stream;base64,Z2xURg==" }), undefined);
  assert.deepEqual(toolFilesOf({ tri: "data:application/octet-stream;base64,Z2xURg==" }, true), { tri: "data:application/octet-stream;base64,Z2xURg==" });
  assert.deepEqual(toolCreditsOf(["tri: Poly Haven・CC0"]), ["tri: Poly Haven・CC0"]);
  assert.equal(toolCreditsOf(["a\nb"]), undefined);
  const lp = normalizeLp({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", faq: [], tool: { html: "<p>t</p>", shareText: "x", files: { tri: GLB_URL }, credits: ["tri: 自作"] } });
  assert.deepEqual([lp.tool?.files, lp.tool?.credits], [{ tri: GLB_URL }, ["tri: 自作"]]);
});

test("枠: 3Dモデル・HDR のファイルの URL だけを読め、labAssets.file で中身を返す。素材がなければ通信の欄を足さない", () => {
  const h = wrapToolHtml("<p>t</p>", { files: { tri: GLB_URL, sky: HDR_URL } });
  assert.match(h, new RegExp(`connect-src blob: data: ${GLB_URL.replace(/[./]/g, "\\$&")} ${HDR_URL.replace(/[./]/g, "\\$&")}"`));
  assert.match(h, /window\.labAssets\.file=function\(n\)/);
  assert.match(h, /"files":\{"tri":"https:\/\/abc/);
  assert.doesNotMatch(wrapToolHtml("<p>t</p>"), /connect-src/);
  assert.doesNotMatch(wrapToolHtml("<p>t</p>", { images: { bg: IMG_URL } }), /connect-src|labAssets\.file=/);
  // 形の違う一覧は置かない（通信も開けない）
  assert.doesNotMatch(wrapToolHtml("<p>t</p>", { files: { tri: "https://evil.example/a.js" } }), /connect-src|evil/);
});

test("本物のブラウザ: three_addons で3Dモデルと HDR を読め、ほかの URL への通信は止まる", { skip: !process.env.CHROMIUM_PATH }, async () => {
  const b = await launchBrowser();
  assert.ok(b);
  try {
    const d = (x: Buffer) => `data:application/octet-stream;base64,${x.toString("base64")}`;
    const html = `<script>(async function(){const A=window.THREE_ADDONS;try{const g=await window.labAssets.file("tri");const gl=await new Promise((ok,ng)=>new A.GLTFLoader().parse(g,"",ok,ng));let n=0;gl.scene.traverse(o=>{if(o.isMesh)n++});const t=new A.RGBELoader().parse(await window.labAssets.file("sky"));let leak="blocked";try{await fetch("https://example.com/x");leak="leak"}catch(e){}document.title="m"+n+" h"+t.width+"x"+t.height+" "+leak+" k"+["EffectComposer","UnrealBloomPass","RoomEnvironment","GLTFLoader","RGBELoader","Water","OrbitControls","BufferGeometryUtils"].filter(k=>A[k]).length}catch(e){document.title="err:"+e.message}})();</script>`;
    const page = await b.newPage();
    await page.setContent(wrapToolHtml(html, { files: { tri: d(miniGlb()), sky: d(miniHdr()) }, libs: await loadToolLibs(["three", "three_addons"]) }), { waitUntil: "load" });
    await page.waitForFunction(() => document.title.length > 0, null, { timeout: 15_000 });
    assert.equal(await page.title(), "m1 h2x1 blocked k8");
    // テクスチャを中に入れた GLB も、公開と同じ枠の決まりで読める（GLTFLoader は blob: の URL で読む）
    const tex = `<script>(async function(){const A=window.THREE_ADDONS;try{const g=await window.labAssets.file("tex");const gl=await new Promise((ok,ng)=>new A.GLTFLoader().parse(g,"",ok,ng));let w=0;gl.scene.traverse(o=>{if(o.isMesh&&o.material.map&&o.material.map.image)w=o.material.map.image.width});document.title="tex"+w}catch(e){document.title="err:"+e.message}})();</script>`;
    await page.setContent(wrapToolHtml(tex, { files: { tex: d(texturedGlb()) }, libs: await loadToolLibs(["three", "three_addons"]) }), { waitUntil: "load" });
    await page.waitForFunction(() => document.title.startsWith("tex") || document.title.startsWith("err"), null, { timeout: 15_000 });
    assert.equal(await page.title(), "tex1");
  } finally {
    await b.close();
  }
});

test("取るときの大きさ: 3Dモデル・HDR は 6MB まで取れ、それを超えるものは取らない", async () => {
  const id = addProject();
  saveToolAsset(id, "big", GLB_URL, "model/gltf-binary", 5_000_000, { kind: "asset", credit: "自作" });
  const body = (n: number) => { const b = Buffer.alloc(n); b.write("glTF", 0, "latin1"); return b; };
  const at = (n: number) => (async () => new Response(new Uint8Array(body(n)))) as unknown as typeof fetch;
  assert.equal((await toolAssetBody(id, "big", at(5_000_000)))?.type, "model/gltf-binary");
  assert.equal(await toolAssetBody(id, "big", at(TOOL_FILE_BYTES_MAX + 1)), null);
});

test("GLB の確かめ（残りの直し）: data: で埋め込んだものは受け付け、区切りがデータをはみ出すものは断る", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  // テクスチャの画像を data: で埋め込んだ GLB（1つのファイルで完結している）
  assert.equal(glbProblem(miniGlb({ images: [{ uri: `data:image/png;base64,${PNG}` }] })), null);
  // データを data: で埋め込んだ GLB
  const tri = Buffer.alloc(36).toString("base64");
  assert.equal(glbProblem(miniGlb({ buffers: [{ byteLength: 36 }, { byteLength: 36, uri: `data:application/octet-stream;base64,${tri}` }] })), null);
  assert.match(glbProblem(miniGlb({ buffers: [{ byteLength: 36 }, { byteLength: 99, uri: `data:application/octet-stream;base64,${tri}` }] }))!, /短いです/);
  // 外の URL・ほかの形式の data: は、今までどおり断る
  assert.match(glbProblem(miniGlb({ images: [{ uri: "data:image/svg+xml;base64,PHN2Zy8+" }] }))!, /外のファイル/);
  // 区切り（bufferViews）がデータをはみ出す・ないデータを指す
  assert.match(glbProblem(miniGlb({ bufferViews: [{ buffer: 0, byteOffset: 20, byteLength: 36 }] }))!, /はみ出しています/);
  assert.match(glbProblem(miniGlb({ bufferViews: [{ buffer: 3, byteLength: 4 }] }))!, /ないデータ/);
  assert.match(glbProblem(miniGlb({ images: [{ bufferView: 9, mimeType: "image/png" }] }))!, /ない区切り/);
  // 埋め込みの base64 は、ブラウザが読める形だけ。埋め込みと区切りの両方を書いた画像は断る（PR #536 の ai-review の指摘）
  assert.match(glbProblem(miniGlb({ buffers: [{ byteLength: 36 }, { byteLength: 3, uri: "data:application/octet-stream;base64,QU=JD" }] }))!, /読めない形/);
  assert.match(glbProblem(miniGlb({ images: [{ uri: "data:image/png;base64,iVBORw0KGgo=AAAAAAAAAAAAAAAAAAAAAA" }] }))!, /読めない形/);
  assert.match(glbProblem(miniGlb({ images: [{ uri: `data:image/png;base64,${PNG}`, bufferView: 0, mimeType: "image/png" }] }))!, /両方/);
  // 埋め込んだ画像の中身が、書かれた形式と違えば断る（PR #536 の ai-review の指摘）
  assert.match(glbProblem(miniGlb({ images: [{ uri: `data:image/jpeg;base64,${PNG}` }] }))!, /中身が、書かれた形式/);
  assert.match(glbProblem(miniGlb({ images: [{ uri: `data:image/png;base64,${Buffer.from("not an image at all!!").toString("base64")}` }] }))!, /中身が、書かれた形式/);
});

test("HDR の確かめ（残りの直し）: 見出し・大きさの行・画素を読み切れるものだけ受け付ける", () => {
  assert.equal(hdrProblem(miniHdr()), null);
  assert.match(hdrProblem(miniHdr().subarray(0, miniHdr().length - 3))!, /途中で切れています/);
  assert.match(hdrProblem(Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\nY 1 X 2\n", "latin1"))!, /大きさの行/);
  assert.match(hdrProblem(Buffer.from("#?RADIANCE\n\n-Y 1 +X 2\n", "latin1"))!, /形式/);
  // 形式は RGBE だけ・大きさの行は改行で終わること（PR #536 の ai-review の指摘）
  assert.match(hdrProblem(Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_xyze\n\n-Y 1 +X 2\n12345678", "latin1"))!, /形式/);
  assert.match(hdrProblem(Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2", "latin1"))!, /大きさの行/);
  // 改行が CRLF の HDR も読める（PR #536 の ai-review の指摘）
  assert.equal(hdrProblem(Buffer.concat([Buffer.from("#?RADIANCE\r\nFORMAT=32-bit_rle_rgbe\r\n\r\n-Y 1 +X 2\r\n", "latin1"), Buffer.alloc(8, 1)])), null);
  assert.match(hdrProblem(Buffer.concat([Buffer.from("#?RADIANCE\r\nFORMAT=32-bit_rle_rgbe\r\n\r\n-Y 1 +X 2\r\n", "latin1"), Buffer.alloc(7, 1)]))!, /途中で切れています/);
  // 区切りの空白は、読み込みの部品と同じく、いくつでもよい（PR #536 の ai-review の指摘）
  assert.equal(hdrProblem(Buffer.concat([Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y  1\t+X   2\n", "latin1"), Buffer.alloc(8, 1)])), null);
  // 行ごとの圧縮（幅8以上）: 2,2,幅 のあと、4つの色ごとに「同じ値の続き」で書いたもの
  const w = 8, rle = Buffer.from([2, 2, 0, w, 128 + w, 10, 128 + w, 20, 128 + w, 30, 128 + w, 128]);
  const ok = Buffer.concat([Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X ${w}\n`, "latin1"), rle]);
  assert.equal(hdrProblem(ok), null);
  assert.match(hdrProblem(ok.subarray(0, ok.length - 2))!, /途中で切れています|壊れています/);
  // 読み方は最初の4バイトで1回だけ決める: 圧縮の画像の2行目の始まりが壊れていたら断る（バイトが足りていても）
  const head2 = (h: number) => Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${h} +X ${w}\n`, "latin1");
  assert.match(hdrProblem(Buffer.concat([head2(2), rle, Buffer.from([9, 9, 0, w]), Buffer.alloc(40, 1)]))!, /行の始まりが壊れています/);
  assert.equal(hdrProblem(Buffer.concat([head2(2), rle, rle])), null);
  // ふつうの並びの画像は、途中の行がたまたま 2,2,幅 で始まっても、ふつうの並びとして読む
  const flatRow = Buffer.alloc(w * 4, 7);
  const lookalike = Buffer.concat([Buffer.from([2, 2, 0, w]), Buffer.alloc(w * 4 - 4, 7)]);
  assert.equal(hdrProblem(Buffer.concat([head2(2), flatRow, lookalike])), null);
});

test("入手先の表示（残りの直し）: 長さはダッシュボードと同じ数え方で、合わない行だけを外す", () => {
  const longest = `${"a".repeat(24)}: ${"😀".repeat(TOOL_CREDIT_MAX)}`;
  assert.deepEqual(toolCreditsOf([longest, "tri: 自作"]), [longest, "tri: 自作"]);
  assert.deepEqual(toolCreditsOf([`${longest}x`, "tri: 自作", "a\nb"]), ["tri: 自作"]);
  assert.equal(toolCreditsOf([]), undefined);
});
