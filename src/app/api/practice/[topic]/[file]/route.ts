import fs from "node:fs";
import { practiceFile } from "@/lib/practice";

// 見た目の練習の画像（お題の見本・撮った画面）。運営者の画面だけで見る（見本は公開しない画像なので、来た人には proxy.ts で出さない）
// ブラウザにも残さない（ログアウトしたあと、残った画像が運営者の確かめなしに出ないように。PR #537 の ai-review の指摘）
export async function GET(_req: Request, { params }: { params: Promise<{ topic: string; file: string }> }) {
  const { topic, file } = await params;
  const f = practiceFile(Number(topic), file);
  if (!f) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(fs.readFileSync(f.path)), { headers: { "Content-Type": f.type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
}
