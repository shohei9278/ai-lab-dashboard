// ホーム画面に置けるアプリ（ツールごと）の Service Worker（lp-site/src/lp/toolApp.ts・AddToHome.tsx）
// - ツールのページ（/p72 など。公開サイトの案件のページは p と番号）を開いたときだけ、まず通信で取りに行き、
//   取れたら最後に開いた中身として残し、通信できないときは残した中身を出す（電波が弱いところで開けないことを減らす）
// - ほかのリクエスト（画像・API・ほかのページ）には手を出さない
// - 残すのはページの HTML だけ。訪問者の入力や保存したものは残さない
const CACHE = "lab-tool-pages-v1";
const TOOL_PAGE = /^\/p\d{1,6}$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("lab-tool-pages-") && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.mode !== "navigate") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !TOOL_PAGE.test(url.pathname)) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(url.pathname, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.open(CACHE).then((c) => c.match(url.pathname)).then((hit) => hit || Response.error())),
  );
});
