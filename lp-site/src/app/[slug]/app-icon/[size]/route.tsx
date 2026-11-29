import { ImageResponse } from "next/og";
import { getLp } from "@/lib/supabase";
import { loadJapaneseFont } from "@/lp/shareImage";
import { appColors, appIconSizeOk, appIconText } from "@/lp/toolApp";

// ホーム画面のアイコン（toolApp.ts）。ツールの色の上に、名前の最初の2文字を大きく出す。公開中の動くツールだけ
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string; size: string }> }) {
  const { slug, size } = await params;
  const n = Number(size);
  if (!Number.isInteger(n) || !appIconSizeOk(n)) return new Response("Not found", { status: 404 });
  const lp = await getLp(slug).catch(() => null);
  if (!lp || lp.status !== "published" || !lp.content.tool) return new Response("Not found", { status: 404 });
  const c = appColors(lp.content);
  const text = appIconText(lp.title);
  const bold = await loadJapaneseFont(text, 700);
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: c.accent, color: "#fff", fontFamily: "NotoSansJP", fontWeight: 700, fontSize: Math.round(n * (text.length > 1 ? 0.38 : 0.52)), letterSpacing: "-0.02em" }}>
        {text}
      </div>
    ),
    { width: n, height: n, fonts: bold ? [{ name: "NotoSansJP", data: bold, weight: 700, style: "normal" }] : [], headers: { "Cache-Control": "public, max-age=86400" } },
  );
}
