import type { MetadataRoute } from "next";
import { APP_BG } from "@/lib/appIcon";

// スマホのホーム画面に置けるようにする（PWA。11/30 に運営者が決めた）
// オフラインで開くための仕組み（service worker）は入れない。古い数字が残って見えたり、運営者だけが見られる画面を端末にため込んだりしないように
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "AI Product Lab",
    short_name: "AI Lab",
    description: "AIが自動でプロダクトを作って改善する実験のダッシュボード",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: APP_BG,
    theme_color: APP_BG,
    lang: "ja",
    icons: [
      { src: "/icon/192", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon/512", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
