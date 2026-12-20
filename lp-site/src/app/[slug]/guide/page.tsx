import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { getLp } from "@/lib/supabase";
import { SITE_NAME } from "@/lib/site";
import { guidePath, guideTitle, hasGuide } from "@/lp/guide";
import { RelatedPages } from "../RelatedPages";

// 遊ぶ画面だけの短いツールの、遊び方・解説のページ（lp/guide.ts）
// 中身は、ページを作ったときに書いた文（見出し・一行の説明・遊び方・特徴・よくある質問）だけ。新しく文を作らない
// 訪問は GA のページの表示（このページのパス）で数える。ツールの「開いた」には数えない（Tracker を置かない）
export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const lp = await getLp(slug);
  if (!lp || lp.status !== "published" || !hasGuide(lp.content)) return { title: SITE_NAME };
  const title = `${guideTitle(lp.title)}｜${SITE_NAME}`;
  return {
    title,
    description: lp.content.subheadline,
    alternates: { canonical: guidePath(slug) },
    openGraph: { title, description: lp.content.subheadline, siteName: SITE_NAME, type: "article", locale: "ja_JP", url: guidePath(slug), images: [{ url: `/${slug}/opengraph-image?v=${lp.version}`, width: 1200, height: 630 }] },
    twitter: { card: "summary_large_image", title, description: lp.content.subheadline },
  };
}

export default async function GuidePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const lp = await getLp(slug);
  if (!lp || lp.status !== "published" || !hasGuide(lp.content)) notFound();
  const c = lp.content;
  // s=related は「サイトの中から来た」の目印（ダッシュボードで分けて数える）
  const play = `/${lp.slug}?s=related`;
  const steps = c.steps ?? [];
  return (
    <main>
      <article className="mx-auto max-w-3xl px-4 py-10">
        <nav aria-label="現在の場所" className="text-xs text-ink-2">
          <Link href="/" className="underline">{SITE_NAME}</Link>
          {" ＞ "}
          <Link href={play} className="underline">{lp.title}</Link>
          {" ＞ 遊び方・解説"}
        </nav>
        <h1 className="mt-3 text-2xl font-bold">{guideTitle(lp.title)}</h1>
        {c.headline && c.headline !== lp.title && <p className="mt-3 text-lg font-bold">{c.headline}</p>}
        {c.subheadline && <p className="mt-2 text-ink-2">{c.subheadline}</p>}
        <Link href={play} className="mt-6 block overflow-hidden rounded-xl border border-line">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/${lp.slug}/opengraph-image?v=${lp.version}`} alt={`${lp.title}の画面`} className="aspect-[1200/630] w-full object-cover" />
        </Link>
        <p className="mt-4 text-center">
          <Link href={play} className="inline-block rounded-full bg-accent px-6 py-3 text-sm font-bold text-accent-ink">このまま遊ぶ（無料・登録なし）</Link>
        </p>

        {steps.length > 0 && (
          <section aria-labelledby="guide-steps" className="mt-10">
            <h2 id="guide-steps" className="text-xl font-bold">遊び方</h2>
            <ol className="mt-4 space-y-4">
              {steps.map((s, i) => (
                <li key={`${i}-${s.title}`} className="flex gap-3">
                  <span aria-hidden className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-sm font-bold">{i + 1}</span>
                  <div>
                    <h3 className="font-bold">{s.title}</h3>
                    {s.body && <p className="mt-1 text-sm text-ink-2">{s.body}</p>}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}

        {c.features.length > 0 && (
          <section aria-labelledby="guide-features" className="mt-10">
            <h2 id="guide-features" className="text-xl font-bold">特徴</h2>
            <ul className="mt-4 space-y-3">
              {c.features.map((f) => (
                <li key={f.title} className="rounded-xl border border-line p-4">
                  <h3 className="font-bold">{f.title}</h3>
                  {f.body && <p className="mt-1 text-sm text-ink-2">{f.body}</p>}
                </li>
              ))}
            </ul>
          </section>
        )}

        {c.faq.length > 0 && (
          <section aria-labelledby="guide-faq" className="mt-10">
            <h2 id="guide-faq" className="text-xl font-bold">よくある質問</h2>
            <dl className="mt-4 space-y-4">
              {c.faq.map((f) => (
                <div key={f.q}>
                  <dt className="font-bold">{f.q}</dt>
                  <dd className="mt-1 text-sm text-ink-2">{f.a}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        <p className="mt-10 text-center">
          <Link href={play} className="inline-block rounded-full bg-accent px-6 py-3 text-sm font-bold text-accent-ink">遊んでみる</Link>
        </p>
      </article>
      <RelatedPages slug={lp.slug} />
    </main>
  );
}
