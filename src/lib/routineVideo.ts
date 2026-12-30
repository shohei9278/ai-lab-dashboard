import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, type ProjectRow } from "./db";
import { getProject, logEvent, type Lp } from "./loop";
import { PLAY_HOOK_MAX, ROUTINE_EDIT_SECONDS_MAX, checkPlay, ffmpeg, parseGivenPlay, parsePlayScript, playShotPath, playVideoPath, type PlayCheck, type PlayLimits, type PlayScript } from "./playVideo";

// 新作の初投稿の動画を、ツールを作ったルーティンが手元で録って編集し、入れる（段2。docs/design-routine-video.md。12/24 に運営者が始めると決めた）
// - ルーティンは、ツールを入れてチェックを通ったあと（?file=status に publish が出たあと）、scripts/play-record.mts で長めに録り、
//   自分の目でコマを見て撮り直し、山場を頭に置くよう ffmpeg で編集して、POST /api/tool-jobs/<番号>/video で入れる
// - ここでは、受け取った動画が今の動画と同じ形か（縦 1080×1920・20秒まで・音なし・9MB まで）を確かめ、
//   今の AI の3コマの確かめ（checkPlay）も通して、play_videos に source = 'routine' で入れる。新作の初投稿は、こちらを先に使う

export const ROUTINE_VIDEO_SECONDS_MAX = ROUTINE_EDIT_SECONDS_MAX;
export const ROUTINE_VIDEO_SECONDS_MIN = 2;
// 大きさの上限。設計では 30MB としたが、ダッシュボードの入口の見張り（src/proxy.ts）を通る本文は、Next.js の既定で 10MB までのため、9MB にした
// （上限を上げると、合言葉の要らない入口にも大きな本文が届くようになるため、変えない）。20秒の 1080×1920 は、-crf 23 でふつう 3〜8MB に収まる
export const ROUTINE_VIDEO_BYTES_MAX = 9_000_000;
export const ROUTINE_VIDEO_W = 1080;
// 長さを比べるときに許す丸めの幅（秒）
const DURATION_EPS = 1e-5;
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
// pix: 画素の形式（yuv420p 以外の 10ビット・4:4:4 などは、投稿先や一部のブラウザで再生できないことがある）
// frames: 実際に表示するコマの時刻（mp4 の編集の区切りを読み方が反映したあとの、デコードしたコマ。映らないデコード用のコマ・先頭の空の区間は入らない）
// duration: 実際に表示する長さ（先頭の表示のコマから、最後のコマが終わるまで。コマが読めなければ入れ物の長さ）
export type VideoProbe = { width: number; height: number; duration: number; video: string | null; audio: boolean; format: string; brand?: string; videos?: number; rotation?: number; sar?: string; pix?: string; frames?: number[]; start?: number };
// mp4 として受け付ける入れ物の種類の印（mov の "qt" は受け付けない。PR #532 の ai-review の指摘）
const MP4_BRANDS = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash"]);

function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return runWithErr(cmd, args, timeoutMs).then((r) => r.out);
}
// 終わりのコードが0でも、標準エラーに出たこと（デコードのエラーなど）も返す
function runWithErr(cmd: string, args: string[], timeoutMs = 30_000): Promise<{ out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd} が時間内に終わりませんでした`)); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve({ out, err }); else reject(new Error(err.slice(0, 200) || `${cmd} が失敗しました（${code}）`)); });
  });
}

// 動画の形を読む（ffprobe）。読めなければ例外
export async function probeVideo(file: string): Promise<VideoProbe> {
  // 読む形式は mp4 系（mov の読み方）だけにする（受け付けない形式を、その形式の読み方で解析しない。PR #532 の ai-review の指摘）。mov は major_brand で断る
  const out = await run("ffprobe", ["-v", "error", "-f", "mov", "-show_entries", "stream=codec_type,codec_name,width,height,sample_aspect_ratio,pix_fmt:stream_tags=rotate:stream_side_data=rotation:format=duration,format_name:format_tags=major_brand", "-of", "json", file]);
  const j = JSON.parse(out) as { streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; sample_aspect_ratio?: string; pix_fmt?: string; tags?: { rotate?: string }; side_data_list?: { rotation?: number | string }[] }[]; format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } } };
  const vs = (j.streams ?? []).filter((s) => s.codec_type === "video");
  const v = vs[0];
  const rotation = Number(v?.side_data_list?.find((x) => x.rotation !== undefined)?.rotation ?? v?.tags?.rotate ?? 0) || 0;
  return { width: v?.width ?? 0, height: v?.height ?? 0, duration: Number(j.format?.duration) || 0, video: v?.codec_name ?? null, audio: (j.streams ?? []).some((s) => s.codec_type === "audio"), format: j.format?.format_name ?? "", brand: (j.format?.tags?.major_brand ?? "").trim(), videos: vs.length, rotation, sar: v?.sample_aspect_ratio ?? "", pix: v?.pix_fmt ?? "" };
}

// 実際に表示するコマを読む（デコードする。mp4 の編集の区切りを反映したあとのコマ。映らないデコード用のコマ・先頭の空の区間は入らない）
// times: 表示の時刻 / shown: 先頭のコマから最後のコマが終わるまでの長さ（丸めない。最後のコマの長さを読めなければ null）/ odd: 途中で形が変わるコマ
export async function probeFrames(file: string): Promise<{ times: number[]; shown: number | null; start: number; odd: string[] }> {
  type F = { pts_time?: string; duration_time?: string; pkt_duration_time?: string; width?: number; height?: number; pix_fmt?: string; sample_aspect_ratio?: string };
  const { out, err } = await runWithErr("ffprobe", ["-v", "error", "-f", "mov", "-select_streams", "v:0", "-show_entries", "frame=pts_time,duration_time,pkt_duration_time,width,height,pix_fmt,sample_aspect_ratio:format=start_time", "-of", "json", file], 60_000);
  const j = JSON.parse(out) as { frames?: F[]; format?: { start_time?: string } };
  const fr = (j.frames ?? []).filter((f) => f.pts_time !== undefined && Number.isFinite(Number(f.pts_time))).sort((x, y) => Number(x.pts_time) - Number(y.pts_time));
  const times = fr.map((f) => Number(f.pts_time));
  // 最後のコマの長さは、新しい duration_time か、古い pkt_duration_time（ffprobe の版で名前が違う）。どちらもなければ、0秒で補わずに「読めない」とする（PR #532 の ai-review の指摘）
  const last = fr.at(-1);
  const lastDur = last ? Number(last.duration_time ?? last.pkt_duration_time) : NaN;
  const shown = times.length && Number.isFinite(lastDur) && lastDur > 0 ? times.at(-1)! + lastDur - times[0] : null;
  // 途中で大きさ・画素の形式・画素の比が変わるコマ（つないだ素材の設定が違う など。PR #532 の ai-review の指摘）
  const bad = fr.find((f) => f.width !== ROUTINE_VIDEO_W || f.height !== ROUTINE_VIDEO_H || (f.pix_fmt !== undefined && f.pix_fmt !== "yuv420p") || (f.sample_aspect_ratio !== undefined && !["1:1", "0:1", "N/A"].includes(f.sample_aspect_ratio)));
  // 読み取りのエラー（壊れたコマ）が出たら断る。終わりのコードが0でも、読めたコマだけで通さない（PR #532 の ai-review の指摘）
  const broken = err.trim() ? [`読めないコマがあります（${err.trim().split("\n")[0].slice(0, 120)}）。書き出し直してください`] : [];
  const odd = [...broken, ...(bad ? [`${Number(bad.pts_time).toFixed(2)}秒のコマが ${bad.width}×${bad.height}・${bad.pix_fmt ?? "?"}・画素の比 ${bad.sample_aspect_ratio ?? "?"} です（すべてのコマを 1080×1920・yuv420p・1:1 にしてください）`] : [])];
  return { times, shown, start: Number(j.format?.start_time) || 0, odd };
}

// 入れられる形か（入口と手元の --check で共通）。見出しの情報だけで分かる不備を先に見て、通ったものだけコマを読む（読む手間を、断る動画にかけない。PR #532 の ai-review の指摘）
// 長さは、実際に表示する長さ（丸めない）で比べる
export async function inspectVideo(file: string, bytes: number): Promise<{ problems: string[]; info: VideoProbe }> {
  const head = await probeVideo(file);
  const pre = videoProblems({ ...head, duration: ROUTINE_VIDEO_SECONDS_MIN }, bytes);
  if (pre.length) return { problems: pre, info: head };
  const f = await probeFrames(file);
  if (f.shown === null) return { problems: ["最後のコマの長さを読めません（書き出し直してください）"], info: head };
  const info: VideoProbe = { ...head, duration: f.shown, frames: f.times, start: f.start };
  return { problems: [...videoProblems(info, bytes), ...f.odd], info };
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
    ...(p.pix !== undefined && p.pix !== "yuv420p" ? [`画素の形式が ${p.pix || "不明"} です（yuv420p にしてください。-pix_fmt yuv420p）`] : []),
    // 20秒ちょうどまで（1コマでも超えたら断る。PR #532 の ai-review の指摘）
    // ffprobe の時刻は小数6桁に丸められるので、その幅（10マイクロ秒）だけ許す（20秒ちょうどの動画を、丸めで断らないように。PR #532 の ai-review の指摘）
    ...(p.duration > ROUTINE_VIDEO_SECONDS_MAX + DURATION_EPS ? [`長さが${p.duration.toFixed(1)}秒で、${ROUTINE_VIDEO_SECONDS_MAX}秒を超えています`] : []),
    ...(p.duration < ROUTINE_VIDEO_SECONDS_MIN - DURATION_EPS ? [`長さが${p.duration.toFixed(1)}秒で、短すぎます（${ROUTINE_VIDEO_SECONDS_MIN}秒以上）`] : []),
    ...(p.audio ? ["音が入っています（-an で外してください）"] : []),
  ];
}

// 動画の最初・途中・最後のコマ（AI の確かめと、最後の画面の保存に使う）
export async function videoShots(file: string, info: Pick<VideoProbe, "duration" | "frames" | "start">): Promise<Buffer[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rvideo-"));
  try {
    // 実際に表示するコマの時刻から、先頭・真ん中の時刻に見えているコマ（その時刻までに始まった最後のコマ）・最後のコマの3枚だけを書き出す
    // （真ん中の時刻のあとに新しいコマがない動画・最後の画面が長く止まっている動画でも取れる。前半の全部のコマを書き出さない。PR #532 の ai-review の指摘）
    // -ss は動画の開始の時刻からの位置なので、コマの時刻から開始の時刻を引いて渡す（開始が0でない mp4 でずれないように）
    const times = info.frames ?? [];
    const start = info.start ?? 0;
    const duration = info.duration;
    if (!times.length) throw new Error("コマの時刻を読めませんでした");
    const atOrBefore = (t: number) => times.filter((x) => x <= t + 1e-6).at(-1) ?? times[0];
    const picks = [times[0], atOrBefore(times[0] + duration / 2), times.at(-1)!];
    const shots: Buffer[] = [];
    for (const [i, t] of picks.entries()) {
      const f = path.join(dir, `s${i}.jpg`);
      // ffmpeg が最後まで正しく終わり、JPEG ができたときだけ使う（途中で失敗したときの書きかけのコマを使わない）
      try {
        await ffmpeg(["-f", "mov", "-ss", Math.max(0, t - start).toFixed(6), "-i", file, "-map", "0:v:0", "-frames:v", "1", "-q:v", "3", f], 30_000);
      } catch (e) {
        throw new Error(`${["最初", "途中", "最後"][i]}のコマを取り出せませんでした（${(e instanceof Error ? e.message : String(e)).slice(0, 80)}）`);
      }
      if (!fs.existsSync(f)) throw new Error(`${["最初", "途中", "最後"][i]}のコマを取り出せませんでした`);
      shots.push(fs.readFileSync(f));
    }
    return shots;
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

export type RoutineVideoDeps = { inspect: typeof inspectVideo; shots: typeof videoShots; check: typeof checkPlay };
// 受け取った動画を確かめて入れる。形が合わなければ problems を返して入れない。入れたら、AI の3コマの確かめの結果を返す
// stale: 確かめている間に、版が変わった（入れない）
export async function acceptRoutineVideo(p: ProjectRow, body: Buffer, meta: RoutineVideoMeta, deps: Partial<RoutineVideoDeps> = {}): Promise<{ problems: string[] } | { stale: true } | { id: number; check: PlayCheck; usable: boolean }> {
  const { inspect, shots, check } = { inspect: inspectVideo, shots: videoShots, check: checkPlay, ...deps };
  const file = `play-${p.id}-${Date.now()}${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}.mp4`;
  const video = playVideoPath(file)!;
  let saved = false;
  try {
    fs.writeFileSync(video, body);
    let info: VideoProbe;
    try {
      const r = await inspect(video, body.length);
      if (r.problems.length) return { problems: r.problems };
      info = r.info;
    } catch (e) {
      return { problems: [`動画として読めません（${(e instanceof Error ? e.message : String(e)).slice(0, 120)}）`] };
    }
    let pics: Buffer[];
    try {
      pics = await shots(video, info);
    } catch (e) {
      return { problems: [`コマを取り出せません（${(e instanceof Error ? e.message : String(e)).slice(0, 120)}）`] };
    }
    fs.writeFileSync(playShotPath(file)!, pics.at(-1)!);
    // ルーティンの動画は、オチを頭に置いて編集する決まりなので、最初のコマにオチが映っているかも見る（docs/routine-tool-build.md の 8。12/27 に運営者が決めた）
    const result = await check(p, meta.script, pics, { edited: true });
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
    // 公開を承認したあとに頼んだ動画なら、確かめてもらうよう知らせる（12/30）
    if (usable) void import("./playVideo").then((m) => m.videoReadyNotice(p.id)).catch(() => undefined);
    logEvent(p.id, "ai", "play-video", `ツールを作ったルーティンが撮って編集した、遊ぶ様子の動画を入れました（第${meta.version}版・${info.duration.toFixed(1)}秒。「${meta.script.hook}」${usable ? "。新作の初投稿に使います" : result.skipped ? `。AI のコマの確かめを飛ばしたため使いません（${result.skipped}）` : `。確かめで残った問題があるため使いません: ${result.issues.join(" / ").slice(0, 200)}`}）`);
    return { id, check: result, usable };
  } finally {
    if (!saved) for (const f of [video, playShotPath(file)!]) fs.rmSync(f, { force: true });
  }
}
