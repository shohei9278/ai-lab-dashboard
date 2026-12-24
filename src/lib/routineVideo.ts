import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, type ProjectRow } from "./db";
import { logEvent } from "./loop";
import { checkPlay, ffmpeg, parsePlayScript, playShotPath, playVideoPath, type PlayCheck, type PlayLimits, type PlayScript } from "./playVideo";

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

export type VideoProbe = { width: number; height: number; duration: number; video: string | null; audio: boolean };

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
  const out = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration", "-of", "json", file]);
  const j = JSON.parse(out) as { streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[]; format?: { duration?: string } };
  const v = (j.streams ?? []).find((s) => s.codec_type === "video");
  return { width: v?.width ?? 0, height: v?.height ?? 0, duration: Number(j.format?.duration) || 0, video: v?.codec_name ?? null, audio: (j.streams ?? []).some((s) => s.codec_type === "audio") };
}

// 今の動画と同じ形か（合わない所を文で返す。空なら合っている）
export function videoProblems(p: VideoProbe, bytes: number): string[] {
  return [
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
    const at = [Math.min(0.3, duration / 4), duration / 2];
    const shots: Buffer[] = [];
    for (const [i, t] of at.entries()) {
      const f = path.join(dir, `s${i}.jpg`);
      await ffmpeg(["-ss", t.toFixed(2), "-i", file, "-frames:v", "1", "-q:v", "3", f], 30_000);
      shots.push(fs.readFileSync(f));
    }
    const last = path.join(dir, "last.jpg");
    await ffmpeg(["-sseof", "-0.3", "-i", file, "-frames:v", "1", "-q:v", "3", last], 30_000);
    shots.push(fs.readFileSync(last));
    return shots;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ルーティンが動画に添える説明。hook: 上の帯の一言 / caption: 投稿文の案 / steps・seed: 録った台本 / edit: 編集でしたこと（切る・並べ替える など）
export type RoutineVideoMeta = { version: number; toolHash: string; script: PlayScript; edit: string };
// 添えた説明を読む（合わなければ理由の文を返す）。台本は録った長さ（ROUTINE_RAW_LIMITS）までを受け付ける
export function parseRoutineVideoMeta(v: unknown): RoutineVideoMeta | string {
  if (typeof v !== "object" || v === null) return "meta が JSON のオブジェクトではありません";
  const o = v as Record<string, unknown>;
  if (!Number.isInteger(o.version)) return "meta.version（入れた版の番号。?file=status の project.lpVersion）がありません";
  if (typeof o.toolHash !== "string" || !/^[0-9a-f]{64}$/.test(o.toolHash)) return "meta.toolHash（?file=status の project.toolHash）がありません";
  const script = parsePlayScript({ hook: o.hook, caption: o.caption, steps: o.steps, seed: o.seed }, ROUTINE_RAW_LIMITS);
  if (!script) return "meta の hook（上の帯の一言）・caption（投稿文の案）・steps（録った台本の手順）のどれかが欠けているか、形が違います";
  const edit = typeof o.edit === "string" ? o.edit.trim().slice(0, ROUTINE_EDIT_MAX) : "";
  return { version: o.version as number, toolHash: o.toolHash, script, edit };
}

export type RoutineVideoDeps = { probe: typeof probeVideo; shots: typeof videoShots; check: typeof checkPlay };
// 受け取った動画を確かめて入れる。形が合わなければ problems を返して入れない。入れたら、AI の3コマの確かめの結果を返す
export async function acceptRoutineVideo(p: ProjectRow, body: Buffer, meta: RoutineVideoMeta, deps: Partial<RoutineVideoDeps> = {}): Promise<{ problems: string[] } | { id: number; check: PlayCheck }> {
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
    const pics = await shots(video, info.duration);
    fs.writeFileSync(playShotPath(file)!, pics.at(-1)!);
    const result = await check(p, meta.script, pics);
    const id = Number(db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok, source, tool_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'routine', ?)")
      .run(p.id, meta.version, file, meta.script.hook, meta.script.caption, JSON.stringify({ ...meta.script, edit: meta.edit }), JSON.stringify(result), result.ok ? 1 : 0, meta.toolHash).lastInsertRowid);
    saved = true;
    if (result.ok) void import("./playCard").then((m) => m.syncPlayCard(p.id)).catch(() => undefined);
    logEvent(p.id, "ai", "play-video", `ツールを作ったルーティンが撮って編集した、遊ぶ様子の動画を入れました（第${meta.version}版・${info.duration.toFixed(1)}秒。「${meta.script.hook}」${result.ok ? "。新作の初投稿に使います" : `。確かめで残った問題があるため使いません: ${result.issues.join(" / ").slice(0, 200)}`}）`);
    return { id, check: result };
  } finally {
    if (!saved) for (const f of [video, playShotPath(file)!]) fs.rmSync(f, { force: true });
  }
}
