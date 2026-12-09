import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, type ProjectRow } from "./db";
import { PLAY_BANDS, ffmpeg, playShotPath, playVideoPath } from "./playVideo";
import { eachSettled, publishingConfigured, sb, uploadImage } from "./publish";

// 公開サイトのツールのバナー（一覧のカードとシェア画像）に使う、遊んだ結果の画面と、それをぼかした背景（12/9 に運営者が決めた）
// - 元は、遊ぶ様子の動画を作ったときに残す最後の画面（確かめで問題が残った動画のものは使わない。latestPlayShot）
// - 上下の帯（一言・ツール名）を切り落とし、ツールの枠だけにする。AI は呼ばない（ffmpeg で切り出してぼかすだけ）
// - 公開のときと、公開中のツールの動画を作ったときに、公開用の保存領域に上げて、公開の中身の play に入れる

// from: 元にした動画の番号（play_videos の id）。同じ版で作り直した動画と重なったとき、古い動画の画面で新しいものを上書きしないため
export type PlayCard = { card: { url: string; width: number; height: number }; bg: { url: string }; from: number };

const CARD_W = 540;
const CARD_H = Math.round(((PLAY_BANDS.height - PLAY_BANDS.top - PLAY_BANDS.bottom) * CARD_W) / PLAY_BANDS.width);
const crop = `crop=${PLAY_BANDS.width}:${PLAY_BANDS.height - PLAY_BANDS.top - PLAY_BANDS.bottom}:0:${PLAY_BANDS.top}`;

// 切り出しとぼかしに使う ffmpeg の引数（テストで確かめる）
export function playCardArgs(src: string, card: string, bg: string): { card: string[]; bg: string[] } {
  return {
    card: ["-i", src, "-vf", `${crop},scale=${CARD_W}:${CARD_H}`, "-frames:v", "1", "-q:v", "3", card],
    bg: ["-i", src, "-vf", `${crop},scale=1200:-2,crop=1200:630,boxblur=18:2,eq=brightness=-0.18:saturation=1.2`, "-frames:v", "1", "-q:v", "4", bg],
  };
}

// その版の、確かめを通ったいちばん新しい動画と、その最後の画面（動画のファイルが残っているものだけ）
// 最後の画面の画像を残す前に作った動画は、shot が null（動画の終わりのコマから作る）
function latestPlayShot(projectId: number, version: number): { id: number; video: string; shot: string | null } | null {
  const rows = db().prepare("SELECT id, file FROM play_videos WHERE project_id = ? AND version = ? AND ok = 1 ORDER BY id DESC").all(projectId, version) as { id: number; file: string }[];
  for (const r of rows) {
    const video = playVideoPath(r.file), shot = playShotPath(r.file);
    if (video && fs.existsSync(video)) return { id: r.id, video, shot: shot && fs.existsSync(shot) ? shot : null };
  }
  return null;
}

// その版の遊んだ結果の画面とバナーの背景を作って上げる。ツールでない・動画がない・最後の画面がないときは null
export async function uploadPlayCard(p: Pick<ProjectRow, "id" | "kind">, version: number, run: typeof ffmpeg = ffmpeg, upload: typeof uploadImage = uploadImage): Promise<PlayCard | null> {
  if (p.kind !== "tool") return null;
  const src = latestPlayShot(p.id, version);
  if (!src) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-card-"));
  try {
    // 最後の画面の画像がない古い動画は、動画の終わりのコマを取り出して使う（録画の画面と同じ 1080×1920 で、上下の帯も同じ。#61・#66・#87）
    let shot = src.shot;
    if (!shot) {
      const last = path.join(dir, "last.jpg");
      // 終わりの 0.5 秒をすべて読み、1コマずつ同じファイルに上書きして、最後に読めたコマを残す（終わりの直前に画面が切り替わる録画でも、最後の画面になるように。PR #374 の ai-review の指摘）
      await run(["-sseof", "-0.5", "-i", src.video, "-update", "1", "-q:v", "3", last], 30_000);
      if (!fs.existsSync(last)) return null;
      shot = last;
    }
    const hash = crypto.createHash("sha1").update(fs.readFileSync(shot)).digest("hex").slice(0, 8);
    const card = path.join(dir, "card.jpg"), bg = path.join(dir, "bg.jpg");
    const args = playCardArgs(shot, card, bg);
    await run(args.card, 30_000);
    await run(args.bg, 30_000);
    if (!fs.existsSync(card) || !fs.existsSync(bg)) return null;
    const cardUrl = await upload(`p${p.id}/v${version}-play-${hash}-card.jpg`, fs.readFileSync(card), "image/jpeg");
    const bgUrl = await upload(`p${p.id}/v${version}-play-${hash}-bg.jpg`, fs.readFileSync(bg), "image/jpeg");
    return { card: { url: cardUrl, width: CARD_W, height: CARD_H }, bg: { url: bgUrl }, from: src.id };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 公開中のページに入っている画面を、新しく作った画面で置き換えてよいか。すでに同じか新しい動画の画面が入っていれば置き換えない（古い動画の処理があとから終わったとき。PR #370 の ai-review の指摘）
export function replacesPlay(current: unknown, next: PlayCard): boolean {
  const now = (current as { from?: unknown } | null | undefined)?.from;
  return !(typeof now === "number" && now >= next.from);
}

// 公開中のツールに、遊んだ結果の画面とバナーの背景を入れる（動画を作ったあとに呼ぶ）。入れたら true
// 公開中の版と同じ版の動画のときだけ。中身は丸ごと読んで書き戻すので、読んだときの updated_at のままのときだけ書き換える（syncSiteCategory と同じ）
export async function syncPlayCard(projectId: number): Promise<boolean> {
  if (!publishingConfigured()) return false;
  const p = db().prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
  if (!p || p.demo || p.kind !== "tool" || !p.public_slug || p.public_version === null) return false;
  const play = await uploadPlayCard(p, p.public_version);
  if (!play) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await sb().from("lps").select("content, updated_at, version").eq("slug", p.public_slug).maybeSingle();
    if (error) throw new Error(`公開中のページを読めませんでした: ${error.message}`);
    if (!data || data.version !== p.public_version) return false;
    const content = data.content as Record<string, unknown>;
    if (!replacesPlay(content.play, play)) return false;
    const base = sb().from("lps").update({ content: { ...content, play }, updated_at: new Date().toISOString() }).eq("slug", p.public_slug);
    const up = await (data.updated_at === null ? base.is("updated_at", null) : base.eq("updated_at", data.updated_at)).select("slug");
    if (up.error) throw new Error(`バナーの画面を入れられませんでした: ${up.error.message}`);
    if (up.data?.length) return true;
  }
  throw new Error("公開中のページが続けて書き換わったため、バナーの画面を入れられませんでした（次に動画を作ったときに、また入れます）");
}

// 公開中のツールのうち、まだバナーの画面が入っていないものに、すでにある動画から入れる（起動したあとに1回。件数は数十件まで）
// 確かめを通った動画がないツールは、何もしない（次に動画を作ったときに入る）。1件失敗しても残りは続ける
export async function syncPlayCards(): Promise<{ changed: number; failed: number; firstError: string | null }> {
  const none = { changed: 0, failed: 0, firstError: null };
  if (!publishingConfigured()) return none;
  const rows = db().prepare("SELECT id, public_slug FROM projects WHERE kind = 'tool' AND demo = 0 AND public_slug IS NOT NULL AND public_version IS NOT NULL").all() as { id: number; public_slug: string }[];
  if (!rows.length) return none;
  const { data, error } = await sb().from("lps").select("slug, status, play:content->play").in("slug", rows.map((r) => r.public_slug));
  if (error) throw new Error(`公開中のページを読めませんでした: ${error.message}`);
  const missing = new Set(((data ?? []) as { slug: string; status: string; play: unknown }[]).filter((d) => d.status === "published" && !d.play).map((d) => d.slug));
  return eachSettled(rows.filter((r) => missing.has(r.public_slug)), (r) => syncPlayCard(r.id));
}
