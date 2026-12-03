// 人でない読み込み（クローラー・リンクのプレビューを作る取得・自動で動かすブラウザ）を、訪問・利用・ページの中の動きに数えない（提案箱 #154）
// Bluesky の投稿の多くが「訪問ちょうど1人・利用0」で、Threads も「1人」「2人」に偏っていた。計画が場所を選ぶ材料に混ざるため
// 名乗り（User-Agent）に次の印があれば、人でないとみなす。Bluesky のアプリはリンクを端末のブラウザで開くので、名乗りに Bluesky が付くのはプレビューの取得だけ
// 「bot」は「Googlebot/」「Slackbot-」のように後ろに区切りがあるときだけ見る（端末の名前（CUBOT など）を人でないと見誤らないため）
const BOT_UA = /bot[/\-;]|\bbot\b|slackbot|crawl|spider|slurp|preview|externalhit|externalagent|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|bluesky|cardyb|embedly|python-requests|curl\/|wget|go-http-client|node-fetch|axios\//i;

// 名乗りがない・人でない印があるなら true
export function isBotUa(ua: string | null | undefined): boolean {
  if (!ua || !ua.trim()) return true;
  return BOT_UA.test(ua);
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
