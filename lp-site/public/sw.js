// ホーム画面に置けるアプリ（ツールごと）の Service Worker（lp-site/src/lp/toolApp.ts・AddToHome.tsx）
// - ツールのページ（/p72 など。公開サイトの案件のページは p と番号）を開いたときだけ、まず通信で取りに行き、
//   取れたら最後に開いた中身として残し、通信できないときは残した中身を出す（電波が弱いところで開けないことを減らす）
// - 残すのは、アプリの設定（manifest）が付いた HTML、つまり公開中の動くツールのページだけ（事前登録のページなど、ツールのないページは残さない）
// - 残すときの名前は、パスと、表示を変えるクエリ（結果の番号 ?r= など）。数えるための印（?s=）だけは除く（結果つきのリンクを取り違えない）
// - 書き込みが終わるまで Service Worker を止めない（waitUntil）。ページの応答は待たせない
// - ほかのリクエスト（画像・API・ほかのページ）には手を出さない。残すのはページの HTML だけで、訪問者の入力や保存したものは残さない
// （PR #247 の ai-review の指摘）
const CACHE = "lab-tool-pages-v2";
const TOOL_PAGE = /^\/p\d{1,6}$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("lab-tool-pages-") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

function keyOf(url) {
  const q = new URLSearchParams(url.search);
  q.delete("s");
  q.sort();
  const rest = q.toString();
  return url.pathname + (rest ? `?${rest}` : "");
}

async function remember(key, res) {
  if (!res.ok || res.type !== "basic" || !(res.headers.get("content-type") || "").includes("text/html")) return;
  const html = await res.clone().text();
  // アプリの設定が付いたページだけ（公開中の動くツールのページ）
  if (!/<link[^>]+rel="manifest"/i.test(html)) return;
  const cache = await caches.open(CACHE);
  await cache.put(key, res);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.mode !== "navigate") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !TOOL_PAGE.test(url.pathname)) return;
  const key = keyOf(url);
  e.respondWith(
    fetch(req)
      .then((res) => {
        e.waitUntil(remember(key, res.clone()).catch(() => {}));
        return res;
      })
      .catch(() => caches.open(CACHE).then((c) => c.match(key)).then((hit) => hit || Response.error())),
  );
});
