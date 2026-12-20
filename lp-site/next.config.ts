import type { NextConfig } from "next";

// 前の公開サイトのURL（Vercel が最初に付けたもの）。12/20 に hitoride.app を取ったので、こちらから新しいURLへ移す
// 移すのは、Vercel が本番のドメインとして新しいURLを渡してくれたとき（hitoride.app をつないだあと）だけ。手元やプレビューでは移さない
// /api/ は移さない（移る前に開いたページや、ツールが記録を送る先が、そのまま動くように）
// 投稿の専用リンクの ?s=… などのクエリは、そのまま付いて移る
const OLD_HOST = "hitoride.vercel.app";
const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim().toLowerCase() ?? "";

const nextConfig: NextConfig = {
  // このフォルダを基準にする（ダッシュボードの中に公開サイトがあり、自動の判定だと親を見てしまう）
  turbopack: { root: process.cwd() },
  async redirects() {
    if (!prod || prod === OLD_HOST || prod.endsWith(".vercel.app")) return [];
    return [{ source: "/:path((?!api/).*)", has: [{ type: "host", value: OLD_HOST }], destination: `https://${prod}/:path`, permanent: true }];
  },
};

export default nextConfig;
