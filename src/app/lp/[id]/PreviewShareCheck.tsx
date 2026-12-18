"use client";

import { useEffect, useRef, useState } from "react";
import { X_VIA, composeShare, xIntentUrl, type SharePost } from "../../../../lp-site/src/lp/shareCompose";

// プレビューで、ツールの「Xでポスト」「共有」のボタンを押したときに、公開ページならどんな文が入るかを見せる（12/18 に運営者が決めた）
// ツールのボタンは、X の画面を開くのをページに頼むだけで、頼みを受けて開くのは公開ページ（lp-site の ShareButtons）だけだった。
// プレビューでは押しても何も起きず、#102 の「Xに結果を投稿」がどんな文で開くかを、公開する前に確かめられなかった
// - 文は公開ページと同じ組み立て（shareCompose.ts の composeShare）。結果の一文（labShare）と紹介ページのシェアの文から作る
// - リンクは公開ページのリンク。結果の番号（labResult）があれば ?r= を付ける（公開ページと同じ）
// - X の投稿画面を開けるのは、公開中のページだけ（まだ公開していないページのリンクを広めないため。開くだけで、投稿はしない）
export function PreviewShareCheck({ shareText, url, live, results }: { shareText: string; url: string | null; live: boolean; results?: string[] }) {
  // 結果の一文と番号は、知らせを受けたその場で控える（知らせの直後に押されても、押した時点の値で文を作る。描き直しを待たない。PR #482 の ai-review の指摘）
  const result = useRef("");
  const resultNo = useRef<number | null>(null);
  // fallback: 結果の一文がなく、紹介ページのシェアの文を使ったか（押した時点のもの。PR #482 の ai-review の指摘）
  const [shown, setShown] = useState<{ kind: "x" | "share"; post: SharePost; fallback: boolean; hasUrl: boolean } | null>(null);
  useEffect(() => {
    const onText = (e: Event) => { result.current = String((e as CustomEvent<{ text: string }>).detail?.text ?? "").slice(0, 200); };
    const onResult = (e: Event) => {
      const i = Number((e as CustomEvent).detail);
      resultNo.current = Number.isInteger(i) && i >= 0 && i < (results?.length ?? 0) ? i : null;
    };
    const onReset = () => { result.current = ""; resultNo.current = null; };
    const onTo = (e: Event) => {
      const kind = String((e as CustomEvent).detail) === "share" ? "share" : "x";
      const shareUrl = url && resultNo.current !== null ? `${url}?r=${resultNo.current}` : url ?? "";
      setShown({ kind, post: composeShare(result.current, shareText, shareUrl), fallback: !result.current.trim(), hasUrl: !!shareUrl });
    };
    window.addEventListener("lab-share-text", onText);
    window.addEventListener("lab-share-result", onResult);
    window.addEventListener("lab-share-reset", onReset);
    window.addEventListener("lab-share-to", onTo);
    return () => {
      window.removeEventListener("lab-share-text", onText);
      window.removeEventListener("lab-share-result", onResult);
      window.removeEventListener("lab-share-reset", onReset);
      window.removeEventListener("lab-share-to", onTo);
    };
  }, [results, shareText, url]);
  if (!shown) return null;
  return (
    <div role="dialog" aria-label="シェアの文の確かめ" data-preview-share="" className="fixed inset-x-3 bottom-3 z-[120] mx-auto max-w-md space-y-2 rounded-xl border border-line bg-surface p-3 text-sm shadow-lg">
      <p className="font-bold">{shown.kind === "x" ? "公開ページなら、X の投稿画面にこの文が入ります" : "公開ページなら、共有の画面にこの文とリンクを渡します"}</p>
      <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded border border-line bg-surface-2 p-2 font-sans text-xs text-ink">{shown.kind === "x" ? `${shown.post.x}${X_VIA ? `\n\nvia @${X_VIA}` : ""}` : `${shown.post.share.text}\n\n${shown.post.share.url}`}</pre>
      {shown.fallback && <p className="text-xs text-ink-2">ツールがまだ結果の一文を知らせていないので、紹介ページのシェアの文を使っています。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {shown.kind === "x" && live && shown.hasUrl ? (
          <a href={xIntentUrl(shown.post)} target="_blank" rel="noreferrer" className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium hover:bg-surface-2">X の投稿画面で開く（投稿はしません）</a>
        ) : (
          <span className="text-xs text-ink-2">{live ? "" : "まだ公開していないページなので、X の画面は開きません。"}</span>
        )}
        <button type="button" data-demo-ok onClick={() => setShown(null)} className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium hover:bg-surface-2">閉じる</button>
      </div>
    </div>
  );
}
