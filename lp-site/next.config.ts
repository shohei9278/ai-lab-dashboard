import type { NextConfig } from "next";

// 前の公開サイトのURL（Vercel が最初に付けたもの）。12/20 に hitoride.app を取ったので、こちらから新しいURLへ移す
// 移すのは、Vercel の本番で、本番のドメインとして新しいURLを渡してくれたとき（hitoride.app をつないだあと）だけ。手元やプレビューでは移さない（PR #504 の ai-review の指摘）
// /api と /api/… は移さない（移る前に開いたページや、ツールが記録を送る先が、そのまま動くように）
// 投稿の専用リンクの ?s=… などのクエリは、そのまま付いて移る
const OLD_HOST = "hitoride.vercel.app";
const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim().toLowerCase() ?? "";

const nextConfig: NextConfig = {
  // このフォルダを基準にする（ダッシュボードの中に公開サイトがあり、自動の判定だと親を見てしまう）
  turbopack: { root: process.cwd() },
  async redirects() {
    if (process.env.VERCEL_ENV !== "production" || !prod || prod === OLD_HOST || prod.endsWith(".vercel.app")) return [];
    // host の値は正規表現として読まれるので、点を文字どおりにし、前後もそろえる（ほかのホストを巻き込まない。PR #504 の ai-review の指摘）
    const host = `^${OLD_HOST.replace(/\./g, "\\.")}$`;
    return [{ source: "/:path((?!api(?:/|$)).*)", has: [{ type: "host", value: host }], destination: `https://${prod}/:path`, permanent: true }];
  },
};

export default nextConfig;
