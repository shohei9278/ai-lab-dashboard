import fs from "node:fs";
import { gameRefShotServable } from "@/lib/gameRefs";

// ゲームの見本の画像（ダッシュボードの中だけで見る。来た人には proxy.ts で出さない）
export async function GET(_req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const p = gameRefShotServable(file);
  if (!p) return new Response("Not found", { status: 404 });
  return new Response(fs.readFileSync(p), { headers: { "Content-Type": p.endsWith(".png") ? "image/png" : "image/jpeg", "Cache-Control": "private, max-age=86400" } });
}
