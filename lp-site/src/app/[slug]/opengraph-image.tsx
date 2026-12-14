import { ImageResponse } from "next/og";
import { getLp } from "@/lib/supabase";
import { SITE_NAME } from "@/lib/site";
import { SHARE_SIZE, ShareImage, shareFonts } from "@/lp/shareImage";

export const size = SHARE_SIZE;
export const contentType = "image/png";
export const alt = "サービスの紹介";

// SNSにURLを貼ったときに出る画像。サイトの中の一覧・「ほかの遊び」・関連のカード（/スラッグ/opengraph-image?v=版）にも使う
// CDN に1時間ためて使い回し、その後1日は古い画像を出しながら裏で作り直す（12/14）。
// 前は応答に何も付けず、Vercel が「ためない」（max-age=0）で返していたので、開かれるたびにフォントの取り寄せと描画をやり直していた。
// #101 に人が集まった日、関数の CPU 時間の約7割（2,200回・18分）がこの画像で、無料枠（月4時間）の9割に達した
// 版が変わったときは、URL の v が変わるカードはすぐ、SNS のクローラーが読む v なしの URL は最大1時間で新しい画像になる
const IMAGE_CACHE_CONTROL = "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400";

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const lp = await getLp(slug);
  if (!lp) return new Response("Not found", { status: 404 });
  const fonts = await shareFonts(lp.content, lp.title, SITE_NAME);
  return new ImageResponse(<ShareImage lp={lp.content} title={lp.title} siteName={SITE_NAME} />, { ...SHARE_SIZE, fonts, headers: { "Cache-Control": IMAGE_CACHE_CONTROL } });
}
