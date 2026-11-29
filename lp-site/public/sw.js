// ホーム画面に置けるアプリ（ツールごと）の Service Worker（lp-site/src/lp/toolApp.ts・AddToHome.tsx）
// - ツールのページ（/p72 など。公開サイトの案件のページは p と番号）を開いたときだけ、まず通信で取りに行き、
//   取れたら最後に開いた中身として残し、通信できないときは残した中身を出す（電波が弱いところで開けないことを減らす）
// - 残すのは、アプリの設定（manifest）が付いた HTML、つまり公開中の動くツールのページだけ（事前登録のページなど、ツールのないページは残さない）
// - 残すときの名前は、パスと結果の番号（?r=）だけ。数えるための印（?s=）は除く。それ以外のクエリが付いた URL は残さない
//   （広告の印などで同じページがたまり続けないように。PR #247 の ai-review の指摘）
// - 通信して、公開を終えた（404・410）・ツールでなくなった（HTML でない・manifest がない）と分かったら、そのツールの保存（結果つきの分も）を消す
//   消したあとに、それより前に開き始めた応答が届いても残さない（ツールごとに消した回数を数え、書き込みは1つずつ順に行う。PR #248 の ai-review の指摘）
// - 残したものは14日で使わない。残すのは多くても30ページで、古いものから消す
// - 書き込みが終わるまで Service Worker を止めない（waitUntil）。ページの応答は待たせない
// - ほかのリクエスト（画像・API・ほかのページ）には手を出さない。残すのはページの HTML だけで、訪問者の入力や保存したものは残さない
const CACHE = "lab-tool-pages-v3";
const TOOL_PAGE = /^\/p\d{1,6}$/;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 30;
const SAVED_AT = "x-lab-saved-at";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("lab-tool-pages-") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// 残すときの名前（パスと結果の番号だけ）と、残してよい URL か（結果の番号と ?s= 以外のクエリがなく、結果の番号は1つだけ）
function keyOf(url) {
  const rs = url.searchParams.getAll("r");
  const r = rs.length === 1 && /^\d{1,2}$/.test(rs[0]) ? rs[0] : null;
  const ok = [...url.searchParams.keys()].every((k) => k === "r" || k === "s") && (rs.length === 0 || r !== null);
  return { key: url.pathname + (r !== null ? `?r=${r}` : ""), storable: ok };
}

// ページの HTML に、アプリの設定（<link rel="manifest">）があるか。rel の値を空白で区切った中に manifest があるかで見る（data-rel などは見ない）
function hasManifest(html) {
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const m = /\srel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    const rel = m ? (m[1] ?? m[2] ?? m[3]) : "";
    if (rel.toLowerCase().split(/\s+/).includes("manifest")) return true;
  }
  return false;
}

// 書き込み（残す・消す）は1つずつ順に行う
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn, fn));
// ツールごとの、保存を消した回数（開き始めたときと変わっていたら、その応答は残さない）
const gens = new Map();
const genOf = (pathname) => gens.get(pathname) || 0;

// そのツールの保存を全部消す（結果つきの分も）
function forget(pathname) {
  gens.set(pathname, genOf(pathname) + 1);
  return serial(async () => {
    const cache = await caches.open(CACHE);
    const keys = await cache.keys();
    await Promise.all(keys.filter((k) => new URL(k.url).pathname === pathname).map((k) => cache.delete(k)));
  });
}

async function remember(url, key, storable, gen, res) {
  if (res.status === 404 || res.status === 410) return forget(url.pathname);
  // 通信の失敗・5xx などは、保存を残したままにする
  if (!res.ok || res.type !== "basic") return;
  // 通信は成功したのに HTML でない・アプリの設定が付いていない（ツールでなくなった）なら、そのツールの保存を消す
  if (!(res.headers.get("content-type") || "").includes("text/html")) return forget(url.pathname);
  const html = await res.text();
  if (!hasManifest(html)) return forget(url.pathname);
  if (!storable) return;
  const headers = new Headers(res.headers);
  headers.set(SAVED_AT, String(Date.now()));
  return serial(async () => {
    // 開き始めてから、このツールの保存を消していたら残さない
    if (genOf(url.pathname) !== gen) return;
    const cache = await caches.open(CACHE);
    await cache.delete(key);
    await cache.put(key, new Response(html, { status: res.status, statusText: res.statusText, headers }));
    // 多くても MAX_PAGES ページ。古いもの（先に入れたもの）から消す
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_PAGES)).map((k) => cache.delete(k)));
  });
}

async function fallback(key) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(key);
  const at = Number(hit?.headers.get(SAVED_AT));
  if (!hit || !Number.isFinite(at) || Date.now() - at > MAX_AGE_MS) return Response.error();
  return hit;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.mode !== "navigate") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !TOOL_PAGE.test(url.pathname)) return;
  const { key, storable } = keyOf(url);
  const gen = genOf(url.pathname);
  e.respondWith(
    fetch(req)
      .then((res) => {
        e.waitUntil(remember(url, key, storable, gen, res.clone()).catch(() => {}));
        return res;
      })
      .catch(() => fallback(key)),
  );
});
