"use client";

import { useState } from "react";
import type { ListingItem } from "@/lib/listingKit";

// ゲーム紹介・投稿サイトへの掲載の申込みに貼る一式（運営者だけ。提案箱 #222）。項目ごとにコピーする。申込みは人が行う
export function ListingKitCard({ items }: { items: ListingItem[] }) {
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <section className="card space-y-3 p-4">
      <div>
        <h2 className="font-bold">掲載に出す一式</h2>
        <p className="text-xs text-ink-2">ゲーム紹介・投稿サイトへの掲載の申込みに貼る文と素材です。公開中の版の紹介文から切り出しています（AIは呼んでいません）。申込みは手で行ってください。</p>
      </div>
      <dl className="space-y-3">
        {items.map((it) => (
          <div key={it.key} className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <dt className="text-xs font-medium text-ink-2">{it.label}<span className="num ml-1 font-normal text-muted">{it.text.length}字</span></dt>
              <button
                type="button"
                data-demo-ok
                onClick={() => navigator.clipboard.writeText(it.text).then(() => setCopied(it.key)).catch(() => {})}
                className="rounded-lg border border-line px-2.5 py-1 text-xs"
              >
                {copied === it.key ? "コピーしました" : "コピー"}
              </button>
            </div>
            <dd className="whitespace-pre-wrap break-all rounded-lg bg-surface-2 px-3 py-2 text-sm">
              {it.key === "video" || it.key === "image" ? <a href={it.text} target="_blank" rel="noreferrer" className="text-accent underline">{it.text}</a> : it.text}
            </dd>
            {it.note && <p className="text-xs text-muted">{it.note}</p>}
          </div>
        ))}
      </dl>
    </section>
  );
}
