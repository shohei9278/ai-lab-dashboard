// 人でない読み込み（クローラー・リンクのプレビューを作る取得・自動で動かすブラウザ）を、訪問・利用・ページの中の動きに数えない（提案箱 #154）
// Bluesky の投稿の多くが「訪問ちょうど1人・利用0」で、Threads も「1人」「2人」に偏っていた。計画が場所を選ぶ材料に混ざるため
// 名乗り（User-Agent）に次の印があれば、人でないとみなす。Bluesky のアプリはリンクを端末のブラウザで開くので、名乗りに Bluesky が付くのはプレビューの取得だけ
// 「bot」は「Googlebot/」「Slackbot-」のように後ろに区切りがあるときだけ見る
const BOT_WORD = /bot[/\-;]|\bbot\b/i;
const BOT_UA = /slackbot|crawl|spider|slurp|preview|externalhit|externalagent|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|bluesky|cardyb|embedly|python-requests|curl\/|wget|go-http-client|node-fetch|axios\//i;
// Android の名乗りの「(Linux; Android 10; CUBOT X30; wv)」の括弧には端末の名前が入るので、「bot」はそこを除いて見る
// （「CUBOT; wv」「CUBOT-X30」を人でないと見誤らないため。PR #303 のレビューの指摘）
const ANDROID_DEVICE = /\([^()]*\bAndroid\b[^()]*\)/gi;

// 名乗りがない・人でない印があるなら true
export function isBotUa(ua: string | null | undefined): boolean {
  if (!ua || !ua.trim()) return true;
  return BOT_UA.test(ua) || BOT_WORD.test(ua.replace(ANDROID_DEVICE, "()"));
}

// 訪問の記録（lp_views.ua_kind）に入れる、名乗りの短い分類（「端末-ブラウザ」。名乗りの全文・IP は残さない）
// 残った「1人」の訪問が何なのかを、あとで見分けるため
export function uaKind(ua: string): string {
  const os = /\b(iPhone|iPod|iPad)\b/.test(ua) ? "ios"
    : /\bAndroid\b/.test(ua) ? "android"
    : /\bWindows\b/.test(ua) ? "windows"
    : /\bMacintosh\b|\bMac OS X\b/.test(ua) ? "mac"
    : /\bCrOS\b/.test(ua) ? "chromeos"
    : /\bLinux\b/.test(ua) ? "linux"
    : "other";
  const browser = /\bEdg(e|A|iOS)?\//.test(ua) ? "edge"
    : /\b(Firefox|FxiOS)\//.test(ua) ? "firefox"
    : /; wv\)/.test(ua) || (os === "ios" && !/\bSafari\//.test(ua)) ? "webview"
    : /\b(Chrome|CriOS)\//.test(ua) ? "chrome"
    : /\bSafari\//.test(ua) ? "safari"
    : "other";
  return `${os}-${browser}`;
}

// 開いたページで、訪問をいつ送るか（Tracker）: 自動で動かすブラウザ（navigator.webdriver）なら送らない・
// 画面に出ていない（裏で開いた・先読み・プレビューを作るための描画）なら、画面に出るまで待つ
export function trackTiming(webdriver: boolean, visibility: string): "skip" | "now" | "wait" {
  if (webdriver) return "skip";
  return visibility === "visible" ? "now" : "wait";
}

type VisDoc = {
  visibilityState: string;
  addEventListener(type: "visibilitychange", fn: () => void): void;
  removeEventListener(type: "visibilitychange", fn: () => void): void;
};

// 画面に出たときに1回だけ start を動かす（訪問の送信と、部分の閲覧・スクロールの計測をまとめて始める。
// 一度も画面に出ずに閉じたページは、どれも送らない。PR #303 のレビューの指摘）。返す関数で、待つのをやめ、始めた計測を止める
export function startWhenVisible(doc: VisDoc, start: () => () => void): () => void {
  let stop: (() => void) | null = null;
  const onVisible = () => {
    if (doc.visibilityState !== "visible" || stop) return;
    doc.removeEventListener("visibilitychange", onVisible);
    stop = start();
  };
  if (doc.visibilityState === "visible") stop = start();
  else doc.addEventListener("visibilitychange", onVisible);
  return () => {
    doc.removeEventListener("visibilitychange", onVisible);
    stop?.();
  };
}
