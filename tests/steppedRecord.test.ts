import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { RECORD_FPS, isPlaySeed, seededRandomScript, shotTimeline } from "../src/lib/steppedRecord";
import { parseGivenPlay } from "../src/lib/playVideo";

// ツールの中で動くのと同じように、別の世界で <script> の中身を動かし、乱数を n 個取り出す
const draws = (seed: number, n = 5) => {
  const ctx = vm.createContext({});
  vm.runInContext(seededRandomScript(seed).replace(/^<script>|<\/script>$/g, ""), ctx);
  // 別の世界の配列は、そのままでは比べられないので、文字にして持ち出す
  return JSON.parse(vm.runInContext(`JSON.stringify(Array.from({ length: ${n} }, () => Math.random()))`, ctx) as string) as number[];
};

test("1コマずつ録る: 乱数の種が同じなら同じ並び、違えば違う並びになり、0以上1未満におさまる（docs/design-routine-video.md）", () => {
  assert.deepEqual(draws(1), draws(1));
  assert.notDeepEqual(draws(1), draws(2));
  for (const x of draws(7, 500)) assert.ok(x >= 0 && x < 1, String(x));
  assert.ok(isPlaySeed(0) && isPlaySeed(2_147_483_647) && isPlaySeed(42));
  assert.ok(!isPlaySeed(-1) && !isPlaySeed(1.5) && !isPlaySeed("1") && !isPlaySeed(2_147_483_648));
});

test("1コマずつ録る: 待ちをまたいで、ツールの中の1/30秒ごとにコマを撮る。早送りは1コマごとに倍速分進む（PR #513 の ai-review の指摘）", () => {
  assert.equal(RECORD_FPS, 30);
  // 撮る時刻を、ツールの中の時刻（録り始めから）にして並べる
  const shots = (waits: [number, number?][]) => {
    const line = shotTimeline();
    const out: number[] = [];
    let tool = 0;
    for (const [ms, fast] of waits) { for (const t of line.plan(ms, fast)) out.push(tool + t); tool += ms; }
    if (line.last()) out.push(tool);
    return out;
  };
  const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - xs[i]);
  // 50ミリ秒の待ちが続いても、撮る間隔は 33.3ミリ秒にそろう（前は 50・25・25 と揺れていた）
  const a = shots(Array.from({ length: 12 }, () => [50] as [number]));
  assert.equal(a.length, 19); // 600ミリ秒 = 18コマ + 終わりの1コマ
  for (const g of gaps(a)) assert.ok(Math.abs(g - 1000 / 30) < 1e-6, String(g));
  // 1コマより短い待ちが続いても、動画の長さはずれない（900ミリ秒を18回に分けても 27コマ + 終わりの1コマ）
  assert.equal(shots(Array.from({ length: 18 }, () => [50] as [number])).length, 28);
  // 1秒は30コマ。早送り4倍で8秒進めると、動画は2秒（60コマ）で、ツールの中では 133.3ミリ秒ごとに撮る
  assert.equal(shots([[1000]]).length, 31);
  const f = shots([[8000, 4]]);
  assert.equal(f.length, 61);
  for (const g of gaps(f)) assert.ok(Math.abs(g - 4000 / 30) < 1e-6, String(g));
  // ふつうの速さと早送りがまざっても、動画の中の間隔は 1/30秒のまま
  const m = shots([[100], [400, 4], [100]]);
  assert.equal(m.length, 10);
});

test("1コマずつ録る: 作った人の台本に乱数の種を書ける。範囲の外の種は断る", () => {
  const steps = [{ do: "click", target: "回す" }];
  assert.deepEqual(parseGivenPlay({ steps, seed: 3 }), { steps: [{ do: "click", target: "回す" }], seed: 3 });
  assert.deepEqual(parseGivenPlay({ steps }), { steps: [{ do: "click", target: "回す" }] });
  assert.match(String(parseGivenPlay({ steps, seed: -2 })), /seed/);
  assert.match(String(parseGivenPlay({ steps, seed: "3" })), /seed/);
});
