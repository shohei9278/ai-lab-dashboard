import { ASSET_HEADERS, ASSET_MISS_HEADERS, ASSET_TYPES, assetSourceUrl } from "../../../../lp/assetProxy";

// ツールの素材を、このサイトの住所から配る（12/31。docs/design-asset-proxy.md・lp/assetProxy.ts）
// Supabase の公開用の置き場から読んで、そのまま流し、Vercel の CDN とブラウザに1年取っておいてもらう
// 外への中継（rewrites）では、Supabase の答えに Cookie が付いてくるので、CDN が取っておかなかった
export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const rest = (await params).path.join("/");
  const src = assetSourceUrl(rest, process.env.SUPABASE_URL);
  if (!src) return new Response("not found", { status: 404, headers: ASSET_MISS_HEADERS });
  const res = await fetch(src, { cache: "no-store", signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res || !res.ok || !res.body) {
    // 置き場に無いものは 404。Supabase が止まっている・読めないときは 502（どちらも少しだけ取っておく）
    void res?.body?.cancel();
    return new Response("not found", { status: res?.status === 404 || res?.status === 400 ? 404 : 502, headers: ASSET_MISS_HEADERS });
  }
  const ext = rest.slice(rest.lastIndexOf(".") + 1);
  const headers: Record<string, string> = { ...ASSET_HEADERS, "Content-Type": ASSET_TYPES[ext] ?? "application/octet-stream" };
  // 長さは、Supabase が縮めずに返したときだけ渡す（縮めて返すと fetch が元に戻すので、長さが中身と合わなくなる）
  const enc = res.headers.get("content-encoding");
  const len = res.headers.get("content-length");
  if ((!enc || enc === "identity") && len && /^\d+$/.test(len)) headers["Content-Length"] = len;
  return new Response(res.body, { status: 200, headers });
}
