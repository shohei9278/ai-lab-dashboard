import { ImageResponse } from "next/og";
import { getLp } from "@/lib/supabase";
import { SITE_NAME } from "@/lib/site";
import { SHARE_SIZE, ShareImage, shareFonts } from "@/lp/shareImage";

export const size = SHARE_SIZE;
export const contentType = "image/png";
export const alt = "サービスの紹介";

// SNSにURLを貼ったときに出る画像。サイトの中の一覧・「ほかの遊び」・関連のカード（/スラッグ/opengraph-image?v=版）にも使う
// CDN に1時間ためて使い回し、その後1日は古い画像を出しながら裏で作り直す（12/14）。
// 前は応答に何も付けず、Vercel が「ためない」（max-age=0）で返していた。#101 に人が集まり、無料枠（月4時間）の9割に達した日、
// 直近12時間の関数の CPU 時間の約7割（2,200回・18分）がこの画像だった
// 版が変わったときは、URL の v が変わるカードはすぐ新しい画像になる。v なしの URL（SNS のクローラーが読む）は、1時間たったあと最初に読まれたときに
// 古い画像を返しながら裏で作り直すので、その次に読まれたときから新しい画像になる（1時間たってからしばらく読まれなければ、そのあいだも古いまま）
const IMAGE_CACHE_CONTROL = "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400";

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const lp = await getLp(slug);
  if (!lp) return new Response("Not found", { status: 404 });
  const fonts = await shareFonts(lp.content, lp.title, SITE_NAME);
  return new ImageResponse(<ShareImage lp={lp.content} title={lp.title} siteName={SITE_NAME} />, { ...SHARE_SIZE, fonts, headers: { "Cache-Control": IMAGE_CACHE_CONTROL } });
}
