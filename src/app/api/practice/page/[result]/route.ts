import { getResult } from "@/lib/practice";
import { wrapToolHtml } from "../../../../../../lp-site/src/lp/toolHtml";
import { libsForHtml } from "../../../../../../lp-site/src/lp/toolLibs";

// 練習の見本のページを、公開サイトのツールと同じ枠（CSP・ライブラリの埋め込み）に入れて返す（運営者の画面の iframe で動かす）
// 作る側が書いた HTML なので、ダッシュボードと同じ場所として動かさない（CSP の sandbox で、別の場所として扱わせる。直接開いても同じ）
export async function GET(_req: Request, { params }: { params: Promise<{ result: string }> }) {
  const r = getResult(Number((await params).result));
  if (!r) return new Response("Not found", { status: 404 });
  return new Response(wrapToolHtml(r.html, { fonts: true, libs: await libsForHtml(r.html) }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "sandbox allow-scripts", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
  });
}
