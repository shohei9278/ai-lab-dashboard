import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { dataDir, db } from "./db";
import { getProject, logEvent } from "./loop";
import { uploadImage } from "./publish";
import {
  TOOL_ASSET_KIND_LABEL, TOOL_ASSET_NOTE_MAX, TOOL_CREDIT_MAX, TOOL_FILES_MAX, TOOL_FILE_BYTES_MAX, TOOL_IMAGES_MAX, TOOL_IMAGES_TOTAL_MAX, TOOL_IMAGE_BYTES_MAX, TOOL_IMAGE_NAME, TOOL_REFS_MAX, TOOL_REF_BYTES_MAX,
  type ToolAssetKind, type ToolFiles, type ToolImages,
} from "../../lp-site/src/lp/content";

// じっくり案件のツールに付ける画像（運営者の依頼。#72 のスノードームを、AIで作った景色の画像で作るため）
// - 人が開発のカードか案件の画面から、名前を付けて入れる
// - 素材（asset）: 公開用の保存領域に置く（ほかのページからの読み込みを許しているので、ツールの canvas・WebGL にも描ける）
//   ツールは window.labAssets.images.名前 で URL を読む。版ごとに、そのときの画像の一覧を残す（入れ直しても、公開済みの版の画像は変わらない）
// - 見本（ref）: 作る側が見て寄せる目標にするだけの画像。公開せず、ダッシュボードのデータの場所に置く。ツールからは読めない
//   12/24 に運営者が決めた（#116 で、見本の写真を素材として入れて「この質感に近づけて」と頼んだが、作る側は画像を一度も見ておらず、描き方が変わらなかった。docs/design-tool-assets-2.md）
// - 作る側（ツールと設計書のルーティン）は、入口（/api/tool-jobs・/api/design-jobs）から、素材も見本も画像そのものを取れる

// source: human = 運営者が入れた / ai = 画像AIで作った（assetImages.ts）/ stock = Poly Haven から取った（stockAssets.ts）。prompt: 画像AIで作ったときの指示文
export type AssetSource = "human" | "ai" | "stock" | "model3d" | "shelf"; // shelf: 案件をまたいで使える棚から写した（assetShelf.ts）
// credit: 入手先と権利の表示（例: Poly Haven・CC0 / 作者名・CC-BY 4.0 / 自作）。紹介ページに出す
export type ToolAsset = { name: string; url: string; type: string; bytes: number; at: string; kind: ToolAssetKind; note: string | null; file: string | null; source: AssetSource; prompt: string | null; credit: string | null };

const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "model/gltf-binary": "glb", "image/vnd.radiance": "hdr", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav" } as const;
type ImageType = "image/png" | "image/jpeg" | "image/webp";
// 3Dモデル（.glb）と HDR の景色（.hdr）。素材としてだけ入れられる（12/25。docs/design-tool-assets-3.md）
// 音（.mp3・.ogg・.wav。録音した効果音。12/30 に足した。docs/design-tool-assets-motion-sound.md）も、同じくファイルとして読む
type AudioType = "audio/mpeg" | "audio/ogg" | "audio/wav";
type FileType = "model/gltf-binary" | "image/vnd.radiance" | AudioType;
export const isAudioType = (t: string): t is AudioType => t === "audio/mpeg" || t === "audio/ogg" || t === "audio/wav";
export const isFileType = (t: string): t is FileType => t === "model/gltf-binary" || t === "image/vnd.radiance" || isAudioType(t);
// 画面・理由の文で使う、ファイルの素材の呼び名
export const FILE_ASSET_LABEL = "3Dモデル・HDR・音";
export type AssetType = ImageType | FileType;

// 中身の先頭のバイトから、画像の種類を決める（名前や申告された種類は信じない）
export function sniffImage(b: Buffer): ImageType | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

// 中身の先頭から、画像・3Dモデル・HDR・音のどれかを決める
export function sniffAsset(b: Buffer): AssetType | null {
  const img = sniffImage(b);
  if (img) return img;
  if (b.length >= 20 && b.subarray(0, 4).toString("latin1") === "glTF") return "model/gltf-binary";
  const head = b.subarray(0, 12).toString("latin1");
  if (head.startsWith("#?RADIANCE") || head.startsWith("#?RGBE")) return "image/vnd.radiance";
  if (head.startsWith("OggS")) return "audio/ogg";
  if (b.length >= 12 && head.startsWith("RIFF") && head.slice(8, 12) === "WAVE") return "audio/wav";
  if (head.startsWith("ID3") || isMp3Frame(b, 0)) return "audio/mpeg";
  return null;
}

// MP3 の区切り（フレーム）の頭か（同期の11ビット・MPEG の版・レイヤー III・ビットレートと周波数が決まりの範囲）
function isMp3Frame(b: Buffer, at: number): boolean {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return false;
  const ver = (b[at + 1] >> 3) & 3, layer = (b[at + 1] >> 1) & 3, rate = b[at + 2] >> 4, freq = (b[at + 2] >> 2) & 3;
  return ver !== 1 && layer === 1 && rate !== 0 && rate !== 15 && freq !== 3;
}

// WAV の拡張形式の SubFormat（GUID）のうち、形式の番号（先頭2バイト）より後ろ。PCM・小数で同じ
const WAV_GUID_TAIL = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);
// MP3 の区切り（レイヤー III）の長さ（バイト）。isMp3Frame で確かめた頭にだけ使う
const MP3_KBPS = { v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const MP3_HZ = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] } as Record<number, number[]>;
function mp3FrameLength(b: Buffer, at: number): number {
  const ver = (b[at + 1] >> 3) & 3, rate = b[at + 2] >> 4, freq = (b[at + 2] >> 2) & 3, pad = (b[at + 2] >> 1) & 1;
  const kbps = (ver === 3 ? MP3_KBPS.v1 : MP3_KBPS.v2)[rate], hz = MP3_HZ[ver][freq];
  return Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / hz) + pad;
}

// 音の中身が、ブラウザで読めそうか（decodeAudioData に渡す前の、形の確かめ）。読めなければ理由
export function audioProblem(b: Buffer, type: AudioType): string | null {
  if (b.length < 64) return "音のファイルが短すぎます（中身がほとんどありません）";
  if (type === "audio/ogg") {
    // 最初のページの区切りの表から、最初の包み（パケット）の長さを出し、その先頭が Vorbis か Opus の見出しであること
    if (b.length < 28 || b[4] !== 0) return "Ogg の見出しが読めません";
    const segs = b[26], start = 27 + segs;
    if (!segs || start > b.length) return "Ogg の最初のページが途中で切れています";
    let len = 0;
    for (let i = 0; i < segs; i++) { len += b[27 + i]; if (b[27 + i] < 255) break; }
    if (start + len > b.length) return "Ogg の最初の包みが途中で切れています";
    const pk = b.subarray(start, start + len);
    const vorbis = pk.length >= 30 && pk[0] === 1 && pk.subarray(1, 7).toString("latin1") === "vorbis";
    const opus = pk.length >= 19 && pk.subarray(0, 8).toString("latin1") === "OpusHead";
    return vorbis || opus ? null : "Ogg の中身が Vorbis・Opus の音ではありません";
  }
  if (type === "audio/wav") {
    // RIFF の区切りを順に読み、fmt（PCM か小数の形式）と data があること
    let at = 12, fmt = false, data = false;
    while (at + 8 <= b.length) {
      const id = b.subarray(at, at + 4).toString("latin1"), len = b.readUInt32LE(at + 4);
      if (id === "fmt ") {
        if (len < 16 || at + 8 + 16 > b.length) return "WAV の形式（fmt）が読めません";
        const f = b.readUInt16LE(at + 8);
        if (f !== 1 && f !== 3 && f !== 0xfffe) return "WAV の形式が、PCM・小数（float）ではありません（圧縮した WAV は読めないことがあります）";
        // 拡張形式（0xfffe）は、拡張部の SubFormat（GUID）で PCM か小数かを見る（PR の手元のレビューの指摘）
        if (f === 0xfffe) {
          if (len < 40 || at + 8 + 40 > b.length) return "WAV の拡張形式の見出しが途中で切れています";
          const sub = b.readUInt16LE(at + 8 + 24), rest = b.subarray(at + 8 + 26, at + 8 + 40);
          if ((sub !== 1 && sub !== 3) || !rest.equals(WAV_GUID_TAIL)) return "WAV の形式が、PCM・小数（float）ではありません（圧縮した WAV は読めないことがあります）";
        }
        fmt = true;
      } else if (id === "data") {
        // 音の中身があり、書かれた長さがファイルに収まること（空・途中で切れた WAV は読めない。PR の手元のレビューの指摘）
        if (len === 0) return "WAV の音（data）が空です";
        if (at + 8 + len > b.length) return "WAV の音（data）が途中で切れています";
        data = true; break;
      }
      at += 8 + len + (len % 2);
    }
    return fmt && data ? null : "WAV の中に、形式（fmt）か音（data）の区切りがありません";
  }
  // MP3: ID3 の見出しがあれば、その後ろがフレームの頭であること
  let at = 0;
  if (b.subarray(0, 3).toString("latin1") === "ID3") {
    if (b.length < 10) return "MP3 の見出し（ID3）が途中で切れています";
    at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0);
    // 見出しのあとに空きを入れる書き出しもあるので、少し先まで探す
    const end = Math.min(b.length - 4, at + 4096);
    while (at <= end && !isMp3Frame(b, at)) at++;
  }
  if (!isMp3Frame(b, at)) return "MP3 の音の区切り（フレーム）が見つかりません";
  // 最初の区切りが、まるごとファイルに収まること（PR の手元のレビューの指摘）
  return at + mp3FrameLength(b, at) <= b.length ? null : "MP3 の最初の区切り（フレーム）が途中で切れています";
}

// ファイルの素材（3Dモデル・HDR・音）の中身の確かめ。読めなければ理由
export function fileProblem(b: Buffer, type: FileType): string | null {
  return type === "model/gltf-binary" ? glbProblem(b) : type === "image/vnd.radiance" ? hdrProblem(b) : audioProblem(b, type);
}

// GLB の中身が、ツールで読めるか（版2・1つのファイルの中に全部が入っている）。読めなければ理由
// 外のファイル（.bin・テクスチャの画像）を指す GLB は、枠の中から取りに行けないので断る。WebAssembly が要る圧縮（Draco・Meshopt・KTX2）も断る
export function glbProblem(b: Buffer): string | null {
  if (b.length < 20 || b.subarray(0, 4).toString("latin1") !== "glTF") return "GLB（glTF のバイナリ）として読めません";
  if (b.readUInt32LE(4) !== 2) return "glTF の版2の GLB にしてください";
  if (b.readUInt32LE(8) !== b.length) return "GLB の長さが中身と合いません（途中で切れているかもしれません）";
  // 中の区切り（JSON と BIN）を順に読み、それぞれが全体の中に収まっているかを確かめる（PR #535 の ai-review の指摘）
  const chunks: { type: number; start: number; len: number }[] = [];
  for (let at = 12; at < b.length;) {
    if (at + 8 > b.length) return "GLB の区切りが途中で切れています";
    const len = b.readUInt32LE(at), type = b.readUInt32LE(at + 4);
    if (at + 8 + len > b.length) return "GLB の区切りの長さが中身と合いません";
    chunks.push({ type, start: at + 8, len });
    at += 8 + len;
  }
  const json = chunks[0];
  if (!json || json.type !== 0x4e4f534a) return "GLB の最初の部分（JSON）が読めません";
  let v: unknown;
  try { v = JSON.parse(b.subarray(json.start, json.start + json.len).toString("utf8")); } catch { return "GLB の最初の部分（JSON）が読めません"; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return "GLB の最初の部分（JSON）の形が違います";
  const j = v as Record<string, unknown>;
  const asset = j.asset as Record<string, unknown> | undefined;
  if (!asset || typeof asset !== "object" || typeof asset.version !== "string" || !asset.version.startsWith("2.")) return "glTF の版2の GLB にしてください";
  const list = (k: string): Record<string, unknown>[] | null => {
    const x = j[k];
    if (x === undefined) return [];
    return Array.isArray(x) && x.every((y) => y && typeof y === "object" && !Array.isArray(y)) ? (x as Record<string, unknown>[]) : null;
  };
  const buffers = list("buffers"), images = list("images");
  if (!buffers || !images) return "GLB の中の buffers・images の形が違います";
  // 外のファイルを指すもの（.bin・テクスチャの画像の URL）は断る。中に data: で埋め込んだものは、1つのファイルで完結しているので受け付ける（PR #535 の ai-review の指摘）
  // base64 は、ブラウザが読める形（4文字ずつ・= は最後の2つまで）だけを受け付ける（PR #536 の ai-review の指摘）
  const B64 = "((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)";
  const DATA_BUF = new RegExp(`^data:application/(?:octet-stream|gltf-buffer);base64,${B64}$`);
  const DATA_IMG = new RegExp(`^data:image/(?:png|jpeg|webp);base64,${B64}$`);
  if (buffers.some((x) => x.uri !== undefined && !(typeof x.uri === "string" && DATA_BUF.test(x.uri))) || images.some((x) => x.uri !== undefined && !(typeof x.uri === "string" && DATA_IMG.test(x.uri) && x.uri.length > 30))) return "外のファイル（.bin・テクスチャの画像）を指しているか、埋め込んだ中身が読めない形です。すべてを1つの .glb に入れて書き出してください";
  // 埋め込んだテクスチャの画像は、中身の形式が書かれた形式（PNG・JPEG・WebP）と同じこと（PR #536 の ai-review の指摘）
  for (const x of images) {
    if (typeof x.uri !== "string") continue;
    const mm = x.uri.match(/^data:(image\/(?:png|jpeg|webp));base64,(.*)$/);
    if (!mm || sniffImage(Buffer.from(mm[2], "base64")) !== mm[1]) return "GLB の中に埋め込んだテクスチャの画像の中身が、書かれた形式（PNG・JPEG・WebP）と違います";
  }
  // テクスチャの画像は、埋め込み（uri）か区切り（bufferView）のどちらか一方だけ（両方あると、読み込みの部品は区切りを読む。PR #536 の ai-review の指摘）
  if (images.some((x) => x.uri !== undefined && x.bufferView !== undefined)) return "GLB の中のテクスチャの画像に、埋め込みと区切りの両方が書かれています（どちらか一方にしてください）";
  // データ（buffers）の長さ: uri のないものは BIN の区切り（GLB では最初の1つだけ）、data: のものは埋め込んだ中身に収まること
  const bin = chunks.find((c) => c.type === 0x004e4942);
  const sizes: number[] = [];
  for (const [k, x] of buffers.entries()) {
    const need = x.byteLength;
    if (typeof need !== "number" || !Number.isInteger(need) || need < 0) return "GLB の中のデータ（buffers）の長さが読めません";
    if (x.uri === undefined) {
      if (k !== 0) return "GLB の中のデータ（buffers）のうち、BIN を使えるのは最初の1つだけです";
      if (!bin || need > bin.len) return "GLB の中のデータ（BIN）が足りません（書き出しのときに欠けたかもしれません）";
    } else {
      const have = Buffer.from((x.uri as string).match(DATA_BUF)![1], "base64").length;
      if (need > have) return "GLB の中に埋め込んだデータが、書かれた長さより短いです";
    }
    sizes.push(need);
  }
  // データの区切り（bufferViews）が、指すデータの範囲に収まること（はみ出すと、読み込むときに失敗する。PR #535 の ai-review の指摘）
  const views = list("bufferViews");
  if (!views) return "GLB の中の bufferViews の形が違います";
  for (const v of views) {
    const bi = v.buffer, off = v.byteOffset ?? 0, len = v.byteLength;
    if (typeof bi !== "number" || !Number.isInteger(bi) || bi < 0 || bi >= sizes.length) return "GLB の中の bufferViews が、ないデータを指しています";
    if (typeof off !== "number" || !Number.isInteger(off) || off < 0 || typeof len !== "number" || !Number.isInteger(len) || len < 1) return "GLB の中の bufferViews の位置・長さが読めません";
    if (off + len > sizes[bi]) return "GLB の中の bufferViews が、データの範囲をはみ出しています（書き出しのときに壊れたかもしれません）";
  }
  if (images.some((x) => x.uri === undefined && !(typeof x.bufferView === "number" && Number.isInteger(x.bufferView) && x.bufferView >= 0 && x.bufferView < views.length))) return "GLB の中のテクスチャの画像が、ない区切りを指しています";
  const names = [...(Array.isArray(j.extensionsRequired) ? j.extensionsRequired : []), ...(Array.isArray(j.extensionsUsed) ? j.extensionsUsed : [])].filter((x): x is string => typeof x === "string");
  const bad = names.filter((x) => /draco|meshopt|ktx|basisu/i.test(x));
  if (bad.length) return `圧縮（${[...new Set(bad)].join("・")}）は使えません（枠の中で WebAssembly を動かせないため）。圧縮なしで書き出してください`;
  return null;
}

// HDR（Radiance）の中身が、ツールで読めるか（見出し・形式・大きさの行・宣言した画素を読み切れるか）。読めなければ理由（PR #535 の ai-review の指摘）
export function hdrProblem(b: Buffer): string | null {
  const head = b.subarray(0, Math.min(b.length, 4096)).toString("latin1");
  if (!head.startsWith("#?RADIANCE") && !head.startsWith("#?RGBE")) return "HDR（Radiance）として読めません";
  // 見出しを1行ずつ読む（改行は LF でも CRLF でもよい。読み込みの部品と同じく、行末の CR は空白として扱う。PR #536 の ai-review の指摘）
  let at = 0;
  const nextLine = (): string | null => {
    const nl = head.indexOf("\n", at);
    if (nl < 0) return null;
    const line = head.slice(at, nl).replace(/\r$/, "");
    at = nl + 1;
    return line;
  };
  let format = false;
  for (let line = nextLine(); ; line = nextLine()) {
    if (line === null) return "HDR の見出しの終わりが見つかりません";
    if (line.trim() === "") break;
    // 形式は RGBE だけ（読み込みの部品は、画素を RGBE として読むので、XYZE などは色が変わる。PR #536 の ai-review の指摘）
    if (/^\s*FORMAT=/.test(line)) format = /^\s*FORMAT=32-bit_rle_rgbe\s*$/.test(line);
  }
  if (!format) return "HDR の形式が FORMAT=32-bit_rle_rgbe ではありません";
  // 大きさの行（-Y 高さ +X 幅）は、改行で終わっていること。画素はその改行の直後から数える。区切りの空白は、読み込みの部品と同じく、いくつでもよい
  const dims = nextLine();
  if (dims === null) return "HDR の大きさの行（-Y 高さ +X 幅）が読めません";
  const m = dims.match(/^\s*-Y\s+(\d+)\s+\+X\s+(\d+)\s*$/);
  if (!m) return "HDR の大きさの行（-Y 高さ +X 幅）が読めません";
  const h = Number(m[1]), w = Number(m[2]);
  if (!h || !w || h * w > 40_000_000) return "HDR の大きさがおかしいです";
  const px = b.subarray(at);
  // 読み方は、読み込みの部品と同じく、最初の4バイトで1回だけ決める（幅 8〜32767 で 2,2,幅 で始まれば、全部の行が行ごとの圧縮。そうでなければ全部ふつうの並び。PR #536 の ai-review の指摘）
  const rle = w >= 8 && w <= 0x7fff && px.length >= 4 && px[0] === 2 && px[1] === 2 && !(px[2] & 0x80);
  if (!rle) return px.length >= w * h * 4 ? null : "HDR の画素が途中で切れています";
  let pos = 0;
  for (let y = 0; y < h; y++) {
    if (pos + 4 > px.length) return "HDR の画素が途中で切れています";
    if (px[pos] !== 2 || px[pos + 1] !== 2 || ((px[pos + 2] << 8) | px[pos + 3]) !== w) return "HDR の行の始まりが壊れています";
    pos += 4;
    for (let ptr = 0; ptr < w * 4;) {
      if (pos >= px.length) return "HDR の画素が途中で切れています";
      let n = px[pos++];
      const run = n > 128;
      if (run) n -= 128;
      if (!n || ptr + n > w * 4) return "HDR の画素の並びが壊れています";
      if (run) { if (pos >= px.length) return "HDR の画素が途中で切れています"; pos += 1; } else { if (pos + n > px.length) return "HDR の画素が途中で切れています"; pos += n; }
      ptr += n;
    }
  }
  return null;
}

// 素材と見本の全部（名前の順）。kind を渡すと、その種類だけ
export function toolAssets(projectId: number, kind?: ToolAssetKind): ToolAsset[] {
  const rows = db().prepare("SELECT name, url, type, bytes, at, kind, note, file, source, prompt, credit FROM tool_assets WHERE project_id = ? ORDER BY name").all(projectId) as ToolAsset[];
  return kind ? rows.filter((r) => r.kind === kind) : rows;
}

// ツールに渡す形（名前 → URL）。素材だけ（見本は渡さない）。なければ undefined
export function toolImages(projectId: number): ToolImages | undefined {
  const a = toolAssets(projectId, "asset").filter((x) => !isFileType(x.type));
  return a.length ? Object.fromEntries(a.map((x) => [x.name, x.url])) : undefined;
}
// ツールに渡す3Dモデル・HDR（名前 → URL）。なければ undefined
export function toolFiles(projectId: number): ToolFiles | undefined {
  const a = toolAssets(projectId, "asset").filter((x) => isFileType(x.type));
  return a.length ? Object.fromEntries(a.map((x) => [x.name, x.url])) : undefined;
}
// 紹介ページに出す、素材の入手先と権利（素材だけ。書いたものだけ）
export function toolCredits(projectId: number): string[] | undefined {
  const a = toolAssets(projectId, "asset").filter((x) => x.credit);
  return a.length ? a.map((x) => `${x.name}: ${x.credit}`) : undefined;
}
// 入手先と権利の1行（改行・制御文字を空白にし、長さで切る。空なら null）
export function assetCreditOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? [...t].slice(0, TOOL_CREDIT_MAX).join("") : null;
}

const MB = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;
const refDir = (projectId: number) => dataDir("tool-refs", `p${projectId}`);
// 見本のファイルの場所（名前に置き場の外を指す文字があれば null。書き込むときにこちらで決めた名前だけなので、念のため）
const refPath = (projectId: number, file: string | null) => (file && /^[a-z0-9_]+-[0-9a-f]{10}\.(png|jpg|webp)$/.test(file) ? path.join(refDir(projectId), file) : null);

// 使い道の1行（改行・制御文字を空白にし、長さで切る。空なら null）
export function assetNoteOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? [...t].slice(0, TOOL_ASSET_NOTE_MAX).join("") : null;
}

// 入れられるかを、今の一覧で確かめる（入れられなければ理由。同じ名前は差し替えなので、数に入れない）
function capacityError(rows: Pick<ToolAsset, "name" | "kind" | "bytes" | "type">[], name: string, kind: ToolAssetKind, bytes: number, type?: string): string | null {
  const others = rows.filter((r) => r.name !== name && r.kind === kind);
  if (type && isFileType(type) && others.filter((r) => isFileType(r.type)).length >= TOOL_FILES_MAX) return `${FILE_ASSET_LABEL}は合わせて${TOOL_FILES_MAX}つまでです（いらないものを外してから入れてください）`;
  if (kind === "ref") return others.length >= TOOL_REFS_MAX ? `見本は${TOOL_REFS_MAX}枚までです（いらないものを外してから入れてください）` : null;
  if (others.length >= TOOL_IMAGES_MAX) return `素材は${TOOL_IMAGES_MAX}枚までです（いらないものを外してから入れてください）`;
  const total = others.reduce((s, r) => s + r.bytes, 0) + bytes;
  return total > TOOL_IMAGES_TOTAL_MAX ? `素材の合計が大きすぎます（入れると${MB(total)}。${TOOL_IMAGES_TOTAL_MAX / 1024 / 1024}MB まで。遊ぶ人が開いたときの読み込みが重くなるため）` : null;
}

// 画像を入れる（同じ名前なら差し替える。種類を変えて入れ直すこともできる）。決まりに合わないものは、理由を返して入れない
// kind を書かなければ素材（前の画面から入れたときと同じ）。書いたのに素材・見本のどちらでもなければ断る（見本のつもりの画像を公開の置き場に置かないように。PR #533 の ai-review の指摘）
// source・prompt: 画像AIで作った画像を入れるとき（assetImages.ts）。経過の書き手も AI にする
// guard: 一覧に書く直前（トランザクションの中）に確かめること。false なら書かずに AssetGuardError を投げる（画像AIで作った画像を、終わった開発待ちに入れないため）
export class AssetGuardError extends Error {}
// credit: 入手先と権利の1行。3Dモデル・HDR・音は必ず書く（外の素材の場所から持ってくるので。docs/design-tool-assets-3.md）
export async function addToolAsset(projectId: number, name: string, base64: string, opts: { kind?: unknown; note?: unknown; credit?: unknown; source?: AssetSource; prompt?: string | null; guard?: () => boolean } = {}): Promise<ToolAsset> {
  if (opts.kind !== undefined && opts.kind !== "asset" && opts.kind !== "ref") throw new Error("画像の種類は、素材（asset）か見本（ref）にしてください");
  const kind: ToolAssetKind = opts.kind === "ref" ? "ref" : "asset";
  const note = assetNoteOf(opts.note);
  const credit = assetCreditOf(opts.credit);
  const p = getProject(projectId);
  if (!p || p.kind !== "tool" || !p.deep) throw new Error("画像を入れられるのは、じっくり案件のツールだけです");
  if (!TOOL_IMAGE_NAME.test(name)) throw new Error("名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください（例: night, depth）");
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length) throw new Error("画像が空です");
  const type = sniffAsset(bytes);
  // 形式が分からないものは、画像の大きさの上限を超えていれば、大きすぎるとして断る（前と同じ理由を返す）
  const imgMax = kind === "ref" ? TOOL_REF_BYTES_MAX : TOOL_IMAGE_BYTES_MAX;
  if (!type && bytes.length > imgMax) throw new Error(`大きすぎます（${MB(bytes.length)}。${TOOL_ASSET_KIND_LABEL[kind]}は${imgMax / 1024 / 1024}MB まで）`);
  if (!type) throw new Error("PNG・JPEG・WebP の画像か、3Dモデル（.glb）・HDR の景色（.hdr）・音（.mp3・.ogg・.wav）だけ入れられます");
  const file3d = isFileType(type);
  if (file3d && kind === "ref") throw new Error(`${FILE_ASSET_LABEL}は、素材として入れてください（見本にはできません）`);
  if (file3d && !credit) throw new Error(`${FILE_ASSET_LABEL}は、入手先と権利を書いてください（例: Poly Haven・CC0 / 作者名・CC-BY 4.0 / 自作）`);
  const max = file3d ? TOOL_FILE_BYTES_MAX : kind === "ref" ? TOOL_REF_BYTES_MAX : TOOL_IMAGE_BYTES_MAX;
  if (bytes.length > max) throw new Error(`大きすぎます（${MB(bytes.length)}。${file3d ? FILE_ASSET_LABEL : TOOL_ASSET_KIND_LABEL[kind]}は${max / 1024 / 1024}MB まで）`);
  const why = file3d ? fileProblem(bytes, type) : null;
  if (why) throw new Error(why);
  const full = capacityError(toolAssets(projectId), name, kind, bytes.length, type);
  if (full) throw new Error(full);
  // 中身ごとに別の名前で置く（素材は、差し替えても公開済みの版が前の画像を読めるように）
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 10);
  let replaced: boolean;
  if (kind === "asset") {
    const url = await uploadImage(`tool-assets/p${projectId}/${name}-${hash}.${EXT[type]}`, bytes, type);
    replaced = saveToolAsset(projectId, name, url, type, bytes.length, { kind, note, credit, source: opts.source, prompt: opts.prompt, guard: opts.guard });
  } else {
    const file = `${name}-${hash}.${EXT[type]}`;
    const where = path.join(refDir(projectId), file);
    fs.writeFileSync(where, bytes);
    try {
      replaced = saveToolAsset(projectId, name, "", type, bytes.length, { kind, note, credit, file, source: opts.source, prompt: opts.prompt, guard: opts.guard });
    } catch (e) {
      // 一覧に入らなかった見本のファイルは残さない（同じ中身がもう入っていれば、そのファイルは使われているので消さない）
      if (!toolAssets(projectId).some((a) => a.file === file)) fs.rmSync(where, { force: true });
      throw e;
    }
  }
  logEvent(projectId, opts.source === "ai" || opts.source === "stock" || opts.source === "model3d" ? "ai" : "human", "tool-asset", `${opts.source === "ai" ? "画像AIで作った" : opts.source === "stock" ? "Poly Haven から取った" : opts.source === "model3d" ? "Tripo で作った" : ""}ツールの${TOOL_ASSET_KIND_LABEL[kind]}「${name}」（${(bytes.length / 1024).toFixed(0)}KB${note ? `・${note}` : ""}）を${replaced ? "差し替えました" : "入れました"}。${kind === "asset" ? "次にツールを入れた版から使えます" : "作る側が見て寄せる目標にします（公開しません）"}`);
  return toolAssets(projectId).find((a) => a.name === name)!;
}

// 一覧に書き込む。枚数・合計の上限は、書き込む直前にトランザクションの中で数え直す
// （保存領域に置いている間に別の画像が入ると、最初の確かめだけでは上限を超える。超えると版の一覧ごと使われなくなる。PR #110 の ai-review の指摘）
// 差し替えたときは true。前の見本のファイルは、差し替えたあとに消す（公開していないので、ほかに読む所がない）
export function saveToolAsset(projectId: number, name: string, url: string, type: string, bytes: number, opts: { kind?: ToolAssetKind; note?: string | null; credit?: string | null; file?: string | null; source?: AssetSource; prompt?: string | null; guard?: () => boolean } = {}): boolean {
  const kind: ToolAssetKind = opts.kind ?? "asset";
  const { replaced, oldFile } = db().transaction(() => {
    if (opts.guard && !opts.guard()) throw new AssetGuardError("書く前の確かめが通りませんでした");
    const rows = toolAssets(projectId);
    const old = rows.find((r) => r.name === name);
    const full = capacityError(rows, name, kind, bytes, type);
    if (full) throw new Error(full);
    db().prepare("INSERT INTO tool_assets (project_id, name, url, type, bytes, kind, note, file, source, prompt, credit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, name) DO UPDATE SET url = excluded.url, type = excluded.type, bytes = excluded.bytes, kind = excluded.kind, note = excluded.note, file = excluded.file, source = excluded.source, prompt = excluded.prompt, credit = excluded.credit, at = datetime('now')")
      .run(projectId, name, url, type, bytes, kind, opts.note ?? null, opts.file ?? null, opts.source ?? "human", opts.prompt ?? null, opts.credit ?? null);
    return { replaced: !!old, oldFile: old?.file && old.file !== (opts.file ?? null) ? old.file : null };
  }).immediate();
  if (oldFile && !toolAssets(projectId).some((a) => a.file === oldFile)) {
    const p = refPath(projectId, oldFile);
    if (p) fs.rmSync(p, { force: true });
  }
  return replaced;
}

// 画像を外す（素材の保存領域の画像は消さない。公開済みの版が読み続けられるように。見本のファイルは消す）
export function removeToolAsset(projectId: number, name: string): void {
  const old = toolAssets(projectId).find((a) => a.name === name);
  const r = db().prepare("DELETE FROM tool_assets WHERE project_id = ? AND name = ?").run(projectId, name);
  if (!r.changes || !old) throw new Error(`画像「${name}」が見つかりません`);
  if (old.kind === "ref" && !toolAssets(projectId).some((a) => a.file === old.file)) {
    const p = refPath(projectId, old.file);
    if (p) fs.rmSync(p, { force: true });
  }
  logEvent(projectId, "human", "tool-asset", `ツールの${TOOL_ASSET_KIND_LABEL[old.kind]}「${name}」を外しました。${old.kind === "asset" ? "次にツールを入れた版から使われなくなります" : "作る側に見せなくなります"}`);
}

// 運営者の画面（開発のカード・案件の画面）に渡す一覧
// shelf: 案件をまたいで使える棚に置いてあれば、その棚の名前（assetShelf.ts。同じ URL を指す1件）
export function panelAssets(projectId: number): { name: string; url: string; bytes: number; kind: ToolAssetKind; note: string | null; ai: boolean; credit: string | null; file3d: boolean; shelf: string | null }[] {
  const shelved = new Map((db().prepare("SELECT url, name FROM shelf_assets").all() as { url: string; name: string }[]).map((r) => [r.url, r.name]));
  return toolAssets(projectId).map((a) => ({ name: a.name, url: a.url, bytes: a.bytes, kind: a.kind, note: a.note, ai: a.source === "ai", credit: a.credit, file3d: isFileType(a.type), shelf: (a.kind === "asset" && shelved.get(a.url)) || null }));
}

// 版の印（中身の SHA-256 の先頭10文字に、種類と使い道を合わせた印。同じ中身のまま種類・使い道だけを変えても変わる。PR #533 の ai-review の指摘）
export const assetVersionId = (a: Pick<ToolAsset, "file" | "url" | "kind" | "note">): string | null => hashOf(a);
function hashOf(a: Pick<ToolAsset, "file" | "url" | "kind" | "note">): string | null {
  const content = (a.file ?? a.url).match(/-([0-9a-f]{10})\.(png|jpg|webp|glb|hdr)$/)?.[1];
  return content ? `${content}-${crypto.createHash("sha256").update(`${a.kind}\n${a.note ?? ""}`).digest("hex").slice(0, 6)}` : null;
}

// 入口に返す一覧（作る側が、どれを取って見るかを決めるため。id は中身の印。PR #533 の ai-review の指摘）
export function toolAssetList(projectId: number): { name: string; kind: ToolAssetKind; note: string | null; type: string; bytes: number; id: string | null }[] {
  return toolAssets(projectId).map((a) => ({ name: a.name, kind: a.kind, note: a.note, type: a.type, bytes: a.bytes, id: hashOf(a) }));
}

// 画像そのもの（素材は公開用の置き場から取り、見本はデータの場所から読む）。ない・読めない・画像でないときは null
export type AssetBody = { type: AssetType; body: Buffer };
export async function toolAssetBody(projectId: number, name: string, fetchImpl: typeof fetch = fetch): Promise<AssetBody | null> {
  const a = toolAssets(projectId).find((x) => x.name === name);
  return a ? bodyOfRow(projectId, a, fetchImpl) : null;
}
// 一覧の1行が指す画像を読む（名前で引き直さない。読んでいる間に同じ名前で差し替わっても、種類・使い道と中身が食い違わないように。PR #533 の ai-review の指摘）
async function bodyOfRow(projectId: number, a: ToolAsset, fetchImpl: typeof fetch = fetch): Promise<AssetBody | null> {
  let body: Buffer;
  if (a.kind === "ref") {
    const p = refPath(projectId, a.file);
    if (!p || !fs.existsSync(p)) return null;
    body = fs.readFileSync(p);
  } else {
    if (!/^https:\/\//.test(a.url)) return null;
    const r = await fetchImpl(a.url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!r?.ok) return null;
    body = Buffer.from(await r.arrayBuffer());
    // 3Dモデル・HDR は 6MB まで入れられるので、取るときの上限も種類に合わせる（PR #535 の ai-review の指摘）
    if (body.length > (isFileType(a.type) ? TOOL_FILE_BYTES_MAX : TOOL_IMAGE_BYTES_MAX * 2)) return null;
  }
  const type = sniffAsset(body);
  return type ? { type, body } : null;
}

// AI に見せる画像は、どれも ffmpeg で一度読み直して JPEG にする（先頭だけ正しく途中が壊れた画像を、AI に送る前に見つけるため。PR #533 の ai-review の指摘）
// 長い辺 1568px で 1MB を超えたら、1024px で縮め直す。案件の画像は全部で 8MB まで（base64 にすると約1.33倍。見本の棚の画像などと合わせても、画像の API の1回の上限 32MB に収める）
const VISION_ONE = 1_000_000;
const VISION_TOTAL = 8_000_000;
const MAX_PIXELS = 40_000_000; // 8000×5000 まで
function toJpeg(b: Buffer, edge: number, q: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // 透明な所は、灰色の背景に重ねてから JPEG にする（透明のまま JPEG にすると、透明な所が元の色で描かれ、形が見誤られる。PR #533 の ai-review の指摘）
    const fit = `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease,format=rgba`;
    // 背景は、元の画像の透明さを引き継がない、不透明な灰色の板にする（半透明の輪郭も、灰色に重ねた色になる。PR #533 の ai-review の指摘）
    const graph = `[0:v]${fit}[fg];color=c=0x808080:s=16x16,format=rgba[c];[c][fg]scale2ref[bg][fg2];[bg][fg2]overlay=format=auto:shortest=1,format=yuvj420p`;
    // 読む画素の数に上限を付ける（圧縮の効く、とても大きな画像で、縮める前にメモリを使い切らないように。PR #533 の ai-review の指摘）
    const child = spawn("ffmpeg", ["-loglevel", "error", "-xerror", "-max_pixels", String(MAX_PIXELS), "-i", "pipe:0", "-filter_complex", graph, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", String(q), "pipe:1"]);
    const out: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("ffmpeg が時間内に終わりませんでした")); }, 30_000);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    // 読めないところがあれば（終わりのコードが0でも、エラーの文が出たら）断る
    child.on("close", (code) => { clearTimeout(timer); if (code === 0 && out.length && !err.trim()) resolve(Buffer.concat(out)); else reject(new Error(`画像を読めませんでした（${code}）${err.slice(0, 120)}`)); });
    child.stdin.on("error", () => {});
    child.stdin.end(b);
  });
}
export async function visionJpeg(b: Buffer): Promise<Buffer> {
  const first = await toJpeg(b, 1568, 3);
  return first.length <= VISION_ONE ? first : toJpeg(b, 1024, 6);
}

// AI に見せる画像（設計書を書く AI・見た目のチェック）。見本を先に、全部を並べる。読めない・縮められない・量に収まらないものは skipped に名前を残す（黙って落とさない。PR #533 の ai-review の指摘）
export type VisionAsset = { name: string; kind: ToolAssetKind; note: string | null; type: ImageType; body: Buffer };
export type VisionSet = { images: VisionAsset[]; skipped: string[] };
export async function toolVisionImages(projectId: number, o: { kinds?: ToolAssetKind[]; fetchImpl?: typeof fetch; shrink?: (b: Buffer) => Promise<Buffer>; budget?: number } = {}): Promise<VisionSet> {
  const kinds = o.kinds ?? ["ref", "asset"];
  // AI に見せるのは画像だけ（3Dモデル・HDR は見せない）
  const rows = toolAssets(projectId).filter((a) => kinds.includes(a.kind) && !isFileType(a.type)).sort((x, y) => (x.kind === y.kind ? 0 : x.kind === "ref" ? -1 : 1));
  const images: VisionAsset[] = [], skipped: string[] = [];
  let used = 0;
  for (const a of rows) {
    const got = await bodyOfRow(projectId, a, o.fetchImpl).catch(() => null);
    const jpg = got ? await (o.shrink ?? visionJpeg)(got.body).catch(() => null) : null;
    if (!jpg || sniffImage(jpg) !== "image/jpeg" || used + jpg.length > (o.budget ?? VISION_TOTAL)) { skipped.push(a.name); continue; }
    used += jpg.length;
    images.push({ name: a.name, kind: a.kind, note: a.note, type: "image/jpeg", body: jpg });
  }
  return { images, skipped };
}

// AI に見せる1枚ずつの見出し（名前・種類・使い道。使い道は運営者の文なので、材料として囲む）
export const visionAssetLabel = (a: Pick<VisionAsset, "name" | "kind" | "note">) => `${TOOL_ASSET_KIND_LABEL[a.kind]}「${a.name}」${a.note ? `（使い道: <asset_note>${a.note.replace(/</g, "＜")}</asset_note>）` : ""}`;

// 入口（ツールと設計書のルーティン・運営者の画面）で、画像の一覧と画像そのものを返す
// ?file=assets: 一覧の JSON / ?file=asset&name=名前&id=中身の印: 画像そのもの（id は省いてもよい。ダッシュボードの上で開かないよう、添付として返す）。どちらでもなければ null
export async function assetsResponse(projectId: number, url: URL, fetchImpl: typeof fetch = fetch): Promise<Response | null> {
  const file = url.searchParams.get("file");
  if (file === "assets") return Response.json(toolAssetList(projectId), { headers: { "Cache-Control": "no-store" } });
  if (file !== "asset") return null;
  const name = url.searchParams.get("name") ?? "";
  if (!TOOL_IMAGE_NAME.test(name)) return new Response("Bad request", { status: 400 });
  // id（一覧の中身の印）を付けたときは、その版でなければ 409 を返す（一覧を取ってから画像を取る間に差し替わったら、一覧を取り直してもらう。PR #533 の ai-review の指摘）
  const row = toolAssets(projectId).find((a) => a.name === name);
  if (!row) return new Response("Not found", { status: 404 });
  const want = url.searchParams.get("id");
  if (want !== null && want !== hashOf(row)) return new Response("一覧を取ったあとに画像が差し替わりました。?file=assets を取り直してください", { status: 409, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const got = await bodyOfRow(projectId, row, fetchImpl);
  if (!got) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(got.body), { headers: { "Content-Type": got.type, "Content-Disposition": `attachment; filename="${name}.${EXT[got.type]}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
}
