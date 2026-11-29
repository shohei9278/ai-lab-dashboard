import { NextResponse } from "next/server";
import { getLp } from "@/lib/supabase";
import { appManifest } from "@/lp/toolApp";

// ツールごとの、ホーム画面に置けるアプリの manifest（toolApp.ts）。公開中の動くツールだけ
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const lp = await getLp(slug).catch(() => null);
  if (!lp || lp.status !== "published" || !lp.content.tool) return new Response("Not found", { status: 404 });
  return NextResponse.json(appManifest(lp.slug, lp.version, lp.title, lp.content), {
    headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}
