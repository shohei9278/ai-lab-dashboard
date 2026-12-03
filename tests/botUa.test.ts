import assert from "node:assert/strict";
import { test } from "node:test";
import { isBotUa, startWhenVisible, trackTiming, uaKind } from "../lp-site/src/lp/botUa";

// 人の端末の名乗り（ふつうのブラウザ・SNS のアプリの中のブラウザ）
const HUMAN = {
  iphoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  androidChrome: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  cubot: "Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  cubotWebview: "Mozilla/5.0 (Linux; Android 10; CUBOT; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36",
  cubotHyphen: "Mozilla/5.0 (Linux; Android 11; CUBOT-X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  threadsApp: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Barcelona 360.0.0.0",
  instagramAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 Instagram 350.0.0.0",
  winEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  macFirefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.1; rv:133.0) Gecko/20100101 Firefox/133.0",
};

test("人でない読み込み（クローラー・プレビューの取得・自動で動かすブラウザ・名乗りなし）を見分ける", () => {
  for (const ua of [
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)",
    "Bluesky",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
    "Twitterbot/1.0",
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)",
    "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
    "WhatsApp/2.23 link preview",
    "python-requests/2.31.0",
    "curl/8.5.0",
    "",
    null,
  ]) assert.equal(isBotUa(ua), true, String(ua));
});

test("人の端末（SNS のアプリの中を含む・名前に bot が入る端末）は人でないとみなさない", () => {
  for (const [name, ua] of Object.entries(HUMAN)) assert.equal(isBotUa(ua), false, name);
});

test("名乗りの短い分類は「端末-ブラウザ」だけで、名乗りの全文を残さない", () => {
  assert.equal(uaKind(HUMAN.iphoneSafari), "ios-safari");
  assert.equal(uaKind(HUMAN.androidChrome), "android-chrome");
  assert.equal(uaKind(HUMAN.threadsApp), "ios-webview");
  assert.equal(uaKind(HUMAN.instagramAndroid), "android-webview");
  assert.equal(uaKind(HUMAN.winEdge), "windows-edge");
  assert.equal(uaKind(HUMAN.macFirefox), "mac-firefox");
  assert.equal(uaKind(""), "other-other");
  for (const ua of Object.values(HUMAN)) assert.match(uaKind(ua), /^[a-z]+-[a-z]+$/);
});

test("自動で動かすブラウザは訪問を送らず、画面に出ていない読み込みは画面に出るまで待つ", () => {
  assert.equal(trackTiming(true, "visible"), "skip");
  assert.equal(trackTiming(true, "hidden"), "skip");
  assert.equal(trackTiming(false, "hidden"), "wait");
  assert.equal(trackTiming(false, "prerender"), "wait");
  assert.equal(trackTiming(false, "visible"), "now");
});

// 画面に出たときだけ、訪問と行動の計測をまとめて始める（PR #303 のレビューの指摘）
function fakeDoc(state: string) {
  const fns = new Set<() => void>();
  return {
    visibilityState: state,
    addEventListener: (_: "visibilitychange", fn: () => void) => void fns.add(fn),
    removeEventListener: (_: "visibilitychange", fn: () => void) => void fns.delete(fn),
    fire(next: string) { this.visibilityState = next; for (const fn of [...fns]) fn(); },
    listeners: () => fns.size,
  };
}

test("非表示で開いてそのまま閉じたページは、訪問も行動の計測も始めない", () => {
  const doc = fakeDoc("hidden");
  let started = 0;
  const cleanup = startWhenVisible(doc, () => { started++; return () => {}; });
  doc.fire("hidden");
  cleanup();
  assert.equal(started, 0);
  assert.equal(doc.listeners(), 0);
});

test("非表示で開いて後から表示したら、そのときに1回だけ始め、閉じたら止める", () => {
  const doc = fakeDoc("prerender");
  let started = 0, stopped = 0;
  const cleanup = startWhenVisible(doc, () => { started++; return () => { stopped++; }; });
  assert.equal(started, 0);
  doc.fire("visible");
  doc.fire("hidden");
  doc.fire("visible");
  assert.equal(started, 1);
  cleanup();
  assert.equal(stopped, 1);
});

test("表示されて開いたページは、すぐに始める", () => {
  const doc = fakeDoc("visible");
  let started = 0;
  startWhenVisible(doc, () => { started++; return () => {}; });
  assert.equal(started, 1);
  assert.equal(doc.listeners(), 0);
});
