// 新作の初投稿の動画を、ツールを作ったルーティンが手元で録って編集するための道具（段2。docs/design-routine-video.md・docs/routine-tool-build.md）
// 本番と同じ仕組み（renderPlay。時計を止めて1コマずつ録り、乱数は種でそろえる）で、編集の元にする動画を長めに録る。AI は呼ばない（コマは自分の目で見る）
//
// 録る:   npx tsx scripts/play-record.mts <ツールのHTML> [ツール名] [--seed 種] [--seconds 秒] [--steps 台本.json] [--image 名前=ファイル ...]
//   - 台本は、ツールの lab-play（<script type="application/json" id="lab-play">）か、--steps の JSON（{"steps": [...], "hook": "...", "seed": 1}）
//   - 長さは --seconds（40秒まで。書かなければ40秒）。手順は30個まで。入れる動画は、編集して20秒までにする
//   → data/play-record/raw.mp4（録った動画）と、sheet.jpg（0.5秒ごとのコマを並べた1枚。左上から右へ、時間の順）を出す
//
// 確かめる: npx tsx scripts/play-record.mts --check <編集した動画.mp4>
//   → 入れられる形か（1080×1920・20秒まで・音なし・9MB まで・h264）を、ダッシュボードと同じ決まりで確かめ、
//     data/play-record/check-1〜3.jpg（最初・途中・最後のコマ）を出す。入れられないときは理由を出して終わる（終わりのコードは 1）
// ローカルの ffmpeg・ffprobe と、Playwright のブラウザを使う
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { takePlayScript } from "../lp-site/src/lp/htmlDom";
import { ffmpeg, parseGivenPlay, playSeconds, renderPlay } from "../src/lib/playVideo";
import { ROUTINE_RAW_LIMITS, probeVideo, videoProblems, videoShots } from "../src/lib/routineVideo";
import { parseArgs } from "./toolImageArgs.mts";

const out = path.resolve("data/play-record");
fs.mkdirSync(out, { recursive: true });

// --seed・--seconds・--steps・--check を先に取り出し、残りを画像の指定と一緒に読む
const argv = process.argv.slice(2);
const take = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const checkFile = take("--check");
if (checkFile) {
  const info = await probeVideo(checkFile);
  const problems = videoProblems(info, fs.statSync(checkFile).size);
  console.log(`${info.width}×${info.height}・${info.duration.toFixed(1)}秒・映像 ${info.video ?? "なし"}・音 ${info.audio ? "あり" : "なし"}・${(fs.statSync(checkFile).size / 1e6).toFixed(1)}MB`);
  if (problems.length) {
    for (const p of problems) console.log(`入れられない: ${p}`);
    process.exit(1);
  }
  const shots = await videoShots(checkFile, info.duration);
  shots.forEach((b, i) => fs.writeFileSync(path.join(out, `check-${i + 1}.jpg`), b));
  console.log(`入れられる形です。最初・途中・最後のコマ: ${out}/check-1〜3.jpg`);
  process.exit(0);
}

const seedArg = take("--seed");
const secondsArg = take("--seconds");
const stepsFile = take("--steps");
const { positional, images } = parseArgs(argv);
const [file, title = "ツール"] = positional;
if (!file) {
  console.error("使い方: npx tsx scripts/play-record.mts <ツールのHTML> [ツール名] [--seed 種] [--seconds 秒] [--steps 台本.json] [--image 名前=ファイル ...]\n       npx tsx scripts/play-record.mts --check <編集した動画.mp4>");
  process.exit(1);
}
const source = fs.readFileSync(file, "utf8");
// ツールの印（ダッシュボードの ?file=tool-raw をそのまま保存したファイルなら、?file=status の toolHash と同じになる。入れる前に見比べる）
console.log(`ツールの印（toolHash と見比べる）: ${crypto.createHash("sha256").update(source).digest("hex")}`);
const play = takePlayScript(source);
if (play.error) throw new Error(play.error);
const json = stepsFile ? fs.readFileSync(stepsFile, "utf8") : play.json;
if (json === null) throw new Error('台本（ツールの <script type="application/json" id="lab-play"> か、--steps の JSON）がありません');
// 録る長さを先に決め、台本はその長さで確かめる（長さを超える台本は、録る前に断る。PR #532 の ai-review の指摘）
const seconds = Math.min(ROUTINE_RAW_LIMITS.seconds, Math.max(5, Number(secondsArg) || ROUTINE_RAW_LIMITS.seconds));
const given = parseGivenPlay(JSON.parse(json), { steps: ROUTINE_RAW_LIMITS.steps, seconds });
if (typeof given === "string") throw new Error(`台本が使えません: ${given}`);
const seed = seedArg !== undefined ? Number(seedArg) : given.seed ?? 1;
if (!Number.isInteger(seed) || seed < 0) throw new Error("--seed は0以上の整数にしてください");

console.log(`手順 ${given.steps.length}つ・見積もり ${playSeconds(given.steps).toFixed(1)}秒・最長 ${seconds}秒・乱数の種 ${seed} で録画します…`);
const raw = path.join(out, "raw.mp4");
const r = await renderPlay({ hook: given.hook ?? "（上の一言）", caption: "", steps: given.steps }, play.html.trim(), { fonts: true, images, seed, maxSeconds: seconds }, title, raw);
if (r.fallback) console.log(`1コマずつ録れなかったため、ふつうの録り方で録りました: ${r.fallback}`);
console.log(`できた手順: ${r.done}つ`);
for (const f of r.failed) console.log(`できなかった: ${f}`);
// できなかった手順・切った手順があれば、録れたとはしない（その台本を、録った台本として入れないように）
if (r.failed.length) {
  console.log("できなかった手順があるため、この録画は使えません。台本か種を直して録り直してください");
  process.exitCode = 1;
}
if (r.fastFrames?.length) console.log(`早送りで撮ったコマ: ${r.fastFrames.length}コマ（編集では、早送りの所を切るか、そのまま早送りとして見せる）`);
// 0.5秒ごとのコマを並べた1枚（どこが山場か、何秒目かを見つけるため。左上から右へ、1行に6コマ＝3秒）
const info = await probeVideo(raw);
const n = Math.max(1, Math.ceil(info.duration * 2));
await ffmpeg(["-i", raw, "-vf", `fps=2,scale=270:-2,tile=6x${Math.ceil(n / 6)}`, "-frames:v", "1", "-q:v", "4", path.join(out, "sheet.jpg")]);
console.log(`録った動画: ${raw}（${info.duration.toFixed(1)}秒）`);
console.log(`コマの一覧: ${out}/sheet.jpg（0.5秒ごと・1行6コマ＝3秒。左上が0秒）`);
