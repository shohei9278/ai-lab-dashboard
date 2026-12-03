"use client";

import { useEffect } from "react";
import { gaEvent } from "@/lib/ga";
import { trackTiming } from "@/lp/botUa";
import { inAppOf, rememberedInApp } from "@/lp/inApp";
import { isExcluded, visitorId } from "./visitor";

// 開いたことを1回だけ記録する。あわせて、どの部分まで読まれたかをGAに送る
// SNS のアプリの中のブラウザか（InAppMark と同じ見分け方。同じタブで前に見分けた値を先に使う）。アプリの外なら ""
function inAppNow(): string {
  let kind = null as ReturnType<typeof inAppOf>;
  try {
    kind = rememberedInApp(sessionStorage.getItem("lab-inapp"));
  } catch {
    // 保存領域が使えないブラウザ
  }
  return kind ?? inAppOf(navigator.userAgent, document.referrer, !!window.matchMedia?.("(pointer:coarse)").matches) ?? "";
}

export function Tracker({ slug, version, scroll = true }: { slug: string; version: number; scroll?: boolean }) {
  useEffect(() => {
    // 自動で動かすブラウザ（navigator.webdriver）は、運営者のブラウザと同じく何も数えない（提案箱 #154）
    const timing = trackTiming(!!navigator.webdriver, document.visibilityState);
    if (isExcluded() || timing === "skip") return;
    const track = () => fetch("/api/track", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // ?s=… は、SNSの投稿ごとに付けた専用リンクの目印（どの投稿から来たかを数えるため）
      // inapp は、SNS のアプリの中のブラウザで開いたか（アプリの中でツールが動いていないのかを見分けるため。提案箱 #108）
      body: JSON.stringify({ slug, version, visitorId: visitorId(), referrer: document.referrer.slice(0, 300), source: new URLSearchParams(location.search).get("s"), inapp: inAppNow() }),
      keepalive: true,
    }).catch(() => {});
    // 画面に出ていない読み込み（裏で開いた・先読み・プレビューを作るための描画）は、画面に出るまで訪問を送らない（提案箱 #154）
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onVisible);
      track();
    };
    if (timing === "now") track();
    else document.addEventListener("visibilitychange", onVisible);

    // 各部分（悩み・特徴・よくある質問・登録フォーム）が半分見えたら、1回だけ送る
    const seen = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const section = (e.target as HTMLElement).dataset.section;
          // 縦に長い部分（スマホのツールなど）は、半分が同時に画面に入らないので、画面の半分以上を占めたら見えたことにする
          const visible = e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= innerHeight * 0.5);
          if (!visible || !section || seen.has(section)) continue;
          seen.add(section);
          gaEvent("section_view", { lp_slug: slug, lp_version: version, section });
        }
      },
      { threshold: [0, 0.1, 0.25, 0.5] },
    );
    document.querySelectorAll("[data-section]").forEach((el) => observer.observe(el));

    // どこまで読んだか（25%ごと。自由にデザインしたページは、枠の中から同じものが届くので、ここでは数えない）
    // 一気に下まで動いたときも、途中の段（75%など）を飛ばさずに送る
    let depth = 0;
    const onScroll = () => {
      const h = document.documentElement;
      const p = Math.floor(((h.scrollTop + innerHeight) / h.scrollHeight) * 4) * 25;
      while (depth < p) {
        depth += 25;
        if (depth >= 50) gaEvent("scroll_depth", { lp_slug: slug, lp_version: version, percent: depth });
      }
    };
    if (scroll) addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [slug, version, scroll]);
  return null;
}
