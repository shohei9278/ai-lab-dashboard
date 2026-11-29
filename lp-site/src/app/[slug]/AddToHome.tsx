"use client";

import { useEffect, useState } from "react";

// ホーム画面に追加する案内（toolApp.ts。ツールごとにアプリにする）
// - Android などで、ブラウザが追加できると知らせたら（beforeinstallprompt）、ボタン1つで追加できるようにする
// - iPhone・iPad の Safari では、共有メニューからの手順を出す（ボタンでは追加できないため）
// - すでにホームから開いている（standalone）・SNS のアプリの中のブラウザ（追加できない）・どちらでもない（追加できない端末）ときは何も出さない
// - Service Worker（/sw.js）を、ここで登録する（ボタンでの追加の案内が出る条件の1つ）
type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };

const isStandalone = () => window.matchMedia?.("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
const isIosSafari = () => {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return ios && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
};

export function AddToHome({ title }: { title: string }) {
  const [mode, setMode] = useState<"none" | "button" | "ios">("none");
  const [event, setEvent] = useState<InstallEvent | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (isStandalone() || document.documentElement.hasAttribute("data-inapp")) return;
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    const onPrompt = (e: Event) => { e.preventDefault(); setEvent(e as InstallEvent); setMode("button"); };
    const onInstalled = () => { setDone(true); setMode("none"); };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    // iPhone の Safari は知らせが来ないので、手順を出す（描いたあとに決める。サーバーの描画と食い違わないように）
    const t = window.setTimeout(() => { if (isIosSafari()) setMode((m) => (m === "none" ? "ios" : m)); }, 0);
    return () => { window.clearTimeout(t); window.removeEventListener("beforeinstallprompt", onPrompt); window.removeEventListener("appinstalled", onInstalled); };
  }, []);

  if (done) return <p className="text-sm text-[color:var(--lp-muted,#666)]">ホーム画面に追加しました</p>;
  if (mode === "button" && event) {
    return (
      <button
        type="button"
        className="rounded-full border px-4 py-2 text-sm font-bold"
        onClick={async () => {
          await event.prompt().catch(() => {});
          const choice = await event.userChoice.catch(() => null);
          if (choice?.outcome === "accepted") setDone(true);
          setEvent(null);
          setMode("none");
        }}
      >
        「{title}」をホーム画面に追加
      </button>
    );
  }
  if (mode === "ios") {
    return (
      <p className="text-xs leading-relaxed text-[color:var(--lp-muted,#666)]">
        ホーム画面に置くと、アプリのようにすぐ遊べます（画面下の共有ボタン → 「ホーム画面に追加」）
      </p>
    );
  }
  return null;
}
