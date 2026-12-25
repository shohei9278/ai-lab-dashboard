// 遊びの物差し（src/lib/playMeasure.ts）を、本番と同じ仕組みで手元で動かす。AIは呼ばない
// ツールに付けた測る用の台本（<script type="application/json" id="lab-measure">）で、何回か遊ばせ、型ごとの合否を出す
// 使い方: npx tsx scripts/play-measure.mts <ツールのHTML> [--image 名前=ファイル ...] [--file 名前=ファイル ...]
//   ×があれば終わりのコードは 1（直してから入れる）
import fs from "node:fs";
import { takeMeasureScript } from "../lp-site/src/lp/htmlDom";
import { MEASURE_KIND_LABEL, measurePlay, parseMeasureScript } from "../src/lib/playMeasure";
import { parseArgs } from "./toolImageArgs.mts";

const { positional, images, files } = parseArgs(process.argv.slice(2));
const [file] = positional;
if (!file) {
  console.error("使い方: npx tsx scripts/play-measure.mts <ツールのHTML> [--image 名前=ファイル ...]");
  process.exit(1);
}
const tag = takeMeasureScript(fs.readFileSync(file, "utf8"));
if (tag.error) throw new Error(tag.error);
if (tag.json === null) throw new Error('測る用の台本（<script type="application/json" id="lab-measure">）がありません');
const s = parseMeasureScript(JSON.parse(tag.json));
if (typeof s === "string") throw new Error(s);
console.log(`型: ${MEASURE_KIND_LABEL[s.kind]}${s.mix.length ? `（混ざり: ${s.mix.map((k) => MEASURE_KIND_LABEL[k]).join("・")}）` : ""}・遊び方 ${s.runs.length}つ で測ります…`);
const r = await measurePlay(tag.html.trim(), { fonts: true, images, files }, s);
for (const run of r.runs) console.log(`  ${run.run}（乱数 ${run.seed}）: ${run.result ? `${run.result.item ?? run.result.v}${run.result.fail ? "（失敗）" : ""}` : "結果なし"}${run.waitMs !== null ? `・結果まで ${(run.waitMs / 1000).toFixed(1)}秒` : ""}${run.error ? `・${run.error}` : ""}`);
for (const c of r.checks) console.log(`${c.ok === true ? "○" : c.ok === false ? "×" : "－"} ${c.label}: ${c.detail}`);
if (!r.checks.length) console.log("ブラウザを開けず、測れませんでした");
process.exit(r.issues.length ? 1 : 0);
