"use client";

import { useEffect, useRef, useState } from "react";
import { isExcluded, visitorId } from "./visitor";

// 右下の「ひとこと聞かせてください」。匿名・1タップ（名前やメールは聞かない）
// 開いてから少したってから出す。閉じたり送ったりしたら、そのページでは二度と出さない
// play: 遊びのツール（短いページで出す「広がる」「また来てもらう」の案件）。道具向けの聞き方では面白かったかが分からないので、遊び向けに聞く（12/12 に運営者が決めた）
// 送るときの kind は tool のまま（公開サイトの表の kind は lp・tool だけ。選択肢で見分ける）
const OPTIONS = {
  play: { q: "遊んでみて、どうでした？", items: [["fun", "面白かった"], ["again", "もう1回やりたい"], ["boring", "つまらなかった"], ["confusing", "遊び方が分からなかった"], ["other", "その他"]] },
  tool: { q: "使ってみて、どうでした？", items: [["useful", "役に立った"], ["confusing", "使い方が分からなかった"], ["not_what_i_want", "欲しいものと違った"], ["other", "その他"]] },
  lp: { q: "登録しなかった理由を、よければ教えてください", items: [["not_now", "今はまだ必要ない"], ["unclear", "内容がよく分からない"], ["distrust", "信用できるか不安"], ["other", "その他"]] },
} as const;

// inline: 遊ぶ画面の「メニュー」の欄の中に置く形（右下に浮かせず、待たずに出し、閉じるボタンを出さない。運営者が決めた遊ぶ画面の作り）
export function FeedbackWidget({ slug, version, kind, inline = false }: { slug: string; version: number; kind: "lp" | "tool" | "play"; inline?: boolean }) {
  const key = `lp_feedback_${slug}_${version}`;
  const [show, setShow] = useState(false);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  // メニューの欄の中（inline）で開いたら、選ぶボタン・ひとこと・送るボタンが見える所までスクロールする
  // （欄の最後にあるので、開いても画面の下に隠れたままで、うまくスクロールできなかった。12/14 に運営者が X のアプリの中で見つけた）
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && inline) box.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [open, inline, sent]);

  useEffect(() => {
    try {
      if (localStorage.getItem(key)) return;
    } catch {
      // 保存できないブラウザでも出す
    }
    const t = setTimeout(() => setShow(true), inline ? 0 : kind === "lp" ? 20_000 : 30_000);
    return () => clearTimeout(t);
  }, [key, kind, inline]);

  const done = () => {
    try {
      localStorage.setItem(key, "1");
    } catch {
      // 何もしない
    }
  };
  if (!show) return null;
  const o = OPTIONS[kind];

  if (!open) {
    if (inline) return <button type="button" onClick={() => setOpen(true)} className="rounded-full border border-[color:var(--border)] px-3 py-1.5 text-sm">ひとこと聞かせてください</button>;
    return (
      <div className="fixed bottom-4 right-4 z-50 flex items-center gap-1 rounded-full border border-black/10 bg-white px-3 py-2 text-sm shadow-lg">
        <button type="button" onClick={() => setOpen(true)} className="font-medium text-neutral-800">ひとこと聞かせてください</button>
        <button type="button" aria-label="閉じる" onClick={() => { done(); setShow(false); }} className="px-1 text-neutral-400">×</button>
      </div>
    );
  }
  return (
    <div ref={box} className={inline ? "scroll-mt-3 space-y-3 rounded-2xl border border-black/10 bg-white p-4 text-sm text-neutral-800" : "fixed bottom-4 right-4 z-50 w-[min(92vw,340px)] space-y-3 rounded-2xl border border-black/10 bg-white p-4 text-sm text-neutral-800 shadow-xl"}>
      {sent ? (
        <div className="space-y-2">
          <p className="font-medium">ありがとうございます。いただいた声は、改善に使います。</p>
          <button type="button" onClick={() => setShow(false)} className="text-neutral-500 underline">閉じる</button>
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!choice) return;
            const website = (e.currentTarget.elements.namedItem("website") as HTMLInputElement | null)?.value ?? "";
            await fetch("/api/feedback", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ slug, version, choice, text, website, visitorId: visitorId(), test: isExcluded() }),
              keepalive: true,
            }).catch(() => {});
            done();
            setSent(true);
          }}
        >
          <div className="flex items-start justify-between gap-2">
            <p className="font-medium">{o.q}</p>
            <button type="button" aria-label="閉じる" onClick={() => { done(); setShow(false); }} className="text-neutral-400">×</button>
          </div>
          <div className="flex flex-wrap gap-2">
            {o.items.map(([v, label]) => (
              <button key={v} type="button" onClick={() => setChoice(v)} className={`rounded-full border px-3 py-1 ${choice === v ? "border-neutral-800 bg-neutral-800 text-white" : "border-neutral-300"}`}>
                {label}
              </button>
            ))}
          </div>
          <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={300} rows={2} placeholder="ひとこと（任意）" className="block w-full rounded-lg border border-neutral-300 px-2 py-1" />
          <input name="website" tabIndex={-1} autoComplete="off" className="hidden" aria-hidden />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-neutral-500">匿名です。名前やメールは聞きません</span>
            <button type="submit" disabled={!choice} className="rounded-full bg-neutral-800 px-4 py-1.5 font-medium text-white disabled:opacity-40">送る</button>
          </div>
        </form>
      )}
    </div>
  );
}
