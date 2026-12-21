"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ListedPage } from "@/lib/supabase";
import { SITE_CATEGORIES, SITE_CATEGORY_KEYS, isSiteCategory } from "@/lp/categories";
import { PageGrid } from "./PageGrid";
import { byRank } from "@/lp/playsLabel";

// すぐ使えるツールの一覧。各カードにカテゴリのタグ（診断・占い、計算・見積もり など）を付けて1つに並べ、
// 上のボタンで1つのカテゴリだけに絞り込める（カテゴリが多く、件数が少ないうちは、見出しごとに分けると間延びするため）
// カテゴリはダッシュボードが公開の中身に入れたもの。カテゴリがないツールは「そのほか」で絞り込める
// ボタンは、ツールが1件以上あるカテゴリだけ出す。カテゴリが1種類しかないときは、ボタンを出さない
// 並べ方は「新着順」（最初）と「人気順」（直近7日の遊んだ人の多い順。playsLabel.ts）を切り替えられる（12/18 に運営者が決めた）。URL にも残す（?s=popular）
// 遊んだ人数をまだ数えていない（lp_stats がない）ときは、切り替えを出さない
// 最初は PAGE 件だけ見せ、「もっと見る」で PAGE 件ずつ足す（縦に長くなりすぎないように。12/20 に運営者が決めた）。絞り込み・並べ方を変えたら最初に戻す
// guides: 遊び方・解説のページがあるツールの slug（カードに「遊び方」のボタンを出す）
const PAGE = 12;
const OTHER = "other";
type Choice = { key: string; label: string; pages: ListedPage[] };

export function ToolList({ tools, guides = [] }: { tools: ListedPage[]; guides?: string[] }) {
  const guideSet = useMemo(() => new Set(guides), [guides]);
  const [limit, setLimit] = useState(PAGE);
  // 「もっと見る」を押したら、新しく出た最初のカードの名前へ移る（キーボードで続きをたどれるように。ボタンが消えるときも同じ。PR #506 の ai-review の指摘）
  const listRef = useRef<HTMLDivElement>(null);
  const [focusAt, setFocusAt] = useState<number | null>(null);
  useEffect(() => {
    if (focusAt === null) return;
    listRef.current?.querySelectorAll<HTMLElement>("[data-card-title]")[focusAt]?.focus();
    // 移したら目印を消す（外の DOM に合わせる処理なので、ここで state を変える）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFocusAt(null);
  }, [focusAt]);
  const choices: Choice[] = [
    ...SITE_CATEGORY_KEYS.map((k) => ({ key: k, label: SITE_CATEGORIES[k].label, pages: tools.filter((t) => t.category === k) })),
    { key: OTHER, label: "そのほか", pages: tools.filter((t) => !isSiteCategory(t.category)) },
  ].filter((c) => c.pages.length > 0);
  const [selected, setSelected] = useState("all");
  const [popular, setPopular] = useState(false);
  const canSort = tools.some((t) => typeof t.popularRank === "number");
  // 絞り込みは URL（?c=calc など）にも残す（そのまま人に送れるように）。最初の表示はサーバーと同じ「すべて」にして、読み込んだあとに合わせる
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const c = q.get("c");
    // URL に合わせて一度だけ選び直す（外の状態を読む同期なので、ここで state を変える）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (c && choices.some((x) => x.key === c)) setSelected(c);
    if (q.get("s") === "popular" && canSort) setPopular(true);
    // choices は一覧から毎回作るので、最初の1回だけ見る
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const sortBy = (pop: boolean) => {
    setPopular(pop);
    setLimit(PAGE);
    const url = new URL(window.location.href);
    if (pop) url.searchParams.set("s", "popular");
    else url.searchParams.delete("s");
    window.history.replaceState(null, "", url);
  };
  const order = (pages: ListedPage[]) => (popular ? byRank(pages) : pages);
  const sorter = canSort ? (
    <div role="group" aria-label="並べ方" className="mt-3 flex gap-2 text-sm">
      {[{ pop: false, label: "新着順" }, { pop: true, label: "人気順" }].map((b) => (
        <button
          key={b.label}
          type="button"
          aria-pressed={popular === b.pop}
          onClick={() => sortBy(b.pop)}
          className={`rounded-full px-3 py-1 transition ${popular === b.pop ? "bg-black/80 text-white" : "text-ink-2 hover:bg-black/5"}`}
        >
          {b.label}
        </button>
      ))}
    </div>
  ) : null;
  const choose = (key: string) => {
    setSelected(key);
    setLimit(PAGE);
    const url = new URL(window.location.href);
    if (key === "all") url.searchParams.delete("c");
    else url.searchParams.set("c", key);
    window.history.replaceState(null, "", url);
  };

  const grid = (pages: ListedPage[]) => (
    <div ref={listRef}>
      <PageGrid pages={pages} showTag guides={guideSet} limit={limit} />
      {pages.length > limit && (
        <p className="mt-6 text-center">
          <button type="button" onClick={() => { setFocusAt(limit); setLimit(limit + PAGE); }} className="rounded-full border border-black/15 px-5 py-2 text-sm font-bold text-ink-2 hover:border-black/40">
            もっと見る（あと{pages.length - limit}件）
          </button>
        </p>
      )}
    </div>
  );
  if (choices.length <= 1) return <>{sorter}{grid(order(tools))}</>;
  const shown = selected === "all" ? tools : choices.find((c) => c.key === selected)?.pages ?? tools;
  return (
    <>
      <div role="group" aria-label="カテゴリで絞り込む" className="mt-4 flex flex-wrap gap-2">
        {[{ key: "all", label: "すべて", count: tools.length }, ...choices.map((c) => ({ key: c.key, label: c.label, count: c.pages.length }))].map((b) => (
          <button
            key={b.key}
            type="button"
            aria-pressed={selected === b.key}
            onClick={() => choose(b.key)}
            className={`rounded-full border px-3 py-1.5 text-sm transition ${selected === b.key ? "border-accent bg-accent text-accent-ink" : "border-black/15 text-ink-2 hover:border-black/40"}`}
          >
            {b.label}<span className="ml-1 tabular-nums opacity-70">{b.count}</span>
          </button>
        ))}
      </div>
      {sorter}
      {grid(order(shown))}
    </>
  );
}
