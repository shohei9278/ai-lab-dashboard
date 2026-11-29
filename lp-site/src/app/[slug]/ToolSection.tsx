"use client";

import { useCallback, useEffect, useState } from "react";
import { gaEvent } from "@/lib/ga";
import { ToolFrame } from "@/lp/ToolFrame";
import type { DepthEvent } from "@/lp/playDepth";
import { toolErrorDetail } from "@/lp/toolErrors";
import type { ToolImages } from "@/lp/content";
import { lpButtonClass, lpButtonStyle } from "@/lp/LpView";
import { isExcluded, visitorId } from "./visitor";
import { TOOL_AI_WAIT_MS, toolAiAnswerOf, type ToolAiAnswer } from "@/lp/toolAi";
import { TOOL_SHARED_WAIT_MS, toolSharedAnswerOf, type ToolSharedAnswer, type ToolSharedOp } from "@/lp/toolShared";

// ブラウザの番号の Cookie を、頼む前に1回だけ受け取る（サーバーは、すでに持っている Cookie があるときだけ書き込みを受け付ける。visitorCookie.ts）
// 同じページの中の頼みは、この1回を待ってから送る（Cookie のない頼みが同時に出て、別々の番号にならないように。PR #245 の ai-review の指摘）
let visitorReady: Promise<void> | null = null;
function ensureVisitor(): Promise<void> {
  visitorReady ??= fetch("/api/tool-visitor", { method: "POST", signal: AbortSignal.timeout(5_000) }).then(() => undefined, () => { visitorReady = null; });
  return visitorReady;
}

// その場で AI を呼べるツール（人が許して承認したもの）の頼みを、公開サイトのサーバーに中継する（/api/tool-ai）
// 答えの形が違えば failed にする（サーバーの答えをそのまま枠に渡さない）
// 通信には、枠の中の待ち時間より短い期限を付ける（答えが返らないまま、その枠の「頼み中」が外れなくならないように。PR #244 の ai-review の指摘）
// 本文の visitorId は今は使わない（サーバーが Cookie で番号を発行する。visitorCookie.ts）。前の版のサーバーとの互換のため送っている
async function askToolAi(slug: string, version: number, input: string): Promise<ToolAiAnswer> {
  await ensureVisitor();
  const res = await fetch("/api/tool-ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, version, visitorId: visitorId(), input }), signal: AbortSignal.timeout(TOOL_AI_WAIT_MS - 5_000) }).catch(() => null);
  return toolAiAnswerOf(await res?.json().catch(() => null));
}

function record(slug: string, version: number, kind: "use" | "share") {
  if (isExcluded()) return;
  fetch("/api/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug, version, kind, visitorId: visitorId() }),
    keepalive: true,
  }).catch(() => {});
}

// ツール本体。最初に操作されたときに「使った」と記録する
// みんなで共有する保存を使えるツール（人が許して承認したもの）の頼みを、公開サイトのサーバーに中継する（/api/tool-shared）
async function askToolShared(slug: string, version: number, op: ToolSharedOp): Promise<ToolSharedAnswer> {
  await ensureVisitor();
  const res = await fetch("/api/tool-shared", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ slug, version, visitorId: visitorId(), op }), signal: AbortSignal.timeout(TOOL_SHARED_WAIT_MS - 3_000) }).catch(() => null);
  return toolSharedAnswerOf(await res?.json().catch(() => null), op.op);
}

// shared: みんなで共有する保存を使えるツールか（公開の中身に、人が承認した共有の保存の決まりがあるとき）
// ai: その場で AI を呼べるツールか（公開の中身に、人が承認した AI の長さの上限があるとき）
export function ToolSection({ slug, version, html, title, data, fonts, illustration, images, fill, fit, ai = false, shared = false }: { slug: string; version: number; html: string; title: string; data?: unknown[]; fonts?: boolean; illustration?: string; images?: ToolImages; fill?: boolean; fit?: boolean; ai?: boolean; shared?: boolean }) {
  const askAi = useCallback((input: string) => askToolAi(slug, version, input), [slug, version]);
  const askShared = useCallback((op: ToolSharedOp) => askToolShared(slug, version, op), [slug, version]);
  // その場で AI・共有の保存を使うツールは、開いたときに Cookie を先に受け取っておく
  useEffect(() => { if (ai || shared) void ensureVisitor(); }, [ai, shared]);
  const onUse = useCallback(() => {
    record(slug, version, "use");
    gaEvent("tool_use", { lp_slug: slug, lp_version: version });
  }, [slug, version]);
  // 遊びの深さ（遊んだ時間・結果を出した回数・結果の種類）の区切りを超えたら記録する（ダッシュボードの「遊びの深さ」）
  // 運営者のブラウザ（?me=1）は、「操作した」と同じく記録しない（gaEvent も止めるが、ここでもそろえる。PR #123 の ai-review の指摘）
  const onDepth = useCallback((e: DepthEvent) => {
    if (isExcluded()) return;
    gaEvent(e.name, { lp_slug: slug, lp_version: version, value: e.value });
  }, [slug, version]);
  // ツールの中でエラーが起きたら、種類と行の番号を記録する（ダッシュボードの案件の画面と通知に出す）
  const onError = useCallback((e: { name: string; line: number }) => {
    const value = toolErrorDetail(e.name, e.line);
    if (!value || isExcluded()) return;
    gaEvent("tool_error", { lp_slug: slug, lp_version: version, value });
  }, [slug, version]);
  return <ToolFrame html={html} title={title} onUse={onUse} onDepth={onDepth} onError={onError} data={data} fonts={fonts} illustration={illustration} images={images} fill={fill} storeKey={slug} fit={fit} askAi={ai ? askAi : undefined} askShared={shared ? askShared : undefined} />;
}

// シェアのボタン（X とリンクのコピー）
// results: 結果の種類が決まっているツールの結果の名前。ツールが結果の番号を知らせたら、シェアのリンクに ?r=番号 を付ける（その結果のシェア画像になる）
export function ShareButtons({ slug, version, text, results }: { slug: string; version: number; text: string; results?: string[] }) {
  const [copied, setCopied] = useState(false);
  const shared = (method: string) => {
    record(slug, version, "share");
    gaEvent("share", { lp_slug: slug, lp_version: version, method });
  };
  const [url, setUrl] = useState("");
  // ツールで結果が出たら、その結果の一文をシェアの文の頭に付ける（出ていなければ決まった文のまま）
  const [result, setResult] = useState("");
  useEffect(() => {
    const on = (e: Event) => setResult(String((e as CustomEvent).detail ?? "").slice(0, 200));
    window.addEventListener("lab-share-text", on);
    return () => window.removeEventListener("lab-share-text", on);
  }, []);
  const [resultNo, setResultNo] = useState<number | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      const i = Number((e as CustomEvent).detail);
      setResultNo(Number.isInteger(i) && i >= 0 && i < (results?.length ?? 0) ? i : null);
    };
    window.addEventListener("lab-share-result", on);
    return () => window.removeEventListener("lab-share-result", on);
  }, [results]);
  const shareText = result ? `${result}\n${text}` : text;
  // シェアするリンクには、どこから来たかの目印（?s=…）を引き継がない
  useEffect(() => setUrl(window.location.origin + window.location.pathname), []);
  // 結果の番号が分かっていれば、その結果のシェア画像が出るリンクにする
  const shareUrl = url && resultNo !== null ? `${url}?r=${resultNo}` : url;
  return (
    <div className="flex flex-wrap justify-center gap-3">
      <a
        href={`https://x.com/intent/post?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(shareUrl)}`}
        target="_blank"
        rel="noreferrer"
        onClick={() => shared("x")}
        className={lpButtonClass}
        style={lpButtonStyle}
      >
        X でシェア
      </a>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(shareUrl);
            setCopied(true);
            shared("copy");
          } catch {}
        }}
        className="rounded-full border border-[color:var(--border)] px-6 py-3 font-bold"
      >
        {copied ? "コピーしました" : "リンクをコピー"}
      </button>
    </div>
  );
}
