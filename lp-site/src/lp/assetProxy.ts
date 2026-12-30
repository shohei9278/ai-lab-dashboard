import type { Lp, ToolFiles, ToolImages } from "./content";

// ツールの素材（3Dモデル・HDR・音・画像）を、このサイトの住所から配る（12/31。docs/design-asset-proxy.md）
// 12/31 の朝、来た人の画面が素材を Supabase から直接読み込んでいたため、Supabase の通信量が無料の上限を超え、
// Supabase が止められて、作品のページがすべて開けなくなった（#129 だけで 1人 約5MB）
// このサイトの /a/tool-assets/… を Supabase の同じ場所へ中継し（app/a/tool-assets/[...path]/route.ts）、Vercel の CDN に長く取っておいてもらう
// 素材の名前には中身の印（ハッシュ）が付いていて、差し替えると名前が変わるので、同じ名前のまま中身が替わることはない

// 中継する場所（Supabase の公開用の置き場の中の、ツールの素材の所だけ）
export const TOOL_ASSET_STORAGE_PATH = "/storage/v1/object/public/lp-images/tool-assets/";
// このサイトの住所の側
export const TOOL_ASSET_SITE_PATH = "/a/tool-assets/";

// 中継してよい素材の名前の形（p129/desk_hdri-a02c9615ad.hdr のような、作品の印・名前・中身の印・拡張子。ダッシュボードの toolAssets.ts が付ける名前と同じ。「..」やほかの書き方は通さない）
const ASSET_REST = /^p\d{1,6}\/[a-z][a-z0-9_]{0,23}-[0-9a-f]{10}\.(glb|hdr|mp3|ogg|wav|png|jpg|webp)$/;

function hostOf(u: string | undefined): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" ? url.host : null;
  } catch {
    return null;
  }
}

// Supabase の素材の URL を、このサイトの住所の URL にする。ほかの URL・形の違うものは、そのまま返す
// supabaseUrl: 公開サイトが読んでいる Supabase の URL（中継の行き先と同じもの。ほかのプロジェクトの URL は中継しない）
// siteUrl: このサイトの URL（https://hitoride.app など）。枠の中（srcdoc・sandbox）から読むので、住所を付けた形にする
export function assetViaSite(u: string, supabaseUrl: string | undefined, siteUrl: string): string {
  const host = hostOf(supabaseUrl);
  if (!host || !/^https?:\/\/[^/\s"'<>]+$/.test(siteUrl)) return u;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return u;
  }
  if (url.protocol !== "https:" || url.host !== host || url.search || url.hash || url.username || url.password) return u;
  if (!url.pathname.startsWith(TOOL_ASSET_STORAGE_PATH)) return u;
  const rest = url.pathname.slice(TOOL_ASSET_STORAGE_PATH.length);
  if (!ASSET_REST.test(rest)) return u;
  return `${siteUrl}${TOOL_ASSET_SITE_PATH}${rest}`;
}

const mapUrls = <T extends ToolImages | ToolFiles>(m: T | undefined, f: (u: string) => string): T | undefined =>
  m ? (Object.fromEntries(Object.entries(m).map(([k, u]) => [k, f(u)])) as T) : m;

// 公開の中身のツールの素材（images・files）を、このサイトの住所から読むようにする
export function toolAssetsViaSite(lp: Lp, supabaseUrl: string | undefined, siteUrl: string): Lp {
  if (!lp.tool || (!lp.tool.images && !lp.tool.files)) return lp;
  const f = (u: string) => assetViaSite(u, supabaseUrl, siteUrl);
  return { ...lp, tool: { ...lp.tool, images: mapUrls(lp.tool.images, f), files: mapUrls(lp.tool.files, f) } };
}

// 中継の行き先（公開サイトが読んでいる Supabase の、その素材の URL）。名前の形が違う・行き先が分からないときは null
// rest: /a/tool-assets/ のあとの部分（p129/desk_hdri-a02c9615ad.hdr）
export function assetSourceUrl(rest: string, supabaseUrl: string | undefined): string | null {
  const host = hostOf(supabaseUrl);
  if (!host || !ASSET_REST.test(rest)) return null;
  return `https://${host}${TOOL_ASSET_STORAGE_PATH}${rest}`;
}
// 中継の答えに付ける見出し（app/a/tool-assets/[...path]/route.ts）
// - Supabase の答えの見出しはそのまま渡さない（Cookie（__cf_bm）が付いてくるので、Vercel の CDN が取っておかなかった。12/31 に確かめた）
// - CDN-Cache-Control: Vercel の CDN に1年取っておいてもらう（名前に中身の印があるので替わらない）
// - Cache-Control: 見た人のブラウザにも1年取っておいてもらう（Supabase の初めの値は1時間で、時間をおいて来るとまた読み込んでいた）
// - Access-Control-Allow-Origin: 枠（sandbox で住所なし）から fetch・crossOrigin の画像で読むため
export const ASSET_HEADERS: Record<string, string> = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "CDN-Cache-Control": "public, max-age=31536000, immutable",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff",
};
// 素材の種類（拡張子から決める。Supabase の答えの種類は使わない）
export const ASSET_TYPES: Record<string, string> = {
  glb: "model/gltf-binary", hdr: "image/vnd.radiance", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav",
  png: "image/png", jpg: "image/jpeg", webp: "image/webp",
};
// 見つからない・読めなかったときの答えは、CDN に少しだけ取っておく（同じ失敗で Supabase を何度も読まない。直ったらすぐ戻る）
export const ASSET_MISS_HEADERS: Record<string, string> = {
  "Cache-Control": "public, max-age=60",
  "CDN-Cache-Control": "public, max-age=60",
  "Access-Control-Allow-Origin": "*",
};
