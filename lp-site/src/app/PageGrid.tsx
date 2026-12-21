import Link from "next/link";
import type { ListedPage } from "@/lib/supabase";
import { SITE_CATEGORIES, isSiteCategory } from "@/lp/categories";
import { guidePath } from "@/lp/guide";

// 一覧のカード（ツールと事前登録のページで同じ形）
// showTag: カードの上にカテゴリのタグ（「診断・占い」など）を出す（ツールの一覧だけ。カテゴリがないものには出さない）
// guides: 遊び方・解説のページがあるツール（あれば、カードに「遊ぶ」と「遊び方」のボタンを並べる。12/20 に運営者が決めた）
// limit: 最初に見せる件数。それより後ろのカードも HTML には入れておき、隠すだけにする（検索エンジンがリンクをたどれるように。隠したカードの画像は読み込まない）
export function PageGrid({ pages, showTag = false, guides, limit }: { pages: ListedPage[]; showTag?: boolean; guides?: ReadonlySet<string>; limit?: number }) {
  return (
    <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {pages.map((t, i) => {
        // s=index は「一覧から来た」の目印（ダッシュボードで分けて数える）
        const href = `/${t.slug}?s=index`;
        const guide = guides?.has(t.slug);
        const tool = !!guides;
        // 事前登録のページのカードは、今までどおりカード全体を1つのリンクにする（ボタンを並べるのはツールのカードだけ。PR #506 の ai-review の指摘）
        if (!tool) {
          return (
            <li key={t.slug} className={limit !== undefined && i >= limit ? "hidden" : undefined}>
              <Link href={href} className="block overflow-hidden rounded-xl border border-black/10 transition hover:border-black/30">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/${t.slug}/opengraph-image?v=${t.version}`} alt="" loading="lazy" className="aspect-[1200/630] w-full object-cover" />
                <div className="p-3">
                  {showTag && isSiteCategory(t.category) && (
                    <span className="mb-1.5 inline-block rounded-full bg-black/5 px-2 py-0.5 text-xs text-ink-2">{SITE_CATEGORIES[t.category].label}</span>
                  )}
                  <h3 className="font-bold">{t.title}</h3>
                  {t.playsText && <p className="mt-0.5 text-xs font-medium text-ink-2">{t.playsText}</p>}
                  {t.sub && <p className="mt-1 text-sm text-ink-2">{t.sub}</p>}
                </div>
              </Link>
            </li>
          );
        }
        return (
          <li key={t.slug} className={`${limit !== undefined && i >= limit ? "hidden" : "flex"} flex-col overflow-hidden rounded-xl border border-black/10 transition hover:border-black/30`}>
            <Link href={href} tabIndex={-1} aria-hidden>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/${t.slug}/opengraph-image?v=${t.version}`} alt="" loading="lazy" className="aspect-[1200/630] w-full object-cover" />
            </Link>
            <div className="flex flex-1 flex-col p-3">
              {showTag && isSiteCategory(t.category) && (
                <span className="mb-1.5 self-start rounded-full bg-black/5 px-2 py-0.5 text-xs text-ink-2">{SITE_CATEGORIES[t.category].label}</span>
              )}
              {/* data-card-title: 「もっと見る」のあと、新しく出た最初のカードへ移るための目印（ToolList.tsx） */}
              <h3 className="font-bold"><Link href={href} data-card-title="" className="hover:underline">{t.title}</Link></h3>
              {/* 遊んだ人数（100人以上だけ丸めて出す。playsLabel.ts） */}
              {t.playsText && <p className="mt-0.5 text-xs font-medium text-ink-2">{t.playsText}</p>}
              {/* 説明文は途中で切らず、全文を出す（どんなツールかを選ぶ前に読めるように） */}
              {t.sub && <p className="mt-1 text-sm text-ink-2">{t.sub}</p>}
              <div className="mt-auto flex gap-2 pt-3">
                <Link href={href} className="flex-1 rounded-full bg-accent px-3 py-2 text-center text-sm font-bold text-accent-ink">遊ぶ</Link>
                {/* 解説ページにも「一覧から来た」の目印を付ける（PR #506 の ai-review の指摘） */}
                {guide && <Link href={`${guidePath(t.slug)}?s=index`} className="flex-1 rounded-full border border-black/15 px-3 py-2 text-center text-sm font-bold text-ink-2 hover:border-black/40">遊び方</Link>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
