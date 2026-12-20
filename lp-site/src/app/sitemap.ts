import type { MetadataRoute } from "next";
import { listGuides, listPages } from "@/lib/supabase";
import { SITE_URL } from "@/lib/site";
import { guidePath } from "@/lp/guide";

// 公開中のページの一覧（検索エンジン向け）。受付を終えたページは載せない。5分ごとに読み直す
export const revalidate = 300;

const base = SITE_URL;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const [{ tools, lps }, guides] = await Promise.all([listPages(), listGuides()]);
  return [
    { url: `${base}/`, changeFrequency: "daily", priority: 1 },
    ...tools.map((p) => ({ url: `${base}/${p.slug}`, changeFrequency: "weekly" as const, priority: 0.8 })),
    ...lps.map((p) => ({ url: `${base}/${p.slug}`, changeFrequency: "weekly" as const, priority: 0.5 })),
    // 遊ぶ画面だけのツールの、遊び方・解説のページ
    ...guides.map((g) => ({ url: `${base}${guidePath(g.slug)}`, changeFrequency: "monthly" as const, priority: 0.6 })),
    // 検索で見つかる解説ページ（提案箱 #60）
    { url: `${base}/guide/bingo-prize-budget`, changeFrequency: "monthly", priority: 0.7 },
    { url: `${base}/about`, changeFrequency: "yearly", priority: 0.3 },
    { url: `${base}/privacy`, changeFrequency: "yearly", priority: 0.1 },
  ];
}
