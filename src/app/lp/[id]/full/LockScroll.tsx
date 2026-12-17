"use client";

import { useEffect } from "react";

// 実機の大きさのプレビューを開いている間は、後ろのダッシュボードの画面をスクロールさせない（ツールを触ったときに、後ろが動かないように）
export function LockScroll() {
  useEffect(() => {
    const el = document.documentElement;
    const before = el.style.overflow;
    el.style.overflow = "hidden";
    return () => { el.style.overflow = before; };
  }, []);
  return null;
}
