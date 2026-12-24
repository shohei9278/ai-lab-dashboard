import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, type ProjectRow } from "./db";
import { getProject, logEvent, type Lp } from "./loop";
import { PLAY_HOOK_MAX, checkPlay, ffmpeg, parseGivenPlay, parsePlayScript, playShotPath, playVideoPath, type PlayCheck, type PlayLimits, type PlayScript } from "./playVideo";

// 新作の初投稿の動画を、ツールを作ったルーティンが手元で録って編集し、入れる（段2。docs/design-routine-video.md。12/24 に運営者が始めると決めた）
// - ルーティンは、ツールを入れてチェックを通ったあと（?file=status に publish が出たあと）、scripts/play-record.mts で長めに録り、
//   自分の目でコマを見て撮り直し、山場を頭に置くよう ffmpeg で編集して、POST /api/tool-jobs/<番号>/video で入れる
// - ここでは、受け取った動画が今の動画と同じ形か（縦 1080×1920・20秒まで・音なし・9MB まで）を確かめ、
//   今の AI の3コマの確かめ（checkPlay）も通して、play_videos に source = 'routine' で入れる。新作の初投稿は、こちらを先に使う

export const ROUTINE_VIDEO_SECONDS_MAX = 20;
export const ROUTINE_VIDEO_SECONDS_MIN = 2;
// 大きさの上限。設計では 30MB としたが、ダッシュボードの入口の見張り（src/proxy.ts）を通る本文は、Next.js の既定で 10MB までのため、9MB にした
// （上限を上げると、合言葉の要らない入口にも大きな本文が届くようになるため、変えない）。20秒の 1080×1920 は、-crf 23 でふつう 3〜8MB に収まる
export const ROUTINE_VIDEO_BYTES_MAX = 9_000_000;
export const ROUTINE_VIDEO_W = 1080;
export const ROUTINE_VIDEO_H = 1920;
// 編集の元に録るときの上限（手元の scripts/play-record.mts だけで使う。入れる動画は ROUTINE_VIDEO_SECONDS_MAX まで）
export const ROUTINE_RAW_LIMITS: PlayLimits = { steps: 30, seconds: 40 };
// 編集の手順のメモの長さ
export const ROUTINE_EDIT_MAX = 600;

// 入れたツールの HTML のハッシュ（?file=status に出し、ルーティンは動画と一緒に返す。今の版のツールで録った動画かを確かめる）
export const toolHashOf = (html: string) => crypto.createHash("sha256").update(html).digest("hex");

// format: 入れ物の形式（ffprobe の format_name。mp4 も mov も "mov,mp4,m4a,3gp,3g2,mj2"）。brand: 入れ物の種類の印（major_brand。mp4 は isom・mp42 など、mov は qt）
// videos: 映像の数
// rotation: 再生するときに回す角度（回転の印。0 でなければ、見た目が縦長でなくなる）。sar: 画素の縦横の比（1:1 でなければ、見た目の縦横が変わる）
export type VideoProbe = { width: number; height: number; duration: number; video: string | null; audio: boolean; format: string; brand?: string; videos?: number; rotation?: number; sar?: string };
// mp4 として受け付ける入れ物の種類の印（mov の "qt" は受け付けない。PR #532 の ai-review の指摘）
const MP4_BRANDS = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash"]);

function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd} が時間内に終わりませんでした`)); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(err.slice(0, 200) || `${cmd} が失敗しました（${code}）`)); });
  });
}

// 動画の形を読む（ffprobe）。読めなければ例外
export async function probeVideo(file: string): Promise<VideoProbe> {
  const out = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation:format=duration,format_name:format_tags=major_brand", "-of", "json", file]);
  const j = JSON.parse(out) as { streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; sample_aspect_ratio?: string; tags?: { rotate?: string }; side_data_list?: { rotation?: number | string }[] }[]; format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } } };
  const vs = (j.streams ?? []).filter((s) => s.codec_type === "video");
  const v = vs[0];
  const rotation = Number(v?.side_data_list?.find((x) => x.rotation !== undefined)?.rotation ?? v?.tags?.rotate ?? 0) || 0;
  return { width: v?.width ?? 0, height: v?.height ?? 0, duration: Number(j.format?.duration) || 0, video: v?.codec_name ?? null, audio: (j.streams ?? []).some((s) => s.codec_type === "audio"), format: j.format?.format_name ?? "", brand: (j.format?.tags?.major_brand ?? "").trim(), videos: vs.length, rotation, sar: v?.sample_aspect_ratio ?? "" };
}

// 今の動画と同じ形か（合わない所を文で返す。空なら合っている）
export function videoProblems(p: VideoProbe, bytes: number): string[] {
  return [
    // 入れ物は mp4 だけ（mkv などは、投稿先や再生する所で受け付けられないことがある。PR #532 の ai-review の指摘）
    ...(!p.format.split(",").includes("mp4") || (p.brand !== undefined && !MP4_BRANDS.has(p.brand)) ? [`入れ物の形式が ${p.brand ? `${p.format}（${p.brand}）` : p.format || "不明"} です（mp4 にしてください。出力のファイル名を .mp4 にし、-f mov は付けない）`] : []),
    // 見た目でも縦長の 1080×1920 になるか（回転の印がない・画素が正方形。PR #532 の ai-review の指摘）
    ...(p.rotation ? [`回転の印（${p.rotation}度）が付いています（回さずに 1080×1920 で書き出してください）`] : []),
    ...(p.sar && !["1:1", "0:1", "N/A"].includes(p.sar) ? [`画素の縦横の比が ${p.sar} です（1:1 にしてください。-vf setsar=1）`] : []),
    // 映像は1本だけ（確かめた映像と、AI に見せる映像を同じにするため。PR #532 の ai-review の指摘）
    ...((p.videos ?? 1) > 1 ? [`映像が${p.videos}本入っています（1本にしてください）`] : []),
    ...(bytes > ROUTINE_VIDEO_BYTES_MAX ? [`大きさが${(bytes / 1e6).toFixed(1)}MBで、${ROUTINE_VIDEO_BYTES_MAX / 1e6}MBを超えています`] : []),
    ...(!p.video ? ["映像が入っていません"] : p.video !== "h264" ? [`映像の形式が ${p.video} です（h264 にしてください。-c:v libx264 -pix_fmt yuv420p）`] : []),
    ...(p.width !== ROUTINE_VIDEO_W || p.height !== ROUTINE_VIDEO_H ? [`大きさが ${p.width}×${p.height} です（${ROUTINE_VIDEO_W}×${ROUTINE_VIDEO_H} にしてください）`] : []),
    ...(p.duration > ROUTINE_VIDEO_SECONDS_MAX + 0.05 ? [`長さが${p.duration.toFixed(1)}秒で、${ROUTINE_VIDEO_SECONDS_MAX}秒を超えています`] : []),
    ...(p.duration < ROUTINE_VIDEO_SECONDS_MIN ? [`長さが${p.duration.toFixed(1)}秒で、短すぎます（${ROUTINE_VIDEO_SECONDS_MIN}秒以上）`] : []),
    ...(p.audio ? ["音が入っています（-an で外してください）"] : []),
  ];
}

// 動画の最初・途中・最後のコマ（AI の確かめと、最後の画面の保存に使う）
export async function videoShots(file: string, duration: number): Promise<Buffer[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rvideo-"));
  try {
    // ffmpeg が最後まで正しく終わり、JPEG ができたときだけ、そのコマを使う（途中で失敗したときの書きかけのコマを使わない。PR #532 の ai-review の指摘）
    const grab = async (args: string[], f: string, timeoutMs: number): Promise<Buffer | null> => {
      fs.rmSync(f, { force: true });
      try {
        await ffmpeg([...args, "-q:v", "3", f], timeoutMs);
      } catch {
        fs.rmSync(f, { force: true });
        return null;
      }
      return fs.existsSync(f) ? fs.readFileSync(f) : null;
    };
    // 最初のコマは、動画の先頭のコマ（1コマ目から遊んでいる画面かを見るため）。映像は1本目を名指しする
    const first = await grab(["-i", file, "-map", "0:v:0", "-frames:v", "1"], path.join(dir, "s0.jpg"), 30_000);
    if (!first) throw new Error("最初のコマを取り出せませんでした");
    // 途中のコマは、真ん中の時刻に見えているコマ（その時刻までに始まった最後のコマ。真ん中の時刻のあとに新しいコマがない動画でも取れる。PR #532 の ai-review の指摘）
    const mid = await grab(["-i", file, "-map", "0:v:0", "-t", (duration / 2 + 0.001).toFixed(3), "-update", "1"], path.join(dir, "s1.jpg"), 60_000);
    if (!mid) throw new Error("途中のコマを取り出せませんでした");
    // 最後のコマは、終わりの1秒を読んで、読めた最後のコマ。終わりの1秒に新しいコマがない（最後の画面が長く止まっている）動画は、先頭から読み直す
    const last = (await grab(["-sseof", "-1", "-i", file, "-map", "0:v:0", "-update", "1"], path.join(dir, "last.jpg"), 30_000))
      ?? (await grab(["-i", file, "-map", "0:v:0", "-update", "1"], path.join(dir, "last.jpg"), 60_000));
    if (!last) throw new Error("最後のコマを取り出せませんでした");
    return [first, mid, last];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ルーティンが動画に添える説明。hook: 上の帯の一言 / caption: 投稿文の案 / steps・seed: 録った台本 / edit: 編集でしたこと（切る・並べ替える など）
export type RoutineVideoMeta = { version: number; toolHash: string; script: PlayScript; edit: string };
export const ROUTINE_CAPTION_MAX = 200;
// 添えた説明を読む（合わなければ理由の文を返す）。台本は録った長さ（ROUTINE_RAW_LIMITS）までを受け付ける
// 台本・一言・種は、手元で録ったものと同じでなければならない（切ったり落としたりして別の台本にしない）。編集のメモも要る（録画と編集を、あとで追えるように。PR #532 の ai-review の指摘）
export function parseRoutineVideoMeta(v: unknown): RoutineVideoMeta | string {
  if (typeof v !== "object" || v === null) return "meta が JSON のオブジェクトではありません";
  const o = v as Record<string, unknown>;
  if (!Number.isInteger(o.version)) return "meta.version（録る前に ?file=status で控えた project.lpVersion）がありません";
  if (typeof o.toolHash !== "string" || !/^[0-9a-f]{64}$/.test(o.toolHash)) return "meta.toolHash（録る前に ?file=status で控えた project.toolHash）がありません";
  if (typeof o.hook !== "string" || !o.hook.trim()) return `meta.hook（上の帯の一言。${PLAY_HOOK_MAX}文字まで）がありません`;
  // 種は必ず書く（録り直しに要る。既定の1で録ったときも1と書く。PR #532 の ai-review の指摘）
  if (o.seed === undefined) return "meta.seed（録ったときの乱数の種。既定で録ったときは 1）がありません";
  const given = parseGivenPlay({ steps: o.steps, hook: o.hook, ...(o.seed !== undefined ? { seed: o.seed } : {}) }, ROUTINE_RAW_LIMITS);
  if (typeof given === "string") return `meta の台本: ${given}`;
  if (typeof o.caption !== "string" || !o.caption.trim()) return "meta.caption（投稿文の案）がありません";
  if (o.caption.trim().length > ROUTINE_CAPTION_MAX) return `meta.caption（投稿文の案）は${ROUTINE_CAPTION_MAX}文字までです`;
  if (typeof o.edit !== "string" || !o.edit.trim()) return "meta.edit（編集でしたこと。何秒から何秒を頭に置いた など）がありません";
  if (o.edit.trim().length > ROUTINE_EDIT_MAX) return `meta.edit は${ROUTINE_EDIT_MAX}文字までです`;
  const script = parsePlayScript({ hook: given.hook, caption: o.caption, steps: given.steps, ...(given.seed !== undefined ? { seed: given.seed } : {}) }, ROUTINE_RAW_LIMITS);
  if (!script) return "meta.caption（投稿文の案）が、作る人向けのタグを外すと空になります";
  return { version: o.version as number, toolHash: o.toolHash, script, edit: o.edit.trim() };
}
// 今の版のツールで録った動画か（版と HTML のハッシュ）
export function matchesCurrentTool(projectId: number, meta: Pick<RoutineVideoMeta, "version" | "toolHash">): boolean {
  const p = getProject(projectId);
  const html = p?.lp ? (JSON.parse(p.lp) as Lp).tool?.html : undefined;
  return !!html && meta.version === p!.lp_version && meta.toolHash === toolHashOf(html);
}

export type RoutineVideoDeps = { probe: typeof probeVideo; shots: typeof videoShots; check: typeof checkPlay };
// 受け取った動画を確かめて入れる。形が合わなければ problems を返して入れない。入れたら、AI の3コマの確かめの結果を返す
// stale: 確かめている間に、版が変わった（入れない）
export async function acceptRoutineVideo(p: ProjectRow, body: Buffer, meta: RoutineVideoMeta, deps: Partial<RoutineVideoDeps> = {}): Promise<{ problems: string[] } | { stale: true } | { id: number; check: PlayCheck; usable: boolean }> {
  const { probe, shots, check } = { probe: probeVideo, shots: videoShots, check: checkPlay, ...deps };
  const file = `play-${p.id}-${Date.now()}${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}.mp4`;
  const video = playVideoPath(file)!;
  let saved = false;
  try {
    fs.writeFileSync(video, body);
    let info: VideoProbe;
    try {
      info = await probe(video);
    } catch (e) {
      return { problems: [`動画として読めません（${(e instanceof Error ? e.message : String(e)).slice(0, 120)}）`] };
    }
    const problems = videoProblems(info, body.length);
    if (problems.length) return { problems };
    let pics: Buffer[];
    try {
      pics = await shots(video, info.duration);
    } catch (e) {
      return { problems: [`コマを取り出せません（${(e instanceof Error ? e.message : String(e)).slice(0, 120)}）`] };
    }
    fs.writeFileSync(playShotPath(file)!, pics.at(-1)!);
    const result = await check(p, meta.script, pics);
    // AI がコマを見ていない（キーがない など）動画は、確かめを通ったとはしない（使わない。PR #532 の ai-review の指摘）
    const usable = result.ok && !result.skipped;
    // 確かめている間に版が変わっていたら入れない。版の確かめと書き込みは、ひとまとめにする（PR #532 の ai-review の指摘）
    const id = db().transaction(() => {
      if (!matchesCurrentTool(p.id, meta)) return null;
      return Number(db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok, source, tool_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'routine', ?)")
        .run(p.id, meta.version, file, meta.script.hook, meta.script.caption, JSON.stringify({ ...meta.script, edit: meta.edit }), JSON.stringify(result), usable ? 1 : 0, meta.toolHash).lastInsertRowid);
    })();
    if (id === null) return { stale: true };
    saved = true;
    if (usable) void import("./playCard").then((m) => m.syncPlayCard(p.id)).catch(() => undefined);
    logEvent(p.id, "ai", "play-video", `ツールを作ったルーティンが撮って編集した、遊ぶ様子の動画を入れました（第${meta.version}版・${info.duration.toFixed(1)}秒。「${meta.script.hook}」${usable ? "。新作の初投稿に使います" : result.skipped ? `。AI のコマの確かめを飛ばしたため使いません（${result.skipped}）` : `。確かめで残った問題があるため使いません: ${result.issues.join(" / ").slice(0, 200)}`}）`);
    return { id, check: result, usable };
  } finally {
    if (!saved) for (const f of [video, playShotPath(file)!]) fs.rmSync(f, { force: true });
  }
}
