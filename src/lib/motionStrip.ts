import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 動きの連続8コマ（ゲームの見本の棚 段2b。docs/design-game-refs-2.md。12/23 に運営者が決めた）
// 動画から、1/30秒ごとに続けて撮った8コマを、4×2 に並べた1枚にする。止まった画面では分からない動き（重さと勢い・応え・余韻）を、AI に見比べさせるため
// 12/23 に #108 と話題作で試して分かったこと（ここで手当てする）:
// - いちばん動く所を単純に選ぶと、場面の切り替え（白い暗転など）を拾う → コマの差が急に跳ねる所（切り替え）をまたぐ並びは選ばない。主役が動く画面の中央だけで差を見る
// - 録画の早送りの区間は、8コマが何倍もの時間になる → 呼ぶ側が早送りのコマを渡し、またぐ並びは選ばない
export const MOTION_FRAMES = 8;
export const MOTION_FPS = 30;
// 差を見る大きさ（幅）と、並べる1コマの幅
const DIFF_W = 180;
const TILE_W = 240;
// 中央だけで差を見る（上下左右の2割を除く。結果の文字・ボタンの動きを拾わないように）
const CENTER = "crop=iw*0.6:ih*0.6:iw*0.2:ih*0.2,";
// 選ぶのは、8コマの間の差の合計がこれより大きい並びだけ（ほとんど動かない並びは、比べる意味がない）
export const MOTION_MIN_SUM = 7;

function run(args: string[], timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-y", "-loglevel", "error", "-threads", "1", ...args]);
    let err = "";
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("ffmpeg が時間内に終わりませんでした")); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(err.slice(0, 200) || `ffmpeg が失敗しました（${code}）`)); });
  });
}

// d[i] = コマ i と i+1 の明るさの差の平均（中央だけ。0〜255）
export async function frameDiffs(video: string, crop = ""): Promise<number[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
  try {
    const file = path.join(dir, "diff.txt");
    await run(["-i", video, "-vf", `fps=${MOTION_FPS},${crop}${CENTER}scale=${DIFF_W}:-2,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=${file}`, "-f", "null", "-"]);
    return parseYavg(fs.readFileSync(file, "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 場面の切り替えとみなす差: 中央値の8倍。ただし CUT_FLOOR より小さくはしない
// （ほとんど止まった動画では中央値が0に近く、8倍だけだと、ふつうの動きまで切り替えにしてしまうため。白い暗転などの切り替えは、差が50を超える）
export const CUT_FLOOR = 25;
// ffmpeg の書き出した差を読む。「8e-05」のような指数の書き方も、そのまま数にする（指数を落として 8 と読まないように。PR #525 の ai-review の指摘）。読めない値は 0
export function parseYavg(text: string): number[] {
  return [...text.matchAll(/YAVG=(\S+)/g)].map((m) => { const n = Number(m[1]); return Number.isFinite(n) ? n : 0; });
}
// 8コマの並びの始まり（コマの番号）。場面の切り替えと、除くコマ（早送りなど）をまたぐ並びは選ばない。なければ null
export function pickMotionWindow(d: number[], exclude: ReadonlySet<number> = new Set()): number | null {
  if (d.length < MOTION_FRAMES - 1) return null;
  const sorted = [...d].sort((a, b) => a - b);
  // 偶数個のときは、真ん中の2つの平均（大きい方を使うと、判定の値が高くなり、切り替えを拾う。PR #525 の ai-review の指摘）
  const h = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[h] : (sorted[h - 1] + sorted[h]) / 2;
  const cutAt = Math.max(CUT_FLOOR, 8 * median);
  let best: { s: number; sum: number } | null = null;
  for (let s = 0; s + MOTION_FRAMES - 1 <= d.length; s++) {
    let sum = 0;
    let ok = true;
    for (let i = s; i < s + MOTION_FRAMES - 1; i++) {
      if (d[i] > cutAt) { ok = false; break; }
      sum += d[i];
    }
    for (let f = s; ok && f < s + MOTION_FRAMES; f++) if (exclude.has(f)) ok = false;
    if (ok && sum > MOTION_MIN_SUM && (!best || sum > best.sum)) best = { s, sum };
  }
  return best ? best.s : null;
}

// 動画から、いちばん動く8コマを並べた1枚（JPEG）。選べなければ null
// crop: 先に切り抜く所（自分たちの録画の上下の帯など。末尾に「,」を付けた ffmpeg の書き方）。exclude: 選ばないコマ（早送りの区間）
export async function motionStrip(video: string, o: { crop?: string; exclude?: ReadonlySet<number> } = {}): Promise<Buffer | null> {
  const d = await frameDiffs(video, o.crop ?? "");
  const s = pickMotionWindow(d, o.exclude);
  if (s === null) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
  try {
    const out = path.join(dir, "strip.jpg");
    await run(["-i", video, "-vf", `fps=${MOTION_FPS},${o.crop ?? ""}scale=${TILE_W}:-2,select='between(n\\,${s}\\,${s + MOTION_FRAMES - 1})',tile=4x2`, "-frames:v", "1", "-fps_mode", "vfr", "-q:v", "3", out]);
    return fs.existsSync(out) ? fs.readFileSync(out) : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
