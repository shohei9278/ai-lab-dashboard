import Link from "next/link";
import { notFound } from "next/navigation";
import { hiddenForGuest } from "@/lib/guestHidden";
import { isOwner } from "@/lib/viewer";
import { getProject } from "@/lib/loop";
import { versionLabel, versionLp } from "@/lib/versions";
import { ToolFrame } from "../../../../../lp-site/src/lp/ToolFrame";
import { PreviewBody } from "../Preview";
import { PreviewShareCheck } from "../PreviewShareCheck";
import { publicUrl } from "@/lib/publish";
import { LockScroll } from "./LockScroll";

export const dynamic = "force-dynamic";

// ツールを、実機（公開ページ）と同じ大きさで開くプレビュー（12/17 に運営者が決めた）
// ふつうのプレビュー（/lp/[id]）は、遊びのツールの枠を幅390px・高さ800pxに決め、ダッシュボードの画面の中に出すので、
// スマホで開くと枠が画面より縦に長く、結果のカードがどこまで見えるか・はみ出すかが、公開ページと違って見えた（#86 の第9版）
// ここでは、ダッシュボードのメニューの上に画面いっぱいの層を重ね、公開ページの遊ぶ画面と同じく、細い帯（28px）の下をツールが画面いっぱいに使う
// 遊び・毎日のお題でないツール（紹介ページのあるもの）は、紹介ページごと画面の幅いっぱいに出し、層の中でスクロールする
// ?v=版の番号 でその版を開く（指定がなければ最新の版）。見せる相手は、ふつうのプレビューと同じ（来訪者に見せない案件は出さない）
export default async function FullPreview({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ v?: string }> }) {
  const { id } = await params;
  const { v } = await searchParams;
  const p = getProject(Number(id));
  if (!p?.lp) notFound();
  const owner = await isOwner();
  if (hiddenForGuest(p, owner)) notFound();
  const version = v ? Number(v) : p.lp_version;
  const lp = versionLp(p, version);
  if (!lp?.tool) notFound();
  const back = `/lp/${p.id}${v ? `?v=${version}` : ""}`;
  return (
    <div data-full-preview="" className="fixed inset-0 z-[100] flex flex-col bg-[color:var(--bg)]">
      <LockScroll />
      <header className="flex h-7 shrink-0 items-center gap-2 border-b border-line px-3 text-xs">
        <Link href={back} data-full-back="" className="shrink-0 font-bold text-accent">← 戻る</Link>
        <span className="min-w-0 flex-1 truncate text-ink-2">{versionLabel(p, version)}・{p.title}</span>
      </header>
      <div className="relative min-h-0 flex-1">
        {lp.short ? (
          // 公開ページと同じく、PC の幅ではツールの幅を max-w-3xl にして、左右に線を引く（ShortToolView の play）
          <div className="absolute inset-0 mx-auto max-w-3xl overflow-hidden border-line sm:border-x">
            <ToolFrame html={lp.tool.html} title={p.title} data={lp.tool.data} fonts={lp.tool.fonts} illustration={lp.design?.illustration?.url} images={lp.tool.images} files={lp.tool.files} fill debug={owner} />
            <PreviewShareCheck shareText={lp.tool.shareText} url={publicUrl(p.id)} live={!!p.public_slug} results={lp.tool.results} />
          </div>
        ) : (
          <div className="absolute inset-0 overflow-y-auto">
            <PreviewBody lp={lp} title={p.title} share={{ url: publicUrl(p.id), live: !!p.public_slug }} debug={owner} />
          </div>
        )}
      </div>
    </div>
  );
}
