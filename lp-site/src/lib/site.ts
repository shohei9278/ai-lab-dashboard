// 運営者の情報（Vercel の環境変数で設定する）
export const SITE_NAME = process.env.SITE_NAME || "AI Product Lab";
export const CONTACT_EMAIL = process.env.CONTACT_EMAIL || "";
export const POLICY_UPDATED = process.env.POLICY_UPDATED || "2026年11月1日";

// Google アナリティクス4 の測定ID（G-XXXXXXXXXX）。未設定ならGAは読み込まない
const ga = process.env.GA_MEASUREMENT_ID?.trim() ?? "";
export const GA_MEASUREMENT_ID = /^G-[A-Z0-9]{4,20}$/.test(ga) ? ga : "";

// Google AdSense のサイト運営者 ID（公開してよい番号。12/21 に運営者が AdSense に登録した）
// 今はサイトの持ち主の確認（<meta name="google-adsense-account"> と public/ads.txt）にだけ使う。広告の読み込み（adsbygoogle.js）はまだ入れない
// 審査に通って広告を出すときに、プライバシーポリシーに広告のことを書き足してから入れる
export const ADSENSE_CLIENT = "ca-pub-1546302571057206";

// 実験のダッシュボード（公開サイト・通知・動画から同じものを使う）
export const DASHBOARD_URL = "https://ai-lab-dashboard-production-fc9e.up.railway.app";

// このサイトのURL（シェア画像・canonical・sitemap の絶対URLの基準）。Vercel が本番のドメインを渡してくれる
export const SITE_URL = (process.env.SITE_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "http://localhost:3000")).replace(/\/+$/, "");
