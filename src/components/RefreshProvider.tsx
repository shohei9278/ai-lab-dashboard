"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useId, useState, useTransition } from "react";

// ボタンを押したあとの画面の読み直し（12/6 に運営者が決めた。ボタンの反応が悪いときがあったため）
// - 前は、処理が終わった時点で待ち表示を消し、読み直し（router.refresh）の終わりを待っていなかった。本番では読み直しに 0.3〜1秒ほどかかり、
//   その間は押す前の画面のままボタンも押せるので、「押したのに何も起きない」と感じて押し直すことがあった
// - 読み直しを transition の中で行い、終わるまで画面の上に「更新中」を出し、ボタンを押せなくする
// - 定期の読み直し（AutoRefresh・ActivityBadge）は、裏の更新なので、ここを通さない
// - 「更新中」の表示とボタンを押せなくするのは画面全体。押したボタンの横の待ち表示は、押した所だけに出す（by で、誰が読み直しを始めたかを持つ）
type Refresh = { refresh: () => void; refreshing: boolean };
type Shared = { refresh: (by: string) => void; refreshing: boolean; by: string | null };
const RefreshContext = createContext<Shared | null>(null);

export function RefreshProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const [by, setBy] = useState<string | null>(null);
  const refresh = (who: string) => {
    setBy(who);
    startTransition(() => router.refresh());
  };
  // 更新中は、画面の中のクリック・ボタンなどを押すキー操作・送信をまとめて止める（押し直しを防ぐ。タップだけでなく、キーボードやチェックボックスも。PR #328 の ai-review の指摘）
  // キーを止めるのは、ボタン・チェックボックス・ラジオボタン（Enter・Space）と選ぶ欄（全部のキー）だけ。文字の入力欄では止めない（空白や改行が打てなくならないように。送信は submit で止める）
  useEffect(() => {
    if (!refreshing) return;
    // クリックを止めるのも、ボタン・チェックボックス・選ぶ欄と、それを押すラベルだけ（リンクや開閉の欄は止めない。PR #328 の ai-review の指摘）
    // ラベルは、指している先がボタン・チェックボックスなどのときだけ止める（ラベルの中の文字の入力欄は、今までどおり打てるように）
    // 選ぶ欄でも Tab・Shift+Tab は止めない（キーボードで次の所へ移れるように）
    const PRESSABLE = "button, [role=button], input[type=checkbox], input[type=radio], input[type=submit], select";
    const pressable = (t: Element) => {
      if (t.closest("input:not([type=checkbox]):not([type=radio]):not([type=submit]), textarea")) return false;
      if (t.closest(PRESSABLE)) return true;
      const control = (t.closest("label") as HTMLLabelElement | null)?.control;
      return !!control?.matches(PRESSABLE);
    };
    const stop = (e: Event) => {
      const t = e.target as Element | null;
      if (!t?.closest?.("main")) return;
      if (e instanceof KeyboardEvent) {
        if (e.key === "Tab") return;
        const onSelect = !!t.closest("select");
        const onPressable = pressable(t) && (e.key === "Enter" || e.key === " ");
        if (!onSelect && !onPressable) return;
      } else if (e.type === "click" && !pressable(t)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("click", stop, true);
    document.addEventListener("keydown", stop, true);
    document.addEventListener("submit", stop, true);
    return () => {
      document.removeEventListener("click", stop, true);
      document.removeEventListener("keydown", stop, true);
      document.removeEventListener("submit", stop, true);
    };
  }, [refreshing]);
  return (
    <RefreshContext.Provider value={{ refresh, refreshing, by }}>
      {children}
      {refreshing && (
        <>
          <style>{`main button, main select, main input[type=submit], main input[type=checkbox], main input[type=radio] { pointer-events: none }`}</style>
          <div role="status" aria-live="polite" className="pointer-events-none">
            <div className="fixed inset-x-0 top-0 z-50 h-0.5 animate-pulse bg-accent" />
            {/* 右上はスマホの「メニュー」に重なるので、下の真ん中に出す */}
            <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 whitespace-nowrap rounded-full border border-line bg-surface px-3 py-1 text-xs text-ink-2 shadow">
              <span aria-hidden className="mr-1 inline-block animate-spin">◐</span>画面を更新しています
            </div>
          </div>
        </>
      )}
    </RefreshContext.Provider>
  );
}

// 押したボタンのあとで画面を読み直す。refreshing は、この呼び出し元が始めた読み直しの間だけ true
export function useRouterRefresh(): Refresh {
  const ctx = useContext(RefreshContext);
  const id = useId();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  if (!ctx) return { refresh: () => startTransition(() => router.refresh()), refreshing: pending };
  return { refresh: () => ctx.refresh(id), refreshing: ctx.refreshing && ctx.by === id };
}
