import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";

// ページの時計を止めたまま「1コマ分（1/30秒）進める → 撮る」をくり返して、縦長の mp4（音なし）にする
// GPU のないサーバーでは、3D のツールを描くのが遅く、ふつうに録ると1秒に十数コマしか撮れずカクついていた（#102 の動画は、動いている場面で1秒に11〜23コマ）。
// 時計を止めて進めれば、1コマを描くのに何秒かかっても、1秒30コマの動画になる（手元の #102 で確かめた。docs/design-routine-video.md）
// - page は、ツールを開く前に page.clock.install() と page.clock.pauseAt() で時計を止めておくこと（時刻・タイマー・requestAnimationFrame・performance.now が、止めた時計に従う。ツールの枠の中にも効く）
//   録り始めに止めると、止める時刻を決めてから止めるまでの間にも時計が進み、「過去には進めない」と断られることがあった（テストで分かった）
// - CSS のアニメーションは止めた時計に従わず、録る間も本当の時間で進む（文字が出る動きなどが、少し速く見えることがある）
// - 撮った画面は 1080×1920 に合わせて動画のコマにする（playVideo.ts は幅360px・画素2倍で開くので、720×1280 のコマを広げる）
export const RECORD_FPS = 30;
const FRAME_MS = 1000 / RECORD_FPS;

// 録画の時間の進め方（ふつうの録り方と、1コマずつ録る形で、台本の手順の書き方をそろえる）
export type RecClock = {
  // ツールの中で ms の時間を進める。動画では ms÷fast の長さになる（fast は早送りの倍速。書かなければ1）
  wait(ms: number, fast?: number): Promise<void>;
  // fn の間は録らない（確かめ用のコマを撮る間など）。1コマずつ録る形では、時計を止めたまま fn を動かす
  hold(fn: () => Promise<void>): Promise<void>;
  // 録画に入った長さ（秒）
  seconds(): number;
};

// 決めた期限（deadline）までに録り終えなかった（サーバーが遅すぎた・ページが止まった）。呼ぶ側で、ふつうの録り方に切り替える
export class SteppedTimeout extends Error {}

// ツールの Math.random を、決まった種から作る乱数（mulberry32）に替える <script>。ツールの HTML の前に置く
// 同じ台本・同じ種なら、毎回同じ動きになる（ツールを作ったルーティンが手元で見た見せ場が、サーバーでも同じに録れるように）
export const seededRandomScript = (seed: number) =>
  `<script>(function(){var s=${seed >>> 0};Math.random=function(){s=s+0x6D2B79F5|0;var t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}})()</script>`;
// 台本に書ける種の範囲
export const isPlaySeed = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 2_147_483_647;

// コマを撮る時刻の決まり: 動画の中の時刻が 1/30秒の境目に来るたびに1コマ撮る。待ちをまたいで境目を数える
// （待ちごとにコマ数を割り直すと、50ミリ秒の待ちが続いたとき、撮る間隔が 50・25・25ミリ秒のように揺れ、等速の動きが動画では揺れて見える。PR #513 の ai-review の指摘）
// plan は、ツールの中で ms 進める間に撮るコマの、その待ちの始まりからのツールの時刻（ミリ秒）を返す。早送り（fast）の間は、1コマごとに fast コマ分の時間が進む
export function shotTimeline() {
  let video = 0; // 動画の中の時刻（ミリ秒）
  let k = 0; // 次に撮るコマの番号（動画の時刻 k/30 秒で撮る）
  return {
    plan(ms: number, fast = 1): number[] {
      const end = video + ms / fast;
      const at: number[] = [];
      while (k * FRAME_MS < end - 1e-6) { at.push((k * FRAME_MS - video) * fast); k++; }
      video = end;
      return at;
    },
    // 終わりの境目に届いていれば、最後の1コマを撮る
    last(): boolean {
      if (k * FRAME_MS > video + 1e-6) return false;
      k++;
      return true;
    },
    seconds: () => video / 1000,
  };
}

// deadline: この時刻（Date.now() の値）までに、撮って動画にし終える。過ぎたら SteppedTimeout（ffmpeg も止める）
// 返す fastFrames: 早送りの間に撮ったコマの番号（動きの連続8コマで、早送りの区間を選ばないように。motionStrip.ts。12/23）
export async function recordStepped(page: Page, run: (clock: RecClock) => Promise<void>, out: string, release?: () => Promise<void>, opts: { maxSeconds?: number; deadline?: number } = {}): Promise<{ fastFrames: number[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stepped-"));
  const late = (what: string) => new SteppedTimeout(`1コマずつ録る時間の上限を超えました（${what}）`);
  const fastFrames: number[] = [];
  try {
    let n = 0;
    const maxFrames = opts.maxSeconds ? Math.ceil(opts.maxSeconds * RECORD_FPS) : Infinity;
    const shoot = async () => {
      if (opts.deadline && Date.now() > opts.deadline) throw late(`${n}コマ撮ったところ`);
      // 長さの上限を超えた分は撮らない（時計は進める。台本の残りの操作は、呼ぶ側が長さを見て打ち切る）
      if (n >= maxFrames) return;
      await page.screenshot({ path: path.join(dir, `f${String(n).padStart(5, "0")}.jpg`), type: "jpeg", quality: 92, timeout: 30_000 });
      n++;
    };
    const line = shotTimeline();
    // ツールの中で進めた時刻（ミリ秒）と、時計に渡した時刻（整数）
    let tool = 0;
    let advanced = 0;
    const advanceTo = async (t: number) => {
      const to = Math.round(t);
      if (to > advanced) await page.clock.runFor(to - advanced);
      advanced = Math.max(advanced, to);
    };
    const clock: RecClock = {
      async wait(ms, fast = 1) {
        const base = tool;
        for (const t of line.plan(ms, fast)) {
          await advanceTo(base + t);
          if (fast > 1) fastFrames.push(n);
          await shoot();
        }
        // ツールの中の時間は ms ちょうど進める（早送りでも、結果の出る時刻を台本どおりにする）
        tool = base + ms;
        await advanceTo(tool);
      },
      async hold(fn) { await fn(); },
      seconds: () => line.seconds(),
    };
    await run(clock);
    if (line.last()) await shoot();
    if (n < 2) throw new Error("画面を撮れませんでした");
    await release?.();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // メモリを節約する設定（スレッドを絞り、先読みをしない。videoRender.ts と同じ）
    // 撮った画面（JPEG）に付いている色の情報（ICC）は外し、色の幅をふつうの動画と同じ（tv）にする（付けたままだと、動画の情報に余分な欄が付き、色の幅も変わった）
    // 変換も期限のうちに終える（終わらなければ止めて、ふつうの録り方に切り替える。PR #513 の ai-review の指摘）
    const left = opts.deadline ? opts.deadline - Date.now() : undefined;
    if (left !== undefined && left <= 0) throw late("動画に変換する前");
    const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-threads", "1", "-filter_threads", "1", "-framerate", String(RECORD_FPS), "-i", path.join(dir, "f%05d.jpg"), ...(opts.maxSeconds ? ["-t", String(opts.maxSeconds)] : []), "-vf", "sidedata=mode=delete:type=ICC_PROFILE,scale=1080:1920:out_range=tv,setsar=1", "-color_range", "tv", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-x264-params", "threads=1:rc-lookahead=0:ref=1:bframes=0", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], { encoding: "utf8", ...(left !== undefined ? { timeout: left, killSignal: "SIGKILL" as const } : {}) });
    if (left !== undefined && Date.now() >= opts.deadline! && (r.error || r.signal)) throw late("動画に変換している途中");
    if (r.error) throw new Error(`動画に変換できませんでした: ${r.error.message}`);
    if (r.signal) throw new Error(`動画への変換が途中で止められました（${r.signal}。サーバーのメモリ不足の可能性があります）`);
    if (r.status !== 0) throw new Error(`動画に変換できませんでした: ${(r.stderr || "").trim().slice(0, 300)}`);
    return { fastFrames };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
