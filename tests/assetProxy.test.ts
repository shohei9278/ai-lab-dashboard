import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ASSET_HEADERS, ASSET_MISS_HEADERS, ASSET_TYPES, assetSourceUrl, assetViaSite, toolAssetsViaSite } from "../lp-site/src/lp/assetProxy";
import { GET } from "../lp-site/src/app/a/tool-assets/[...path]/route";
import { toolFilesOf, toolImagesOf, type Lp } from "../lp-site/src/lp/content";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// ツールの素材を、公開サイトの住所から配る（12/31。Supabase の通信量の上限で、作品のページがすべて開けなくなった）
const SB = "https://abcdefgh.supabase.co";
const SITE = "https://hitoride.app";
const asset = (rest: string) => `${SB}/storage/v1/object/public/lp-images/tool-assets/${rest}`;

test("素材の中継: Supabase のツールの素材の URL を、このサイトの住所にする", () => {
  assert.equal(assetViaSite(asset("p129/desk_hdri-a02c9615ad.hdr"), SB, SITE), `${SITE}/a/tool-assets/p129/desk_hdri-a02c9615ad.hdr`);
  assert.equal(assetViaSite(asset("p129/glue_gun-9988816ffc.glb"), SB, SITE), `${SITE}/a/tool-assets/p129/glue_gun-9988816ffc.glb`);
  assert.equal(assetViaSite(asset("p119/counter_diff-d68da31655.jpg"), `${SB}/`, SITE), `${SITE}/a/tool-assets/p119/counter_diff-d68da31655.jpg`);
});

test("素材の中継: ほかの場所・形の違う URL は、そのまま返す", () => {
  const keep = [
    // ほかの Supabase のプロジェクト（中継の行き先と違う）
    "https://other.supabase.co/storage/v1/object/public/lp-images/tool-assets/p129/desk_hdri-a02c9615ad.hdr",
    // ツールの素材の所でない（イラスト・ほかの置き場）
    `${SB}/storage/v1/object/public/lp-images/illustrations/p129.png`,
    `${SB}/storage/v1/object/public/db-backups/p129/x-a02c9615ad.hdr`,
    // 置き場の外を指す書き方・名前の形が違う・クエリや # が付く
    asset("p129/../../db-backups/a-a02c9615ad.hdr"),
    asset("p129/Desk-a02c9615ad.hdr"),
    asset("p129/desk_hdri.hdr"),
    asset("p129/desk_hdri-a02c9615ad.exe"),
    asset("p129/sub/desk_hdri-a02c9615ad.hdr"),
    `${asset("p129/desk_hdri-a02c9615ad.hdr")}?x=1`,
    `${asset("p129/desk_hdri-a02c9615ad.hdr")}#x`,
    asset("p129/desk_hdri-a02c9615ad.hdr").replace("https:", "http:"),
    "data:application/octet-stream;base64,AAAA",
  ];
  for (const u of keep) assert.equal(assetViaSite(u, SB, SITE), u, u);
  // 行き先の Supabase か、このサイトの URL が分からないときも、そのまま
  assert.equal(assetViaSite(asset("p129/desk_hdri-a02c9615ad.hdr"), undefined, SITE), asset("p129/desk_hdri-a02c9615ad.hdr"));
  assert.equal(assetViaSite(asset("p129/desk_hdri-a02c9615ad.hdr"), SB, "hitoride.app"), asset("p129/desk_hdri-a02c9615ad.hdr"));
});

test("素材の中継: 公開の中身の images と files を中継し、ほかの所は変えない。中継したあとも素材の一覧として正しい", () => {
  const lp = {
    headline: "h", subheadline: "s", cta: "c", pains: [], features: [], faq: [],
    tool: {
      html: "<p>x</p>", shareText: "t",
      images: { desk_diff: asset("p129/desk_diff-460dd08d24.jpg"), other: "https://example.com/a.png" },
      files: { glue_gun: asset("p129/glue_gun-9988816ffc.glb") },
      credits: ["glue_gun: 自作"],
    },
  } as Lp;
  const out = toolAssetsViaSite(lp, SB, SITE);
  assert.deepEqual(out.tool?.images, { desk_diff: `${SITE}/a/tool-assets/p129/desk_diff-460dd08d24.jpg`, other: "https://example.com/a.png" });
  assert.deepEqual(out.tool?.files, { glue_gun: `${SITE}/a/tool-assets/p129/glue_gun-9988816ffc.glb` });
  assert.equal(out.tool?.html, lp.tool?.html);
  assert.deepEqual(out.tool?.credits, lp.tool?.credits);
  assert.equal(lp.tool?.files?.glue_gun, asset("p129/glue_gun-9988816ffc.glb"), "元の中身は書き換えない");
  // 枠に渡す前の確かめ（toolHtml.ts）を通り、CSP がこのサイトの住所の素材だけを読めるようにする
  assert.deepEqual(toolFilesOf(out.tool?.files), out.tool?.files);
  assert.deepEqual(toolImagesOf(out.tool?.images), out.tool?.images);
  const doc = wrapToolHtml("<p>x</p>", { images: out.tool?.images, files: out.tool?.files });
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(doc)?.[1] ?? "";
  assert.match(csp, /img-src data: blob: https:\/\/hitoride\.app https:\/\/example\.com/);
  assert.match(csp, /connect-src blob: data: https:\/\/hitoride\.app\/a\/tool-assets\/p129\/glue_gun-9988816ffc\.glb/);
  assert.doesNotMatch(csp, /supabase/);
  // 素材のないツール・ツールのないページは、そのまま
  const plain = { ...lp, tool: { html: "<p>x</p>", shareText: "t" } } as Lp;
  assert.equal(toolAssetsViaSite(plain, SB, SITE), plain);
});

test("素材の中継: 行き先は、公開サイトが読む Supabase のツールの素材の所の、決まった形の名前だけ", () => {
  assert.equal(assetSourceUrl("p129/glue_gun-9988816ffc.glb", SB), asset("p129/glue_gun-9988816ffc.glb"));
  assert.equal(assetSourceUrl("p129/glue_gun-9988816ffc.glb", undefined), null);
  assert.equal(assetSourceUrl("p129/glue_gun-9988816ffc.glb", "http://abcdefgh.supabase.co"), null);
  for (const r of ["p129/../x-9988816ffc.glb", "../db-backups/x-9988816ffc.glb", "p129/glue_gun.glb", "p129/glue_gun-9988816ffc.exe", "p129/a/b-9988816ffc.glb", "p129/glue_gun-9988816ffc.glb?x"]) assert.equal(assetSourceUrl(r, SB), null, r);
  // CDN とブラウザに1年取っておき、枠から読める。種類は拡張子から決める
  assert.match(ASSET_HEADERS["CDN-Cache-Control"], /max-age=31536000/);
  assert.match(ASSET_HEADERS["Cache-Control"], /max-age=31536000/);
  assert.equal(ASSET_HEADERS["Access-Control-Allow-Origin"], "*");
  assert.match(ASSET_MISS_HEADERS["CDN-Cache-Control"], /max-age=60$/);
  assert.equal(ASSET_TYPES.glb, "model/gltf-binary");
  // 公開サイトの読み込み口が使っている
  assert.match(readFileSync(new URL("../lp-site/src/lib/supabase.ts", import.meta.url), "utf8"), /toolAssetsViaSite\(normalizeLp\(row\.content\), process\.env\.SUPABASE_URL, SITE_URL\)/);
});

test("素材の中継（入口）: Supabase から読んで流し、Cookie などの見出しは渡さない。無い・読めないときは少しだけ取っておく", async () => {
  const realFetch = globalThis.fetch;
  const prev = process.env.SUPABASE_URL;
  process.env.SUPABASE_URL = SB;
  const asked: string[] = [];
  let status = 200;
  globalThis.fetch = (async (u: string | URL) => {
    asked.push(String(u));
    if (status !== 200) return new Response("x", { status });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "text/html", "content-length": "3", "set-cookie": "__cf_bm=x; Domain=supabase.co", "cache-control": "max-age=3600" } });
  }) as typeof fetch;
  const call = (rest: string) => GET(new Request(`https://hitoride.app/a/tool-assets/${rest}`), { params: Promise.resolve({ path: rest.split("/") }) });
  try {
    const ok = await call("p129/glue_gun-9988816ffc.glb");
    assert.equal(ok.status, 200);
    assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [1, 2, 3]);
    assert.equal(ok.headers.get("content-type"), "model/gltf-binary");
    assert.equal(ok.headers.get("content-length"), "3");
    assert.equal(ok.headers.get("set-cookie"), null);
    assert.match(ok.headers.get("cdn-cache-control") ?? "", /max-age=31536000/);
    assert.equal(ok.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(asked, [asset("p129/glue_gun-9988816ffc.glb")]);
    // 縮めて返したときは、長さを渡さない（fetch が元に戻した中身と合わなくなる）
    const realFetch2 = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-encoding": "gzip", "content-length": "2" } })) as typeof fetch;
    const gz = await call("p129/glue_gun-9988816ffc.glb");
    assert.equal(gz.headers.get("content-length"), null);
    globalThis.fetch = realFetch2;
    // 形の違う名前は、Supabase に読みに行かずに 404
    const bad = await call("p129/../x-9988816ffc.glb");
    assert.equal(bad.status, 404);
    assert.equal(asked.length, 1);
    status = 404;
    assert.equal((await call("p129/nope-0000000000.glb")).status, 404);
    status = 402;
    const down = await call("p129/glue_gun-9988816ffc.glb");
    assert.equal(down.status, 502);
    assert.match(down.headers.get("cdn-cache-control") ?? "", /max-age=60$/);
  } finally {
    globalThis.fetch = realFetch;
    if (prev === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prev;
  }
});
