import { ImageResponse } from "next/og";
import { getLp } from "@/lib/supabase";
import { SITE_NAME } from "@/lib/site";
import { SHARE_SIZE, ShareImage, shareFonts } from "@/lp/shareImage";

export const size = SHARE_SIZE;
export const contentType = "image/png";
export const alt = "サービスの紹介";

// SNSにURLを貼ったときに出る画像
export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const lp = await getLp(slug);
  if (!lp) return new Response("Not found", { status: 404 });
  const fonts = await shareFonts(lp.content, lp.title, SITE_NAME);
  return new ImageResponse(<ShareImage lp={lp.content} title={lp.title} siteName={SITE_NAME} />, { ...SHARE_SIZE, fonts });
}
