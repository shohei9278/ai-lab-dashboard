import { pendingMockHtml } from "@/lib/mockStage";
import { isOwner } from "@/lib/viewer";
import { wrapToolHtml } from "../../../../../lp-site/src/lp/toolHtml";
import { libsForHtml } from "../../../../../lp-site/src/lp/toolLibs";

// 作り込む前のモックを、公開サイトのツールと同じ枠（CSP・ライブラリの埋め込み）に入れて返す（判断待ちのカードの iframe で動かす。mockStage.ts）
// 公開前のものなので運営者だけ。作る側が書いた HTML なので、ダッシュボードと同じ場所として動かさない（CSP の sandbox。直接開いても同じ）
// 判断待ちのものだけ返す（決めたあと・新しいモックに置き換えたあとは 404）
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isOwner())) return new Response("Forbidden", { status: 403 });
  const html = pendingMockHtml(Number((await params).id));
  if (!html) return new Response("Not found", { status: 404 });
  return new Response(wrapToolHtml(html, { fonts: true, libs: await libsForHtml(html) }), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "sandbox allow-scripts", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
  });
}
