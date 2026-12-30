// scripts/fbx-to-glb.mts の引数の読み方と、動きを写し取る時刻（テストから使えるように、別のファイルに置く）
import { TOOL_IMAGE_NAME } from "../lp-site/src/lp/content";

export type Args = { body: string; out: string; inPlace: boolean; fps: number; clips: { name: string; file: string }[] };
export function parseArgs(argv: string[]): Args {
  let body = "", out = "", inPlace = false, fps = 30;
  const clips: { name: string; file: string }[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--body") body = argv[++i] ?? "";
    else if (a === "--out") out = argv[++i] ?? "";
    else if (a === "--in-place") inPlace = true;
    else if (a === "--fps") fps = Number(argv[++i]);
    else {
      const m = a.match(/^([^=]+)=(.+)$/);
      if (!m) throw new Error(`分からない引数です: ${a}`);
      if (!TOOL_IMAGE_NAME.test(m[1])) throw new Error(`動きの名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください: ${m[1]}`);
      if (clips.some((c) => c.name === m[1])) throw new Error(`同じ名前の動きが2つあります: ${m[1]}`);
      clips.push({ name: m[1], file: m[2] });
    }
  }
  if (!body || !out || !clips.length) throw new Error("使い方: npx tsx scripts/fbx-to-glb.mts --body <体の .glb> --out <出す .glb> [--in-place] [--fps 30] 名前=<動きの .fbx> ...");
  if (!Number.isInteger(fps) || fps < 10 || fps > 60) throw new Error("--fps は 10〜60 の整数にしてください");
  return { body, out, inPlace, fps, clips };
}

// 動きを写し取る時刻（秒）。fps ごとに取り、最後は必ず動きの終わりの時刻にする。
// 書き出す精度（32ビットの小数）にそろえてから、終わりより前の時刻だけを取り、終わりを1回足す（同じ時刻が2つ並ぶと、glTF の決まり（時刻は必ず増える）に反する。PR の手元のレビューの指摘）
// ページの中でも使うので、外の名前を使わない
export function sampleTimes(duration: number, fps: number): number[] {
  const end = Math.fround(Math.max(0, duration));
  const out: number[] = [];
  for (let i = 0; ; i++) {
    const t = Math.fround(i / fps);
    if (t >= end) break;
    out.push(t);
  }
  // 長さ 0 の動き（1つの姿勢だけ）は、時刻 0 の1つだけ
  out.push(end);
  return out;
}
