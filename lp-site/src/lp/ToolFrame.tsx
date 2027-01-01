"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { answerStore, localBackend, memoryBackend, storeKey as keyOf, type StoreBackend } from "./toolStore";
import { motionGate } from "./toolMotion";
import { playDepth, type DepthEvent } from "./playDepth";
import { fitScale } from "./inApp";
import type { ToolFiles, ToolImages } from "./content";
import { wrapToolHtml } from "./toolHtml";
import { loadToolLibs, toolLibNames, type ToolLibName } from "./toolLibs";
import { relayToolAiAsk, type ToolAiAnswer } from "./toolAi";
import { relayToolShared, type ToolSharedAnswer, type ToolSharedOp } from "./toolShared";
import { relayToolApi, type ToolApiAnswer, type ToolApiCall } from "./toolApi";
import { relayToolRecord, type ToolRecordAnswer, type ToolRecordOp } from "./toolRecord";

// AIが作ったツールを、隔離された枠（sandbox）の中で動かす（枠の中身の組み立ては toolHtml.ts）
// - allow-same-origin を付けないので、ツールからはこのサイトの Cookie・保存領域・ページに触れない
// - 結果の画像の保存（ダウンロード）とコピーだけは許す。別のページを開く・移動することはできない
// - スマホの動きのセンサー（加速度・ジャイロ）の知らせは、枠の中にも届くようにする（振って遊ぶツールのため。運営者が #72 で見つけた）
//   iPhone は枠の中からの許可の求めを断るので、ツールが window.labMotion で頼んだら、ページの側で許可を求めて動きを渡す（toolMotion.ts）
// - storeKey: 公開サイトのツールの名前（p72 など）。あれば、枠からの記録（window.labStore）をブラウザに残す。なければその場だけ（プレビュー）
// fill: 枠の高さを中身に合わせず、親の高さいっぱいにする（遊びのツールの全画面。中身が長ければ枠の中でスクロールする）
// images: じっくり案件で人が入れた画像（素材）。枠の中で window.labAssets.images として読める
// files: じっくり案件で人が入れた3Dモデル・HDR。枠の中で window.labAssets.file(名前) で中身を読める
// fit: 遊ぶ画面（fill）で、見えている高さが低いときは、ツールを決まった高さ（inApp.ts の PLAY_MIN_HEIGHT）で作らせて枠ごと縮める（運営者が決めた）
// onError: ツールの中でエラーが起きたとき（種類と行の番号）。公開サイトだけ
// askShared: みんなで共有する保存を使えるツール（人が許して承認したもの）で、枠の中の window.labShared を公開サイトのサーバーに中継する。なければ unavailable
// askRecord: URLで呼び出せる記録を使えるツール（人が許したもの）で、枠の中の window.labRecord を公開サイトのサーバーに中継する。なければ unavailable
// askApi: 外部の API を使えるツール（人が承認したもの）で、枠の中の window.labApi を公開サイトのサーバーに中継する。なければ unavailable
// askAi: その場で AI を呼べるツール（人が許して承認したもの）で、枠の中の window.labAi.ask を公開サイトのサーバーに中継する。なければ unavailable を返す（プレビュー・自動テスト）
//   1つの枠から同時に頼めるのは1つまで（答えを待っている間の頼みは failed）
// onDepth: 遊びの深さ（遊んだ時間・結果を出した回数・結果の種類）の区切りを超えたときに呼ぶ（公開サイトだけ。playDepth.ts）
export function ToolFrame({ html, title, onUse, onDepth, onError, data, fonts, illustration, images, files, fill = false, storeKey, fit = false, askAi, askShared, askApi, askRecord, debug = false }: { html: string; title: string; onUse?: () => void; onDepth?: (e: DepthEvent) => void; onError?: (e: { name: string; line: number }) => void; data?: unknown[]; fonts?: boolean; illustration?: string; images?: ToolImages; files?: ToolFiles; fill?: boolean; storeKey?: string; fit?: boolean; askAi?: (input: string) => Promise<ToolAiAnswer>; askShared?: (op: ToolSharedOp) => Promise<ToolSharedAnswer>; askApi?: (call: ToolApiCall) => Promise<ToolApiAnswer>; askRecord?: (op: ToolRecordOp) => Promise<ToolRecordAnswer>; debug?: boolean }) {
  // その場で AI の頼みを待っている枠（枠の window ごと）
  const aiBusy = useRef(new WeakSet<object>());
  const sharedBusy = useRef(new WeakSet<object>());
  const apiBusy = useRef(new WeakSet<object>());
  const recordBusy = useRef(new WeakSet<object>());
  const ref = useRef<HTMLIFrameElement>(null);
  // シェアの文とリンク（ページが組み立てたもの）。枠を作り直したときに渡し直すため、最後のものを覚えておく
  const shareInfo = useRef<{ text: string; url: string; n: number } | null>(null);
  const [height, setHeight] = useState(480);
  // 縮めて収めるときの、枠（外の箱）の大きさ。測るまでは縮めない
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    if (!fit || !fill || !box.current || typeof ResizeObserver === "undefined") return;
    const el = box.current;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit, fill]);
  const scaled = fit && fill && size ? fitScale(size.w, size.h) : null;
  const used = useRef(false);
  const store = useRef<StoreBackend | null>(null);
  // 動きのセンサーの窓口（許可・最初の知らせの確かめ・枠への中継は toolMotion.ts の motionGate）。ask: ボタンを出しているか
  const [ask, setAsk] = useState(false);
  // ツールが lab-libs で書いたライブラリ（toolLibs.ts）。名前ごとに分けて読み込み、そろうまでは枠を作らない（ライブラリより先にツールが動かないように）
  // 読み込めなかったときも枠を作らず、読み込めなかったことと、ページを読み込み直すボタンを出す（ライブラリなしで動かすと、遊ぶ途中で止まるため。PR #276 の ai-review の指摘）
  // 同じページのまま読み込み直すと、失敗した読み込みを覚えていて、また失敗することがあるので、ページごと読み込み直す
  const libKey = toolLibNames(html).names.join(",");
  const [libs, setLibs] = useState<{ key: string; src: Partial<Record<ToolLibName, string>> } | { key: string; failed: true } | null>(null);
  useEffect(() => {
    if (!libKey) return;
    let live = true;
    loadToolLibs(libKey.split(",") as ToolLibName[]).then(
      (src) => { if (live) setLibs({ key: libKey, src }); },
      () => { if (live) setLibs({ key: libKey, failed: true }); },
    );
    return () => { live = false; };
  }, [libKey]);
  const libsFailed = !!libKey && libs?.key === libKey && "failed" in libs;
  const libsReady = !libKey || (libs?.key === libKey && "src" in libs);
  // 枠の中身（srcDoc）ごとに作り直す。中身が入れ替わったら、前のツールの許可・受け取り・待っている頼みを片付ける
  const doc = libsReady ? wrapToolHtml(html, { data, fonts, illustration, images, files, fill, debug, libs: libs && "src" in libs ? libs.src : undefined }) : "";
  // 枠を作り直したら、前のツールの結果の文と画像を、ページのシェアのボタンでも捨てる（新しい枠は結果の番号を0から振り直す。PR #434 の ai-review の指摘）
  useEffect(() => {
    shareInfo.current = null;
    window.dispatchEvent(new Event("lab-share-reset"));
  }, [doc]);
  const gate = useRef<ReturnType<typeof motionGate> | null>(null);
  // 遊びの深さ（公開サイトで onDepth があるときだけ）。中身が入れ替わったら、測り直す
  const depthCb = useRef(onDepth);
  useEffect(() => { depthCb.current = onDepth; }, [onDepth]);
  const depth = useRef<ReturnType<typeof playDepth> | null>(null);
  // 知らせたエラー（種類と行）。中身が入れ替わったら忘れる
  // 新しい中身のスクリプトが動く前に忘れるよう、画面に入れ替えを書き込んだすぐあと（useLayoutEffect）に忘れる
  // （useEffect だと、新しい中身が前と同じエラーを先に送って、捨てられることがあった。PR #125 の ai-review の指摘）
  // 受け取る側は入れ替えのあとも付けたままなので、聞き直し（ping）は要らない
  const errSeen = useRef(new Set<string>());
  useLayoutEffect(() => { errSeen.current = new Set(); }, [doc]);
  // 中身が入れ替わったら、枠そのものを作り直す（同じ枠の srcdoc を替えるだけだと、前の中身が送った頼みと新しい中身の頼みを見分けられない。
  // 作り直せば、前の中身からの知らせは送り元が違うので受け取らず、前の中身への答えも新しい中身には届かない。PR #242 の ai-review の指摘）
  // key は中身そのもの（短い印だと、違う中身が同じ印になって作り直さないことがある）
  const tracking = !!onDepth;
  useEffect(() => {
    if (!tracking) return;
    const d = playDepth((e) => depthCb.current?.(e));
    depth.current = d;
    // 作った時刻を測り始めにする（最初の1秒ごとの合図までに遊んだ分を数え落とさない。PR #123 の ai-review の指摘）
    d.tick(Date.now(), document.visibilityState === "visible");
    const t = setInterval(() => d.tick(Date.now(), document.visibilityState === "visible"), 1000);
    // 画面に出る・隠れるが変わったら、それまでの間を区切る（隠れる直前までは出ていた。出る直前までは隠れていた）
    const onVis = () => d.tick(Date.now(), document.visibilityState !== "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVis); if (depth.current === d) depth.current = null; };
  }, [doc, tracking]);
  useEffect(() => {
    const g = motionGate({
      api: () => window.DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> } | undefined,
      listen: (on) => {
        const h = (e: DeviceMotionEvent) => on(e.accelerationIncludingGravity);
        window.addEventListener("devicemotion", h);
        return () => window.removeEventListener("devicemotion", h);
      },
      send: (m) => {
        depth.current?.motion(Date.now(), m.x, m.y, m.z);
        ref.current?.contentWindow?.postMessage(m, "*");
      },
      reply: (id, state) => ref.current?.contentWindow?.postMessage({ __lab: "motion-state", id, state }, "*"),
      showButton: setAsk,
    });
    gate.current = g;
    return () => { g.dispose(); if (gate.current === g) gate.current = null; setAsk(false); };
  }, [doc]);

  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.source !== ref.current?.contentWindow || typeof e.data !== "object" || !e.data) return;
      store.current ??= storeKey ? localBackend() : memoryBackend();
      const ans = answerStore(e.data, storeKey ? keyOf(storeKey) : "preview", store.current);
      if (ans) { ref.current?.contentWindow?.postMessage(ans, "*"); return; }
      // ツールが動きのセンサーを頼んだら、ページの側で許可を求める（許可が要らない端末はそのまま。求めて断られたら、ボタンでのタップを待つ）
      if (e.data.__lab === "motion-request" && typeof e.data.id === "number") {
        gate.current?.request(e.data.id);
        return;
      }
      // その場で AI の頼みは、専用の通り道で中継する（toolAi.ts の relayToolAiAsk）
      if (relayToolAiAsk(e, askAi, aiBusy.current)) return;
      // みんなで共有する保存の頼みも、同じ形で中継する（toolShared.ts の relayToolShared）
      if (relayToolShared(e, askShared, sharedBusy.current)) return;
      // 外部の API の頼みも、同じ形で中継する（toolApi.ts の relayToolApi）
      if (relayToolApi(e, askApi, apiBusy.current)) return;
      // URLで呼び出せる記録の頼みも、同じ形で中継する（toolRecord.ts の relayToolRecord）
      if (relayToolRecord(e, askRecord, recordBusy.current)) return;
      // 枠が、ページの準備ができるまで窓口の頼みを預かっているときの問い合わせ。ping を返すと、預かった頼みを送ってくる（toolHtml.ts）
      if (e.data.__lab === "ready-ask") { ref.current?.contentWindow?.postMessage({ __lab: "ping" }, "*"); return; }
      if (e.data.__lab === "active") { depth.current?.active(Date.now()); return; }
      if (e.data.__lab === "error" && typeof e.data.name === "string") {
        // 枠は、ページの準備ができる前に起きたエラーを ping でもう一度送るので、同じもの（種類と行）は1回だけ知らせる
        const k = `${e.data.name}|${Number(e.data.line) || 0}`;
        if (!errSeen.current.has(k)) { errSeen.current.add(k); onError?.({ name: e.data.name, line: Number(e.data.line) || 0 }); }
        return;
      }
      if (e.data.__lab === "height" && typeof e.data.h === "number") setHeight(Math.max(240, Math.min(4000, e.data.h)));
      // ツールが知らせた結果の一文を、ページのシェアのボタンに渡す
      // 結果が出たことは、結果のあとの欄（ResultSheet）にも lab-result-shown で知らせる。quiet（遊びが続くツールの途中の結果）のときは知らせない
      // 中身を確かめた知らせのときだけ知らせる（本文のない・番号の形が違う知らせでは、欄を開かない。PR #113 の ai-review の指摘）
      const shown = () => { if (!e.data.quiet) window.dispatchEvent(new Event("lab-result-shown")); };
      if (e.data.__lab === "share-text" && typeof e.data.text === "string" && e.data.text.trim()) {
        // n: 枠が振った結果の番号（toolHtml.ts の labShare）。画像と文が、どの結果のものかを見分ける
        window.dispatchEvent(new CustomEvent("lab-share-text", { detail: { text: e.data.text.slice(0, 200), n: Number.isInteger(e.data.n) ? e.data.n : 0 } }));
        depth.current?.result(Date.now(), "share");
        shown();
      }
      // ツールが知らせた結果の番号を、ページのシェアのボタンに渡す（結果ごとのシェア画像のリンクにする）
      if (e.data.__lab === "result" && Number.isInteger(e.data.i) && e.data.i >= 0 && e.data.i < 100) {
        window.dispatchEvent(new CustomEvent("lab-share-result", { detail: e.data.i }));
        depth.current?.result(Date.now(), "result", e.data.i);
        shown();
      }
      // シェア（toolHtml.ts の labShareImage・labShareTo）。動きはシェアのボタン（ShareButtons）がする
      if (e.data.__lab === "share-image" && e.data.image instanceof Blob && /^image\/(png|jpeg)$/.test(e.data.image.type) && e.data.image.size < 8e6) {
        window.dispatchEvent(new CustomEvent("lab-share-image", { detail: { image: e.data.image, n: Number.isInteger(e.data.n) ? e.data.n : 0 } }));
        return;
      }
      if (e.data.__lab === "share-to" && (e.data.kind === "x" || e.data.kind === "share")) {
        window.dispatchEvent(new CustomEvent("lab-share-to", { detail: e.data.kind }));
        return;
      }
      if (e.data.__lab === "shared") {
        window.dispatchEvent(new CustomEvent("lab-shared", { detail: { image: e.data.image === true } }));
        return;
      }
      if (e.data.__lab === "use" && !used.current) {
        used.current = true;
        onUse?.();
      }
    }
    window.addEventListener("message", onMessage);
    // シェアの文とリンク（ShareButtons が組み立てる）を、枠の中の labShareTo に渡す。枠を作り直したときは、読み込みのときに渡し直す（iframe の onLoad）
    const onInfo = (ev: Event) => {
      shareInfo.current = (ev as CustomEvent<{ text: string; url: string; n: number }>).detail;
      ref.current?.contentWindow?.postMessage({ __lab: "share-info", ...shareInfo.current }, "*");
    };
    window.addEventListener("lab-share-info", onInfo);
    // 受け取れるようになる前に枠が読み込まれていると、最初の高さの知らせを取りこぼすので、今の高さを聞き直す
    ref.current?.contentWindow?.postMessage({ __lab: "ping" }, "*");
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("lab-share-info", onInfo);
    };
  }, [onUse, onError, storeKey, askAi, askShared, askApi, askRecord]);

  return (
    <div ref={box} style={{ position: "relative", height: fill ? "100%" : undefined, overflow: scaled ? "hidden" : undefined }}>
    {libsFailed ? (
      <div role="alert" style={{ width: "100%", height: fill ? "100%" : height, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontSize: 13, textAlign: "center", padding: 16 }}>
        <p style={{ margin: 0 }}>遊ぶのに要る部品を読み込めませんでした。通信のよい所で、もう一度お試しください。</p>
        <button type="button" data-demo-ok onClick={() => window.location.reload()} style={{ minHeight: 40, padding: "0 18px", borderRadius: 999, border: "1px solid currentColor", background: "transparent", color: "inherit", fontSize: 13, fontWeight: 700 }}>
          読み込み直す
        </button>
      </div>
    ) : !libsReady ? (
      <div style={{ width: "100%", height: fill ? "100%" : height, display: "grid", placeItems: "center", fontSize: 13, opacity: 0.6 }}>読み込んでいます…</div>
    ) : (
    <iframe
      key={doc}
      ref={ref}
      title={title}
      sandbox="allow-scripts allow-downloads"
      // web-share: ツールの「共有」ボタンから、枠の中で OS の共有の画面を開く（toolHtml.ts の labShareTo）
      allow="clipboard-write; accelerometer; gyroscope; web-share"
      srcDoc={doc}
      onLoad={() => { if (shareInfo.current) ref.current?.contentWindow?.postMessage({ __lab: "share-info", ...shareInfo.current }, "*"); }}
      style={
        scaled && scaled.scale < 1
          ? { width: scaled.width, height: scaled.height, border: 0, display: "block", transform: `scale(${scaled.scale})`, transformOrigin: "0 0" }
          : { width: "100%", height: fill ? "100%" : height, border: 0, display: "block" }
      }
    />
    )}
    {ask && (
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, padding: 16, background: "rgba(6,10,26,.62)", color: "#fff", textAlign: "center" }}>
        <button type="button" onClick={() => gate.current?.tap()} style={{ minHeight: 48, padding: "0 22px", borderRadius: 999, border: 0, background: "#fff", color: "#141a2a", fontSize: 15, fontWeight: 700 }}>
          センサーを使う
        </button>
        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.6 }}>スマホを振ったり傾けたりして遊ぶために、動きのセンサーを使います。<br />この端末では、ここで一度許可が要ります。</p>
        <button type="button" onClick={() => gate.current?.decline()} style={{ minHeight: 36, padding: "0 16px", borderRadius: 999, border: "1px solid rgba(255,255,255,.5)", background: "transparent", color: "#fff", fontSize: 12, fontWeight: 700 }}>
          使わない
        </button>
      </div>
    )}
    </div>
  );
}
