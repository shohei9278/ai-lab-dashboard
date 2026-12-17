"use client";

import { useEffect } from "react";

// 実機の大きさのプレビューを開いている間は、後ろのダッシュボードを触れないようにする
// - スクロールさせない（ツールを触ったときに、後ろが動かないように）
// - 後ろのメニューなどを inert にして、キーボードで見えない所に移れないようにし、「← 戻る」に移る（PR #470 の ai-review の指摘）
export function LockScroll() {
  useEffect(() => {
    const el = document.documentElement;
    const before = el.style.overflow;
    el.style.overflow = "hidden";
    const layer = document.querySelector<HTMLElement>("[data-full-preview]");
    // 層から body までの、それぞれの親の、層を含まない子を inert にする（層そのものと、層を含む親は触らない）
    const made: HTMLElement[] = [];
    for (let node = layer; node && node !== document.body; node = node.parentElement) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sib of Array.from(parent.children)) {
        if (sib === node || !(sib instanceof HTMLElement) || sib.inert) continue;
        sib.inert = true;
        made.push(sib);
      }
    }
    layer?.querySelector<HTMLElement>("[data-full-back]")?.focus();
    return () => {
      el.style.overflow = before;
      for (const m of made) m.inert = false;
    };
  }, []);
  return null;
}
