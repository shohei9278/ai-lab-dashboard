"use client";

import { useId, useState } from "react";
import { BusyNote, useLoopAction } from "./LoopAction";
import {
  TOOL_ASSET_KIND_LABEL, TOOL_ASSET_NOTE_MAX, TOOL_CREDIT_MAX, TOOL_FILE_BYTES_MAX, TOOL_IMAGES_MAX, TOOL_IMAGES_TOTAL_MAX, TOOL_IMAGE_BYTES_MAX, TOOL_IMAGE_NAME, TOOL_REFS_MAX, TOOL_REF_BYTES_MAX,
  type ToolAssetKind,
} from "../../lp-site/src/lp/content";

// file3d: 3Dモデル（.glb）か HDR の景色（.hdr）。credit: 入手先と権利の表示
// shelf: 案件をまたいで使える棚に置いてあれば、その棚の名前（1/2。docs/design-asset-shelf.md）
export type PanelAsset = { name: string; url: string; bytes: number; kind: ToolAssetKind; note: string | null; ai?: boolean; credit?: string | null; file3d?: boolean; shelf?: string | null };
// 画像AIで作る・作った画像の様子（assetImages.ts の wantViews）
export type PanelWant = { id: number; name: string; kind: ToolAssetKind; status: string; error: string | null; at: string };
const WANT_LABEL: Record<string, string> = { waiting: "作る前", working: "作っています", done: "入れました", failed: "作れませんでした", skipped: "作りませんでした" };

// じっくり案件のツールに付ける画像（開発のカードと案件の画面の両方に置く。12/24。docs/design-tool-assets-2.md）
// - 素材: ツールの中で使う画像。公開する。ツールでは window.labAssets.images.名前 で読む
// - 見本: 作る側が見て寄せる目標にするだけの画像。公開しない（見本の絵は、運営者だけが読める入口から出す）
// 入れた素材は、このあとツールを入れた版から使われる。見本は、次に作る・直すときから作る側に見せる
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;
const KINDS: ToolAssetKind[] = ["asset", "ref"];
const MAX: Record<ToolAssetKind, { count: number; bytes: number }> = { asset: { count: TOOL_IMAGES_MAX, bytes: TOOL_IMAGE_BYTES_MAX }, ref: { count: TOOL_REFS_MAX, bytes: TOOL_REF_BYTES_MAX } };
const KIND_NOTE: Record<ToolAssetKind, string> = {
  asset: "ツールの中で使う画像・3Dモデル（.glb。動きだけの .glb も）・HDR の景色（.hdr）・音（.mp3・.ogg・.wav）（公開します）。画像は window.labAssets.images.名前、3Dモデル・HDR・音は await window.labAssets.file(\"名前\") で読めます",
  ref: "見た目の目標にする画像（公開しません）。作る側が見て、遊んでいる画面と見比べて寄せます",
};

// frame: 囲みの見た目（開発のカードの中では細い枠、案件の画面では1枚のカード）
export function ToolAssetsPanel({ projectId, assets, wants = [], frame = "rounded-lg border border-line p-3" }: { projectId: number; assets: PanelAsset[]; wants?: PanelWant[]; frame?: string }) {
  const { run, busy, error } = useLoopAction();
  const [name, setName] = useState("");
  // 選んだ種類と、選んだときの名前。名前が入っている画像とちょうど同じで、その名前のまま選び直していなければ、その画像の種類を使う
  // （入力の途中で別の画像の名前を通っても、選んだ種類を書き換えない。PR #533 の ai-review の指摘）
  const [chosen, setChosen] = useState<{ kind: ToolAssetKind; at: string | null }>({ kind: "asset", at: null });
  const [note, setNote] = useState("");
  const [credit, setCredit] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  // 種類の選択肢の組の名前（同じ画面に欄が2つあっても、選択が混ざらないように）
  const group = useId();
  // 画像AIで作った画像の作り直し（どの画像を・どう直すか）
  const [redo, setRedo] = useState<string | null>(null);
  const [hint, setHint] = useState("");
  const valid = TOOL_IMAGE_NAME.test(name);
  const same = assets.find((a) => a.name === name);
  const kind: ToolAssetKind = same && chosen.at !== name ? same.kind : chosen.kind;
  const ofKind = (k: ToolAssetKind) => assets.filter((a) => a.kind === k);
  const total = ofKind("asset").reduce((s, a) => s + a.bytes, 0);
  const full = ofKind(kind).filter((a) => a.name !== name).length >= MAX[kind].count;
  const src = (a: PanelAsset) => (a.kind === "asset" ? a.url : `/api/dev/${projectId}?file=asset&name=${encodeURIComponent(a.name)}`);
  return (
    <div className={frame}>
      <p className="font-medium">画像（素材と見本）</p>
      <p className="mt-1 text-xs text-ink-2">
        名前を付けて入れます（PNG・JPEG・WebP）。素材は{TOOL_IMAGES_MAX}枚・1枚{MAX.asset.bytes / 1024 / 1024}MB・合計{TOOL_IMAGES_TOTAL_MAX / 1024 / 1024}MBまで、見本は{TOOL_REFS_MAX}枚・1枚{MAX.ref.bytes / 1024 / 1024}MBまで。
        同じ名前で入れると差し替えます。作る側は、どちらも画像そのものを取って見てから作ります。
      </p>
      {KINDS.map((k) => (
        <div key={k} className="mt-2">
          <p className="text-xs text-muted">
            {TOOL_ASSET_KIND_LABEL[k]} {ofKind(k).length}/{MAX[k].count}{k === "asset" ? `・合計 ${mb(total)} / ${TOOL_IMAGES_TOTAL_MAX / 1024 / 1024}MB` : ""}
          </p>
          {ofKind(k).length > 0 && (
            <ul className="mt-1 flex flex-wrap gap-2">
              {ofKind(k).map((a) => (
                <li key={a.name} className="flex max-w-full items-center gap-2 rounded-lg border border-line p-1.5 pr-2">
                  <a href={src(a)} target="_blank" rel="noreferrer" className="shrink-0">
                    {a.file3d
                      ? <span className="flex h-12 w-12 items-center justify-center rounded bg-surface-2 text-[10px] text-muted">{/\.hdr$/.test(a.url) ? "HDR" : /\.(mp3|ogg|wav)$/.test(a.url) ? "音" : "3D"}</span>
                      : (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={src(a)} alt="" className="h-12 w-12 rounded object-cover" />
                      )}
                  </a>
                  <span className="min-w-0 leading-tight">
                    <code className="text-xs">{a.name}</code>
                    {a.ai && <span className="ml-1 rounded border border-line px-1 text-[10px] text-muted" title="画像AIで作った画像">AI</span>}
                    <span className="text-xs text-muted">・{Math.round(a.bytes / 1024)}KB</span>
                    {a.note && <><br /><span className="break-words text-xs text-ink-2">{a.note}</span></>}
                    {a.credit && <><br /><span className="break-words text-xs text-muted">入手先: {a.credit}</span></>}
                    {a.shelf && <><br /><span className="text-xs text-muted">棚: {a.shelf}</span></>}
                  </span>
                  {a.ai && (
                    <button type="button" disabled={!!busy} onClick={() => { setRedo(redo === a.name ? null : a.name); setHint(""); }} className="ml-1 shrink-0 rounded border border-line px-2 py-0.5 text-xs">
                      作り直す
                    </button>
                  )}
                  {/* 3Dモデル・HDR・音は、ほかの作品でも使える棚に置ける（作る側が名前で頼むと、費用なしで写る） */}
                  {a.kind === "asset" && a.file3d && (a.shelf
                    ? (
                      <button type="button" disabled={!!busy} onClick={() => run("棚から外しています…", { action: "shelf-remove", projectId, shelf: a.shelf })} title={`棚の「${a.shelf}」。外しても、この案件の素材はそのまま使えます`} className="ml-1 shrink-0 rounded border border-line px-2 py-0.5 text-xs">
                        棚から外す
                      </button>
                    )
                    : (
                      <button type="button" disabled={!!busy || !a.credit} onClick={() => run("棚に置いています…", { action: "shelf-put", projectId, name: a.name })} title={a.credit ? "ほかの作品でも使えるよう、棚に置く" : "入手先と権利が書かれていないので、棚に置けません"} className="ml-1 shrink-0 rounded border border-line px-2 py-0.5 text-xs">
                        棚にも置く
                      </button>
                    ))}
                  <button type="button" disabled={!!busy} onClick={() => run("外しています…", { action: "tool-asset-remove", projectId, name: a.name })} className="ml-1 shrink-0 rounded border border-line px-2 py-0.5 text-xs">
                    外す
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {redo && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-surface-2 p-2">
          <span className="text-xs text-ink-2">「{redo}」を、この画像を元に画像AIで作り直す（約25円）:</span>
          <input value={hint} onChange={(e) => setHint(e.target.value)} maxLength={200} placeholder="どう直すか（例: 手をもっとしわしわに）" aria-label="作り直しの指示" className="min-w-0 flex-1 basis-48 rounded-lg border border-line bg-surface px-2 py-1.5" />
          <button type="button" disabled={!!busy || !hint.trim()} onClick={async () => { if (await run("作り直しを頼んでいます…", { action: "tool-asset-redo", projectId, name: redo, hint })) { setRedo(null); setHint(""); } }} className="rounded-lg border border-line px-3 py-1.5 text-sm">
            作り直す
          </button>
        </div>
      )}
      {wants.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-muted">画像AIで作る画像（新しい順）</p>
          <ul className="mt-1 space-y-0.5 text-xs text-ink-2">
            {wants.map((w) => (
              <li key={w.id} className="break-words">
                <code>{w.name}</code>（{TOOL_ASSET_KIND_LABEL[w.kind]}）: {WANT_LABEL[w.status] ?? w.status}{w.error ? `・${w.error}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-3 space-y-2">
        <div className="flex flex-wrap gap-3 text-sm" role="radiogroup" aria-label="入れる画像の種類">
          {KINDS.map((k) => (
            <label key={k} className="flex items-center gap-1">
              <input type="radio" name={group} checked={kind === k} onChange={() => { setChosen({ kind: k, at: name }); setMsg(null); }} />
              {TOOL_ASSET_KIND_LABEL[k]}
            </label>
          ))}
        </div>
        <p className="text-xs text-ink-2">{KIND_NOTE[kind]}</p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={name}
            onChange={(e) => { setName(e.target.value.trim()); setMsg(null); }}
            placeholder="名前（例: night）"
            aria-label="画像の名前"
            className="w-36 rounded-lg border border-line bg-surface px-2 py-1.5"
          />
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={TOOL_ASSET_NOTE_MAX}
            placeholder={kind === "ref" ? "使い道（例: 水とガラスの質感の目標）" : "使い道（例: 背景にそのまま使う）"}
            aria-label="画像の使い道"
            className="min-w-0 flex-1 basis-48 rounded-lg border border-line bg-surface px-2 py-1.5"
          />
          <input
            value={credit}
            onChange={(e) => setCredit(e.target.value)}
            maxLength={TOOL_CREDIT_MAX}
            placeholder="入手先と権利（3Dモデル・HDR・音は必須。例: Poly Haven・CC0 / 作者名・CC-BY 4.0 / 自作）"
            aria-label="入手先と権利"
            className="min-w-0 flex-1 basis-full rounded-lg border border-line bg-surface px-2 py-1.5"
          />
          <label className={`rounded-lg border border-line px-3 py-1.5 ${valid && !full && !busy ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
            {same ? "差し替える" : "画像を入れる"}
            <input
              type="file"
              accept={kind === "asset" ? "image/png,image/jpeg,image/webp,.glb,.hdr,.mp3,.ogg,.wav" : "image/png,image/jpeg,image/webp"}
              className="hidden"
              disabled={!valid || full || !!busy}
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const is3d = /\.(glb|hdr|mp3|ogg|wav)$/i.test(f.name);
                const limit = is3d ? TOOL_FILE_BYTES_MAX : MAX[kind].bytes;
                if (f.size > limit) { setMsg(`大きすぎます（${mb(f.size)}。${is3d ? "3Dモデル・HDR・音" : TOOL_ASSET_KIND_LABEL[kind]}は${limit / 1024 / 1024}MB まで）`); return; }
                if (is3d && !credit.trim()) { setMsg("3Dモデル・HDR・音は、入手先と権利を書いてから入れてください"); return; }
                const data = await new Promise<string>((ok, ng) => {
                  const r = new FileReader();
                  r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ""));
                  r.onerror = () => ng(r.error);
                  r.readAsDataURL(f);
                }).catch(() => "");
                if (!data) { setMsg("画像を読めませんでした"); return; }
                if (await run("入れています…", { action: "tool-asset", projectId, name, data, kind, note, credit })) { setName(""); setNote(""); setCredit(""); setMsg(null); }
              }}
            />
          </label>
        </div>
      </div>
      {name && !valid && <p className="mt-1 text-xs text-ink-2">名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください（例: night, depth）</p>}
      {same?.kind === "ref" && kind === "asset" && <p className="mt-1 text-xs text-ink-2" role="status">見本「{name}」を素材として入れ直すと、入れる画像は公開用の置き場に置かれ、公開されます（あとで見本に戻しても、置いた画像は消えません）。</p>}
      {full && <p className="mt-1 text-xs text-ink-2">{TOOL_ASSET_KIND_LABEL[kind]}は{MAX[kind].count}枚までです。いらないものを外してから入れてください。</p>}
      {msg && <p className="mt-1 text-xs text-ink-2" role="status">{msg}</p>}
      <BusyNote busy={busy} error={error} />
    </div>
  );
}
