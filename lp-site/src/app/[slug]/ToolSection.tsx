"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { gaEvent } from "@/lib/ga";
import { ToolFrame } from "@/lp/ToolFrame";
import type { DepthEvent } from "@/lp/playDepth";
import { toolErrorDetail } from "@/lp/toolErrors";
import type { ToolFiles, ToolImages } from "@/lp/content";
import { lpButtonClass, lpButtonStyle } from "@/lp/LpView";
import { composeShare, xIntentUrl } from "@/lp/shareCompose";
import { isExcluded, visitorId } from "./visitor";
import { TOOL_AI_WAIT_MS, toolAiAnswerOf, type ToolAiAnswer } from "@/lp/toolAi";
import { TOOL_SHARED_WAIT_MS, sharedOpWrites, toolSharedAnswerOf, type ToolSharedAnswer, type ToolSharedOp } from "@/lp/toolShared";
import { TOOL_API_WAIT_MS, toolApiAnswerOf, type ToolApiAnswer, type ToolApiCall } from "@/lp/toolApi";
import { TOOL_RECORD_WAIT_MS, recordIdFromHash, recordSaveUrl, toolRecordServerAnswerOf, type ToolRecordAnswer, type ToolRecordOp } from "@/lp/toolRecord";

// ブラウザの番号の Cookie を、頼む前に受け取る（サーバーは、すでに持っている Cookie があるときだけ書き込みを受け付け、
// Cookie を発行するのは /api/tool-visitor だけ。visitorCookie.ts）
// - 受け取るのは、タブをまたいで1つずつ（Web Locks）。先のタブが受け取った Cookie を、次のタブは送るので、別の番号を発行されない
//   （Cookie のない2つのタブが同時に受け取って、別々の番号で2票にならないように。PR #245 の ai-review の指摘）
// - 受け取る通信・答えの読み取り・鍵（Lock）を待つ時間には期限を付ける。期限切れ・失敗のときは覚えずに、次の頼みでやり直す（Lock も放す）
// - 受け取ったあとでも、サーバーが「Cookie がない・合わない」と断ったら（401・visitor: missing）、覚えていたものを捨てて受け取り直す
const VISITOR_INIT_MS = 5_000;
const VISITOR_LOCK_MS = 8_000;
// Web Locks が使えるか（使えないブラウザでは、タブをまたいだ順番を守れないので、番号に頼る書き込み（投票・スコア）は使えないことにする。PR #245 の ai-review の指摘）
const hasLocks = () => typeof navigator !== "undefined" && !!navigator.locks;
let visitorReady: Promise<boolean> | null = null;
async function initVisitor(): Promise<boolean> {
  const go = async () => {
    // 通信（ヘッダーが届くまで）と、答えの中身の読み取りに、それぞれ期限を付ける（通信の期限が読み取りに食い込まないように。PR #246 の ai-review の指摘）
    const ctl = new AbortController();
    let timer = setTimeout(() => ctl.abort(), VISITOR_INIT_MS);
    try {
      const res = await fetch("/api/tool-visitor", { method: "POST", signal: ctl.signal });
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(), VISITOR_INIT_MS);
      const d = (await res.json().catch(() => null)) as { ok?: unknown } | null;
      return res.ok && d?.ok === true;
    } finally {
      clearTimeout(timer);
    }
  };
  return hasLocks() ? navigator.locks.request("lab-visitor-cookie", { signal: AbortSignal.timeout(VISITOR_LOCK_MS) }, go) : go();
}
// 受け取り中・受け取った Promise を、ページの中の頼みで分け合う。捨てるのは、自分が使ったものがまだ今のものと同じときだけ
// （401 が2つ重なっても、受け取り直しを重ねない。古い Promise の失敗が、新しい受け取り直しを消さない。PR #246 の ai-review の指摘）
function ensureVisitor(): Promise<boolean> {
  if (!visitorReady) {
    const mine: Promise<boolean> = initVisitor().catch(() => false).then((ok) => { if (!ok && visitorReady === mine) visitorReady = null; return ok; });
    visitorReady = mine;
  }
  return visitorReady;
}
function dropVisitor(used: Promise<boolean> | null) {
  if (used && visitorReady === used) visitorReady = null;
}
// 期限までに終わらなければ null
const within = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
  ms <= 0 ? Promise.resolve(null) : Promise.race([p, new Promise<null>((ok) => setTimeout(() => ok(null), ms))]);

// 中継（Cookie を受け取る・サーバーに頼む・答えを読む）は、頼まれたときから数えて、枠の中の待ち時間より短い期限の中で行う
// （Cookie を受け取るのを待つ時間も期限に入れる。間に合わなければ、サーバーに頼まずに failed を返す。PR #244・#245 の ai-review の指摘）
// needVisitor: Cookie が要る頼みか（人数を数えるだけの count は要らないので、受け取るのを待たない）
async function relay(url: string, body: unknown, budgetMs: number, needVisitor = true): Promise<unknown> {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 0; attempt < 2; attempt++) {
    const used = needVisitor ? ensureVisitor() : null;
    if (used && (await within(used, deadline - Date.now())) !== true) return null;
    const left = deadline - Date.now();
    if (left < 500) return null;
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(left) }).catch(() => null);
    if (!res) return null;
    const d = await within(res.json().catch(() => null), deadline - Date.now());
    // Cookie がない・合わないと断られたら、受け取り直して1回だけやり直す
    if (res.status === 401 && (d as { visitor?: unknown } | null)?.visitor === "missing") { dropVisitor(used); continue; }
    return d;
  }
  return null;
}

// その場で AI を呼べるツール（人が許して承認したもの）の頼みを、公開サイトのサーバーに中継する（/api/tool-ai）
// 答えの形が違えば failed にする（サーバーの答えをそのまま枠に渡さない）
// 本文の visitorId は今は使わない（サーバーが Cookie の番号を使う。visitorCookie.ts）。前の版のサーバーとの互換のため送っている
async function askToolAi(slug: string, version: number, input: string): Promise<ToolAiAnswer> {
  return toolAiAnswerOf(await relay("/api/tool-ai", { slug, version, visitorId: visitorId(), input }, TOOL_AI_WAIT_MS - 3_000));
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
  // 番号に頼る書き込み（投票・スコア・設問ごとの答え）は、Web Locks が使えないブラウザでは使えないことにする（タブをまたいで別の番号になりうるため）
  // 読むだけ（count・tally）は、Web Locks も Cookie も要らない（PR #311 の ai-review の指摘）
  const writes = sharedOpWrites(op.op);
  if (writes && !hasLocks()) return { ok: false, reason: "unavailable" };
  return toolSharedAnswerOf(await relay("/api/tool-shared", { slug, version, visitorId: visitorId(), op }, TOOL_SHARED_WAIT_MS - 2_000, writes), op.op);
}

// 外部の API を使えるツール（人が承認したもの）の頼みを、公開サイトのサーバーに中継する（/api/tool-api）。回数をブラウザごとに数えるので、Cookie が要る
async function askToolApi(slug: string, version: number, call: ToolApiCall): Promise<ToolApiAnswer> {
  return toolApiAnswerOf(await relay("/api/tool-api", { slug, version, call }, TOOL_API_WAIT_MS - 2_000));
}

// URLで呼び出せる記録を使えるツール（人が許したもの）の頼みを、公開サイトのサーバーに中継する（/api/tool-record。toolRecord.ts）
// - 番号は URL の # のあと（#k=番号）に置く（サーバー・アクセス解析・参照元に送られない）。load は今の URL の番号を読む。番号がなければ、サーバーに頼まずに none
// - save で番号を受け取ったら、ページの URL を #k=番号 にする（そのままブックマーク・共有できる。保存を始めたページがまだ出ているときだけ）。呼び出す URL を枠に返す（ツールが表示・コピーする）
// - 保存は Cookie が要る（1日の回数をブラウザごとに数える）。読み出しは要らない（送ってもらった家族が初めて開いたときも読める）
async function askToolRecord(slug: string, version: number, op: ToolRecordOp): Promise<ToolRecordAnswer> {
  if (op.op === "load") {
    const id = recordIdFromHash(window.location.hash);
    if (!id) return { ok: false, reason: "none" };
    const r = toolRecordServerAnswerOf(await relay("/api/tool-record", { slug, version, id, op }, TOOL_RECORD_WAIT_MS - 2_000, false), "load");
    return typeof r === "string" ? { ok: false, reason: r } : { ok: true, op: "load", id: r.id, values: r.values ?? [] };
  }
  // 保存を始めたページの URL を # のあとまで先に覚えておく（答えを待つ間に、別のページや同じツールの別の #k リンクへ移っても、移った先の URL を書き換えない。PR #269 のレビューの指摘）
  const start = window.location.href;
  const r = toolRecordServerAnswerOf(await relay("/api/tool-record", { slug, version, op }, TOOL_RECORD_WAIT_MS - 2_000), "save");
  if (typeof r === "string") return { ok: false, reason: r };
  const { url, replace } = recordSaveUrl(start, window.location.href, r.id);
  if (replace) { try { window.history.replaceState(window.history.state, "", url); } catch { /* URL を変えられなくても、番号と URL は返す */ } }
  return { ok: true, op: "save", id: r.id, url };
}

// record: URLで呼び出せる記録を使えるツールか（公開の中身に、ダッシュボードが入れた印があるとき）
// api: 外部の API を使えるツールか（公開の中身に、人が承認した API の名前があるとき）
// shared: みんなで共有する保存を使えるツールか（公開の中身に、人が承認した共有の保存の決まりがあるとき）
// ai: その場で AI を呼べるツールか（公開の中身に、人が承認した AI の長さの上限があるとき）
export function ToolSection({ slug, version, html, title, data, fonts, illustration, images, files, fill, fit, ai = false, shared = false, api = false, record: recordOn = false }: { slug: string; version: number; html: string; title: string; data?: unknown[]; fonts?: boolean; illustration?: string; images?: ToolImages; files?: ToolFiles; fill?: boolean; fit?: boolean; ai?: boolean; shared?: boolean; api?: boolean; record?: boolean }) {
  const askAi = useCallback((input: string) => askToolAi(slug, version, input), [slug, version]);
  const askShared = useCallback((op: ToolSharedOp) => askToolShared(slug, version, op), [slug, version]);
  const askApi = useCallback((call: ToolApiCall) => askToolApi(slug, version, call), [slug, version]);
  const askRecord = useCallback((op: ToolRecordOp) => askToolRecord(slug, version, op), [slug, version]);
  // その場で AI・共有の保存を使うツールは、開いたときに Cookie を先に受け取っておく
  useEffect(() => { if (ai || shared || api || recordOn) void ensureVisitor(); }, [ai, shared, api, recordOn]);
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
  return <ToolFrame html={html} title={title} onUse={onUse} onDepth={onDepth} onError={onError} data={data} fonts={fonts} illustration={illustration} images={images} files={files} fill={fill} storeKey={slug} fit={fit} askAi={ai ? askAi : undefined} askShared={shared ? askShared : undefined} askApi={api ? askApi : undefined} askRecord={recordOn ? askRecord : undefined} />;
}

// シェアのボタン（「Xでポスト」と「共有」。12/14 に運営者が決めた。ほかの人の遊びに多い形）
// results: 結果の種類が決まっているツールの結果の名前。ツールが結果の番号を知らせたら、シェアのリンクに ?r=番号 を付ける（その結果のシェア画像になる）
// - 文は shareCompose.ts で組み立てる（本文 → 空行 → リンク → 空行 → ハッシュタグ。タグは1回）
// - 「共有」は OS の共有の画面（Web Share）。ツールが結果の画像を預けていれば（labShareImage）付ける。使えない端末では、リンクをコピーする
// - ツールの中の「Xでポスト」「共有」のボタン（labShareTo）からの頼みも、ここで受け持つ（同じ文・同じリンクにする）。
//   X の画面を開けない（ポップアップを止められた）・共有の画面を開けないときは、シェアの欄を開いて、ここのボタンを押してもらう（lab-share-open）
// - 組み立てた文とリンクは、ツールにも渡す（lab-share-info。ToolFrame が枠に送る）
export function ShareButtons({ slug, version, text, results }: { slug: string; version: number; text: string; results?: string[] }) {
  const [copied, setCopied] = useState(false);
  const shared = (method: string) => {
    record(slug, version, "share");
    gaEvent("share", { lp_slug: slug, lp_version: version, method });
  };
  const [url, setUrl] = useState("");
  // ツールで結果が出たら、その結果の一文をシェアの本文にする（出ていなければ紹介ページのシェアの文）
  // n: 枠が振った結果の番号（toolHtml.ts の labShare）。画像と、枠に渡す文とリンクが、どの結果のものかを見分ける
  const [result, setResult] = useState({ text: "", n: 0 });
  const resultN = useRef(0);
  const [resultNo, setResultNo] = useState<number | null>(null);
  // 新しい結果の一文が来たら、前の結果の画像は捨てる（枠の中でも捨てる。toolHtml.ts）
  const image = useRef<File | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ text: string; n: number }>).detail;
      image.current = null;
      resultN.current = d.n;
      setResult({ text: String(d.text ?? "").slice(0, 200), n: d.n });
    };
    // 枠を作り直したら、前のツールの結果の文と画像を捨てる（ToolFrame）
    const reset = () => {
      image.current = null;
      resultN.current = 0;
      setResult({ text: "", n: 0 });
      setResultNo(null);
    };
    window.addEventListener("lab-share-text", on);
    window.addEventListener("lab-share-reset", reset);
    return () => {
      window.removeEventListener("lab-share-text", on);
      window.removeEventListener("lab-share-reset", reset);
    };
  }, []);
  useEffect(() => {
    const on = (e: Event) => {
      const i = Number((e as CustomEvent).detail);
      setResultNo(Number.isInteger(i) && i >= 0 && i < (results?.length ?? 0) ? i : null);
    };
    window.addEventListener("lab-share-result", on);
    return () => window.removeEventListener("lab-share-result", on);
  }, [results]);
  // ツールが預けた結果の画像（共有に付ける）。今の結果の番号の画像だけを受け付ける（作っている間に次の結果が出たときの、前の結果の画像は捨てる）
  useEffect(() => {
    const on = (e: Event) => {
      const { image: b, n } = (e as CustomEvent<{ image: Blob; n: number }>).detail;
      if (n !== resultN.current) return;
      image.current = new File([b], `${slug}-result.${b.type === "image/jpeg" ? "jpg" : "png"}`, { type: b.type });
    };
    window.addEventListener("lab-share-image", on);
    return () => window.removeEventListener("lab-share-image", on);
  }, [slug]);
  // シェアするリンクには、どこから来たかの目印（?s=…）を引き継がない
  useEffect(() => setUrl(window.location.origin + window.location.pathname), []);
  // 結果の番号が分かっていれば、その結果のシェア画像が出るリンクにする
  const shareUrl = url && resultNo !== null ? `${url}?r=${resultNo}` : url;
  const post = composeShare(result.text, text, shareUrl);
  const xHref = xIntentUrl(post);
  // ツールにも、同じ文とリンクを渡す
  useEffect(() => {
    if (!shareUrl) return;
    window.dispatchEvent(new CustomEvent("lab-share-info", { detail: { text: post.share.text, url: shareUrl, n: result.n } }));
  }, [post.share.text, shareUrl, result.n]);
  // OS の共有の画面を開く。開けた・断られた（キャンセル）なら true、使えない・失敗なら false
  const nativeShare = async (): Promise<boolean> => {
    if (typeof navigator.share !== "function" || !shareUrl) return false;
    const data: ShareData = { text: post.share.text, url: shareUrl };
    const f = image.current;
    try {
      if (f && navigator.canShare?.({ files: [f] })) data.files = [f];
    } catch {}
    try {
      await navigator.share(data);
      shared(data.files ? "share-image" : "share");
      return true;
    } catch (e) {
      return e instanceof DOMException && e.name === "AbortError";
    }
  };
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      shared("copy");
    } catch {}
  };
  // ツールの中のボタンからの頼み
  // 最新の文・リンク・画像で動くよう、描画のたびに入れ直す
  const handle = useRef<(kind: string) => void>(() => {});
  useEffect(() => {
    handle.current = (kind: string) => {
      if (kind === "x") {
        // noopener を付けると、開けても null が返り、開けたかが分からない。開いたあとに、開いたページから元のページへのつながりを切る
        const w = window.open(xHref, "_blank");
        if (w) {
          w.opener = null;
          shared("x");
        } else window.dispatchEvent(new Event("lab-share-open"));
        return;
      }
      void nativeShare().then((ok) => { if (!ok) window.dispatchEvent(new Event("lab-share-open")); });
    };
  });
  useEffect(() => {
    const on = (e: Event) => handle.current(String((e as CustomEvent).detail));
    const done = (e: Event) => shared((e as CustomEvent<{ image?: boolean }>).detail?.image ? "share-image-in-tool" : "share-in-tool");
    window.addEventListener("lab-share-to", on);
    window.addEventListener("lab-shared", done);
    return () => {
      window.removeEventListener("lab-share-to", on);
      window.removeEventListener("lab-shared", done);
    };
    // shared は slug・version だけで決まる
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, version]);
  return (
    <div className="flex flex-wrap justify-center gap-3">
      <a href={xHref} target="_blank" rel="noreferrer" onClick={() => shared("x")} className={lpButtonClass} style={lpButtonStyle}>
        Xでポスト
      </a>
      <button
        type="button"
        onClick={async () => { if (!(await nativeShare())) await copyLink(); }}
        className="rounded-full border border-[color:var(--border)] px-6 py-3 font-bold"
      >
        {copied ? "リンクをコピーしました" : "共有"}
      </button>
    </div>
  );
}
