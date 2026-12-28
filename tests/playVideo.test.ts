import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { launch } from "../src/lib/freePage";
import { DRAG_PATH_MAX, FAST_MAX, FAST_WAIT_MAX, PLAY_SECONDS_MAX, PLAY_TIME_RULE, bandTitle, pathSampler, fastSlack, inheritedPlayScript, makeOnce, playCheckSystem, playHtmlFor, savePlayScript, waitWithin, PLAY_STEPS_MAX, keepGivenHook, lastPlayIssues, makePlayVideo, parsePlayCheck, parsePlayScript, playSeconds, playVideoPath, renderPlay, type GivenPlay, type PlayDeps, type PlayScript } from "../src/lib/playVideo";

test("遊ぶ様子の動画の台本: 決めた形にそろえ、押す所がない台本は使わない", () => {
  const s = parsePlayScript({
    hook: "名前を入れると、勝手に改名される！！！！！（長い一言）",
    steps: [
      { do: "fill", target: " #name ", value: "やまだ" },
      { do: "click", target: "回す" },
      { do: "wait", ms: 99_999 },
      { do: "wait" },
      { do: "jump", target: "x" },
      { do: "click", target: "" },
    ],
    caption: "a".repeat(300),
  })!;
  assert.equal(s.hook.length, 24);
  assert.deepEqual(s.steps, [{ do: "fill", target: "#name", value: "やまだ" }, { do: "click", target: "回す" }, { do: "wait", ms: 3000 }, { do: "wait", ms: 800 }]);
  assert.equal(s.caption.length, 200);
  // 押す所がない・形が違うものは使わない
  assert.equal(parsePlayScript({ steps: [{ do: "wait", ms: 500 }] }), null);
  assert.equal(parsePlayScript({ hook: "x" }), null);
  // 手順は決めた数まで
  assert.equal(parsePlayScript({ hook: "h", caption: "c", steps: Array.from({ length: 20 }, () => ({ do: "click", target: "回す" })) })!.steps.length, Math.min(PLAY_STEPS_MAX, 10)); // 押す手順は1つ約1.2秒なので、15秒に入るのは10まで（#66 の動画で短くした。前は1.6秒・7つまで）
  // 動画の長さは上限（15秒）まで。超える分の手順は切る（PR #86 の ai-review の指摘）
  const long = parsePlayScript({ hook: "h", caption: "c", steps: [{ do: "click", target: "回す" }, ...Array.from({ length: 9 }, () => ({ do: "wait", ms: 3000 }))] })!;
  assert.deepEqual(long.steps.map((x) => x.do), ["click", "wait", "wait", "wait"]);
  assert.ok(playSeconds(long.steps) <= PLAY_SECONDS_MAX);
  // 待つだけで上限に達し、押す所まで届かない台本は使わない
  assert.equal(parsePlayScript({ hook: "h", caption: "c", steps: [...Array.from({ length: 5 }, () => ({ do: "wait", ms: 3000 })), { do: "click", target: "回す" }] }), null);
  // 一言と投稿文の案が欠けた台本は使わない（PR #86 の3回目の ai-review の指摘）
  const steps = [{ do: "click", target: "回す" }];
  assert.equal(parsePlayScript({ caption: "c", steps }), null);
  assert.equal(parsePlayScript({ hook: " ", caption: "c", steps }), null);
  assert.equal(parsePlayScript({ hook: "h", caption: 3, steps }), null);
  // 作る人向けのタグだけの投稿文は、外すと空になるので、欠けた台本として扱う（PR #446 の ai-review の指摘）
  assert.equal(parsePlayScript({ hook: "h", caption: "#個人開発 #GameDev", steps }), null);
  assert.ok(parsePlayScript({ hook: "h", caption: "c", steps }));
  // 動画のファイル名は決めた形だけ（ほかの場所のファイルを返さない）
  assert.ok(playVideoPath("play-12-1763380000000.mp4"));
  assert.ok(playVideoPath("play-12-1763380000000123456.mp4"));
  assert.equal(playVideoPath("../play-1-2.mp4"), null);
  assert.equal(playVideoPath("record-1.mp4"), null);
});

test("遊ぶ様子の動画: 台本どおりに入れて押し、縦長の動画とコマを作る。見つからない所は飛ばして知らせる（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  const html = `<input id="name" placeholder="あなたの名前"><button id="go">回す</button><div id="r"></div>
<script>document.getElementById("go").onclick=()=>{document.getElementById("r").textContent="今日から「"+(document.getElementById("name").value||"あなた")+"」だ";};</script>`;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "play-")), "v.mp4");
  const r = await renderPlay({ hook: "名前を入れると改名される", caption: "", steps: [{ do: "fill", target: "#name", value: "やまだ" }, { do: "click", target: "回す" }, { do: "click", target: "ないボタン" }] }, html, {}, "改名スロット", out);
  assert.equal(r.done, 2);
  // 見つからなかったときは、見えているボタンの名前を添える（#66 の動画）
  assert.deepEqual(r.failed, ["3番目の「ないボタン」が見つからなかった（見えているボタン: 回す）"]);
  assert.equal(r.shots.length, 3);
  assert.ok(fs.statSync(out).size > 10_000);
  // 真ん中の手順が見つからなくても、途中のコマは撮り、コマは最初・途中・最後の3枚にそろう（PR #86 の ai-review の指摘）
  const r2 = await renderPlay({ hook: "x", caption: "", steps: [{ do: "click", target: "回す" }, { do: "click", target: "ないボタン" }, { do: "wait", ms: 300 }] }, html, {}, "改名スロット", out.replace("v.mp4", "v2.mp4"));
  assert.equal(r2.shots.length, 3);
  // 同じ文字のボタンが2つあり、先頭が隠れていても、見えている方を押す（PR #86 の3回目の ai-review の指摘）
  const twin = `<button style="display:none">回す</button><button id="v">回す</button><div id="o"></div><script>document.getElementById("v").onclick=()=>{document.getElementById("o").textContent="押せた";};</script>`;
  const r4 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "回す" }] }, twin, {}, "二つ", out.replace("v.mp4", "v4.mp4"));
  assert.equal(r4.done, 1);
  assert.deepEqual(r4.failed, []);
  // 幅で並びを変えるツールも、スマホの並び（360px 幅）で動かす（PR #86 の2回目の ai-review の指摘）
  const responsive = `<style>.narrow{display:none}@media (max-width:500px){.wide{display:none}.narrow{display:block}}</style>
<div class="wide"><button>PCで回す</button></div><div class="narrow"><button id="sp">スマホで回す</button></div><div id="w"></div>
<script>document.getElementById("sp").onclick=()=>{document.getElementById("w").textContent="幅 "+innerWidth;};</script>`;
  const r3 = await renderPlay({ hook: "x", caption: "", steps: [{ do: "click", target: "スマホで回す" }] }, responsive, {}, "幅", out.replace("v.mp4", "v3.mp4"));
  assert.equal(r3.done, 1);
  assert.deepEqual(r3.failed, []);
  // 入れられない入力欄は短い時間で諦め、録画は15秒を超えない（PR #86 のマージ後の ai-review の指摘）
  const locked = `<input id="n" disabled><button id="go">回す</button>`;
  const t0 = Date.now();
  const r5 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "fill", target: "#n", value: "やまだ" }, { do: "click", target: "回す" }] }, locked, {}, "止め", out.replace("v.mp4", "v5.mp4"));
  assert.equal(r5.done, 1);
  assert.match(r5.failed[0] ?? "", /1番目の「#n」を操作できなかった/);
  assert.ok(Date.now() - t0 < 20_000, `かかった時間 ${Date.now() - t0}ms`);
  // 台本の見積もりを超える手順は、録画の途中で打ち切る（コマは3枚そろう）
  const r6 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "回す" }, ...Array.from({ length: 6 }, () => ({ do: "wait" as const, ms: 3000 }))] }, locked, {}, "長い", out.replace("v.mp4", "v6.mp4"));
  assert.deepEqual(r6.failed, [], "待つ手順だけが切れたときは、失敗にしない（結果が映ったかは最後のコマで確かめる。12/8 に #83 で分かった）");
  assert.equal(r6.shots.length, 3);
  const dur = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out.replace("v.mp4", "v6.mp4")], { encoding: "utf8" });
  if (dur.status === 0) assert.ok(Number(dur.stdout) <= 15.1, `動画の長さ ${dur.stdout.trim()}秒`);
  // 押す手順が切れたときは、失敗として知らせる
  const r8 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "回す" }, ...Array.from({ length: 4 }, () => ({ do: "wait" as const, ms: 3000 })), { do: "click", target: "回す" }] }, locked, {}, "長い", out.replace("v.mp4", "v8.mp4"));
  assert.ok(r8.failed.some((x) => /15秒に収めるため/.test(x)), r8.failed.join(" / "));
  // 押せないボタンで操作が見積もりより遅れても、動画は15秒で切る（PR #87 の ai-review の指摘）
  const covered = `<button id="go">回す</button><div style="position:fixed;inset:0;background:rgba(0,0,0,.01)"></div>`;
  const r7 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "wait", ms: 3000 }, { do: "wait", ms: 3000 }, { do: "wait", ms: 2400 }, { do: "click", target: "回す" }, { do: "wait", ms: 300 }] }, covered, {}, "覆い", out.replace("v.mp4", "v7.mp4"));
  assert.ok(r7.failed.some((x) => /操作できなかった/.test(x)), r7.failed.join(" / "));
  const dur7 = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out.replace("v.mp4", "v7.mp4")], { encoding: "utf8" });
  if (dur7.status === 0) assert.ok(Number(dur7.stdout) <= 15.1, `動画の長さ ${dur7.stdout.trim()}秒`);
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", out], { encoding: "utf8" });
  if (probe.status === 0) assert.equal(probe.stdout.trim(), "1080,1920");
});

test("遊ぶ様子の動画（PR #86 の ai-review の指摘）: 作っている途中に頼んでも断らず、順番に作る", async () => {
  // 案件がないので、どちらも順番に「作れない」で終わる（「いま別の動画を作っています」で断らない）
  const [a, b] = await Promise.allSettled([makePlayVideo(999_001), makePlayVideo(999_002)]);
  for (const x of [a, b]) {
    assert.equal(x.status, "rejected");
    assert.match(String((x as PromiseRejectedResult).reason), /動くツールの案件だけ/);
  }
  // 前のものが失敗しても、次は動く
  await assert.rejects(makePlayVideo(999_003), /動くツールの案件だけ/);
});

test("コマの確かめの答え（PR #86 の3回目の ai-review の指摘）: 読めない答えは問題なしにせず、確かめられなかったとして残す", () => {
  assert.deepEqual(parsePlayCheck('```json\n{"issues":[]}\n```'), { ok: true, issues: [] });
  assert.deepEqual(parsePlayCheck('{"issues":["結果が見えない"]}'), { ok: false, issues: ["結果が見えない"] });
  for (const bad of ["", "問題ありません", '{"issues":', '{"result":"ok"}', '{"issues":[null]}', '{"issues":[1]}', '{"issues":["x", 2]}']) {
    const c = parsePlayCheck(bad);
    assert.equal(c.ok, false, bad);
    assert.match(c.issues[0], /確かめの答えを読めなかった/);
  }
});

test("遊ぶ様子の動画の台本（#62 で運営者が見つけた）: ドラッグの手順を読む。動かさないドラッグは使わず、ドラッグだけの台本も使える", () => {
  const s = parsePlayScript({
    hook: "h", caption: "c",
    steps: [
      { do: "drag", target: " #paper ", dx: 0.3, dy: -2, from: [0.2, 1.5] },
      { do: "drag", target: "#paper", dx: 0, dy: 0 },
      { do: "drag", target: "#paper", dx: "x", dy: 0.4, from: "真ん中" },
      { do: "drag", target: "", dx: 0.5 },
    ],
  })!;
  assert.deepEqual(s.steps, [
    { do: "drag", target: "#paper", dx: 0.3, dy: -1, from: [0.2, 1] },
    { do: "drag", target: "#paper", dx: 0, dy: 0.4 },
  ]);
  // ドラッグは1つ約1.9秒
  assert.ok(Math.abs(playSeconds(s.steps) - (0.7 + 1.9 * 2 + 2.2)) < 1e-9);
});

test("遊ぶ様子の動画の台本（12/27 に運営者が指摘）: 円や渦は path で1筆になぞれる。点は 0〜1 にそろえ、動かさない線は使わない", () => {
  const circle = [[0.5, 0.2], [0.8, 0.5], [0.5, 0.8], [0.2, 0.5], [0.5, 0.2]];
  const s = parsePlayScript({
    hook: "h", caption: "c",
    steps: [
      { do: "drag", target: "canvas", path: circle, ms: 1200 },
      { do: "drag", target: "canvas", path: [[0.5, 1.4], [-1, 0.5]] },
      { do: "drag", target: "canvas", path: [[0.5, 0.5], [0.505, 0.5]] },
      { do: "drag", target: "canvas", path: Array.from({ length: 40 }, (_, k) => [k / 40, 0.5]) },
      { do: "drag", target: "canvas", path: [[0.5, 0.5], "x"], dx: 0.5 },
      { do: "drag", target: "canvas", path: Array.from({ length: DRAG_PATH_MAX }, (_, k) => [k / DRAG_PATH_MAX, 0.5]), ms: 99999 },
      { do: "drag", target: "canvas", path: [[0, 0.5], [1, 0.5]], ms: 0 },
    ],
  })!;
  assert.deepEqual(s.steps[0], { do: "drag", target: "canvas", path: circle, ms: 1200 });
  assert.deepEqual(s.steps[1], { do: "drag", target: "canvas", path: [[0.5, 1], [0, 0.5]] });
  // 点が多すぎる・形の違う点がある path は、切ったり真っすぐに替えたりせず、その手順を使わない
  assert.equal(s.steps.length, 4);
  assert.equal(s.steps[2].path!.length, DRAG_PATH_MAX);
  assert.equal(s.steps[2].ms, 3000);
  // ms の 0 は、下限の300にする
  assert.equal(s.steps[3].ms, 300);
  // なぞる長さは 1秒＋ms（書かなければ path は1.5秒）
  assert.ok(Math.abs(playSeconds([s.steps[0]]) - (0.7 + 2.2 + 2.2)) < 1e-9);
  assert.ok(Math.abs(playSeconds([s.steps[1]]) - (0.7 + 2.5 + 2.2)) < 1e-9);
  // 点を滑らかにつなぐ: 始まりと終わりは最初と最後の点、途中は円の上（45度ごとの8点なら、真ん中からの距離がほぼ同じ）
  const ring = Array.from({ length: 9 }, (_, k) => [0.5 + 0.3 * Math.sin((Math.PI * k) / 4), 0.5 - 0.3 * Math.cos((Math.PI * k) / 4)] as [number, number]);
  const at = pathSampler(ring);
  assert.deepEqual(at(0), ring[0]);
  assert.ok(Math.hypot(at(1)[0] - 0.5, at(1)[1] - 0.2) < 1e-9);
  for (const t of [0.0625, 0.19, 0.31, 0.44, 0.56, 0.69, 0.81, 0.94]) {
    const [x, y] = at(t);
    const r = Math.hypot(x - 0.5, y - 0.5);
    assert.ok(r > 0.28 && r < 0.32, `t=${t} r=${r}`);
  }
  // 2点なら真っすぐ
  assert.deepEqual(pathSampler([[0, 0], [1, 1]])(0.5), [0.5, 0.5]);
  // 枠の外へふくらむ所は、枠の端に寄せてから長さを測る（端で同じ所に止まらず、等速で進む）
  const edge = pathSampler([[0.5, 0.2], [1, 0.4], [1, 0.6], [0.5, 0.8]], ([x, y]) => [Math.min(x, 1), y]);
  const xs = Array.from({ length: 21 }, (_, k) => edge(k / 20));
  assert.ok(xs.every(([x]) => x <= 1));
  for (let k = 1; k < xs.length; k++) assert.ok(Math.hypot(xs[k][0] - xs[k - 1][0], xs[k][1] - xs[k - 1][1]) > 0.01, `k=${k}`);
});

test("遊ぶ様子の動画（12/27 に運営者が指摘）: path のなぞりは、1回押したまま曲線を描いて離す。録る画面は幅360px・画素2倍で、ツールの中の画素も細かい（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  // 押してから離すまでに通った点から、真ん中のまわりを何周したかを出す。1回押したまま1周し、ツールの中の画素が2倍・幅360pxのときだけ「閉じた」が押せる
  const html = `<div id="pad" style="width:300px;height:300px;background:#eee;touch-action:none"></div><button id="ok" disabled>閉じた</button>
<script>var p=document.getElementById("pad"),downs=0,pts=[];
p.addEventListener("pointerdown",function(e){downs++;pts=[[e.offsetX,e.offsetY]]});
p.addEventListener("pointermove",function(e){if(e.buttons)pts.push([e.offsetX,e.offsetY])});
p.addEventListener("pointerup",function(){var turn=0;for(var i=1;i<pts.length;i++){var a=Math.atan2(pts[i-1][1]-150,pts[i-1][0]-150),b=Math.atan2(pts[i][1]-150,pts[i][0]-150),d=b-a;if(d>Math.PI)d-=2*Math.PI;if(d<-Math.PI)d+=2*Math.PI;turn+=d}
var laps=Math.abs(turn)/(2*Math.PI);document.getElementById("ok").disabled=!(downs===1&&laps>0.9&&laps<1.1&&devicePixelRatio===2&&innerWidth===360)});</script>`;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "play-")), "c.mp4");
  const r = await renderPlay({ hook: "1周なぞる", caption: "c", steps: [{ do: "drag", target: "#pad", path: [[0.5, 0.15], [0.85, 0.5], [0.5, 0.85], [0.15, 0.5], [0.5, 0.15]], ms: 1200 }, { do: "click", target: "閉じた" }] }, html, {}, "なぞる", out);
  assert.deepEqual(r.failed, []);
  assert.equal(r.done, 2);
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", out], { encoding: "utf8" });
  if (probe.status === 0) assert.equal(probe.stdout.trim(), "1080,1920");
});

test("遊ぶ様子の動画（#62 で運営者が見つけた）: ドラッグで動かすと押せるようになるボタンも、台本どおりに動かして押せる（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  // 押さえた所からの相対で動く板。動かすまで「決める」は押せない
  const html = `<div id="board" style="position:relative;width:300px;height:300px;background:#eee;touch-action:none"><div id="dot" style="position:absolute;left:20px;top:20px;width:30px;height:30px;border-radius:50%;background:#000"></div></div>
<button id="ok" disabled>決める</button><div id="out"></div>
<script>var b=document.getElementById("board"),d=document.getElementById("dot"),x=20,y=20,s=null;
b.addEventListener("pointerdown",function(e){s={x:e.clientX,y:e.clientY,ox:x,oy:y};b.setPointerCapture(e.pointerId)});
b.addEventListener("pointermove",function(e){if(!s)return;x=s.ox+e.clientX-s.x;y=s.oy+e.clientY-s.y;d.style.left=x+"px";d.style.top=y+"px";document.getElementById("ok").disabled=false});
b.addEventListener("pointerup",function(){s=null});
document.getElementById("ok").onclick=function(){document.getElementById("out").textContent="置いた "+Math.round(x)+","+Math.round(y)};</script>`;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "play-")), "d.mp4");
  const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "決める" }, { do: "drag", target: "#board", dx: 0.4, dy: 0.2 }, { do: "click", target: "決める" }] }, html, {}, "置く", out);
  // 動かす前の「決める」は押せず、動かしたあとは押せる
  assert.match(r.failed.join(" / "), /1番目の「決める」を操作できなかった/);
  assert.equal(r.failed.length, 1);
  assert.equal(r.done, 2);
  assert.equal(r.shots.length, 3);
  // 押さえる位置が右下の端（from: [1, 1]）でも、その要素を押さえて動かせる（PR #95 の ai-review の指摘）
  const corner = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "drag", target: "#board", dx: -0.3, dy: -0.3, from: [1, 1] }, { do: "click", target: "決める" }] }, html, {}, "置く", out.replace("d.mp4", "d2.mp4"));
  assert.deepEqual(corner.failed, []);
  assert.equal(corner.done, 2);
});

test("遊ぶ様子の動画の早送り（#66 の動画で、運営者が早送りで直すと決めた）: 待つ手順に倍速を付けられ、動画の長さは ms÷倍速で見積もる", () => {
  const s = parsePlayScript({
    hook: "h", caption: "c",
    steps: [
      { do: "click", target: "焼く" },
      { do: "wait", ms: 8000, fast: 4 },
      { do: "wait", ms: 99_999, fast: FAST_MAX },
    ],
  })!;
  assert.deepEqual(s.steps, [
    { do: "click", target: "焼く" },
    { do: "wait", ms: 8000, fast: 4 },
    { do: "wait", ms: FAST_WAIT_MAX, fast: FAST_MAX },
  ]);
  // 決めた倍速でないものは、ふつうの待ち（3秒まで）にする
  // 早送りの短い方の下限は、ふつうの待ちと同じ0.3秒（PR #104 の ai-review の指摘）
  const short = parsePlayScript({ hook: "h", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "wait", ms: 300, fast: 2 }, { do: "wait", ms: 100, fast: 2 }] })!;
  assert.deepEqual(short.steps.slice(1), [{ do: "wait", ms: 300, fast: 2 }, { do: "wait", ms: 300, fast: 2 }]);
  // 時間を書き忘れた早送りは、ふつうの待ちと同じ0.8秒（倍速を付けただけで待つ時間が変わらないように。PR #104 の ai-review の指摘）
  assert.deepEqual(parsePlayScript({ hook: "h", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "wait", fast: 4 }] })!.steps[1], { do: "wait", ms: 800, fast: 4 });
  const odd = parsePlayScript({ hook: "h", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "wait", ms: 8000, fast: 1.5 }, { do: "wait", ms: 8000, fast: 99 }] })!;
  assert.deepEqual(odd.steps.slice(1), [{ do: "wait", ms: 3000 }, { do: "wait", ms: 3000 }]);
  // 早送りの待ちは、動画では ms÷倍速の長さ（重いツールでは描き直しの分だけ長くなるので、速いほど大きな余裕を見る）
  assert.equal(fastSlack(4), 1.24);
  assert.ok(Math.abs(playSeconds(s.steps.slice(0, 3)) - (0.7 + 1.2 + 2 * fastSlack(4) + (FAST_WAIT_MAX / FAST_MAX / 1000) * fastSlack(FAST_MAX) + 2.2)) < 1e-9);
  // 早送りなら、ふつうでは15秒に入らない長い待ちも入る
  assert.equal(parsePlayScript({ hook: "h", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "wait", ms: 12_000, fast: 6 }, { do: "click", target: "返す" }] })!.steps.length, 3);
});

test("遊ぶ様子の動画の早送り: ツールの中では ms の時間が進み、15秒に入らない待ちのあとの操作まで届く。枠の下の端に半分出ている所も、見える所へ動かしてからなぞる（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  // 「焼く」から12秒たつと「返す」が押せるようになる（ツールのタイマーとアニメーションの合図で数える）
  const html = `<button id="go">焼く</button><button id="flip" disabled>返す</button><div id="out"></div>
<script>document.getElementById("go").onclick=function(){var t0=performance.now();setTimeout(function(){document.getElementById("flip").disabled=false},12000);
(function f(){document.getElementById("out").textContent=Math.floor((performance.now()-t0)/1000)+"秒";requestAnimationFrame(f)})()};
document.getElementById("flip").onclick=function(){document.getElementById("out").textContent="焼けた"};</script>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-"));
  const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "wait", ms: 12_000, fast: 6 }, { do: "wait", ms: 300, fast: 8 }, { do: "click", target: "返す" }] }, html, {}, "焼く", path.join(dir, "f.mp4"));
  // 録画は15秒を超える手順を切る（failed に残る）ので、切られずに「返す」まで押せたことが、12秒の待ちが早送りで済んだしるし
  assert.deepEqual(r.failed, []);
  assert.equal(r.done, 2);
  // 枠（高さ500）の下の端に、上の少しだけ出ているなぞり面。真ん中を押さえると枠の外になるので、見える所へ動かしてからなぞる
  const pad = `<div style="height:470px">上の部分</div><div id="pad" style="height:200px;background:#eee;touch-action:none"></div><button id="ok" disabled>とじる</button>
<script>var p=document.getElementById("pad");p.addEventListener("pointerdown",function(e){p.setPointerCapture(e.pointerId);p.dataset.on="1"});
p.addEventListener("pointermove",function(){if(p.dataset.on)document.getElementById("ok").disabled=false});p.addEventListener("pointerup",function(){p.dataset.on=""});</script>`;
  const r2 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "drag", target: "#pad", dx: 0.6 }, { do: "click", target: "とじる" }] }, pad, {}, "なぞる", path.join(dir, "p.mp4"));
  assert.deepEqual(r2.failed, []);
  assert.equal(r2.done, 2);
});

test("遊ぶ様子の動画（#66 の動画で運営者が見つけた）: 下の帯のツール名は「―」より前だけにする", () => {
  assert.equal(bandTitle("ひだ包み職人 ― 餃子を包んで、焼いて、羽根を咲かせる"), "ひだ包み職人");
  assert.equal(bandTitle("余白の重心検査"), "余白の重心検査");
  assert.equal(bandTitle("―"), "―");
});

test("遊ぶ様子の動画（#66 の動画で運営者が見つけた）: 文字で探すときは押せる所だけを押し、見つからなければ見えているボタンの名前を添える（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  // 上に手順の表示（押せない文字「焼く」）、下にボタン「焼きへ（1個）」。ボタンは JS で作る
  const html = `<div id="steps">包む → <span>焼く</span> → 返す</div><div id="ops"></div><div id="out"></div><div style="cursor:pointer" id="card">カードを引く</div>
<script>var b=document.createElement("button");b.type="button";b.textContent="焼きへ（1個）";b.onclick=function(){document.getElementById("out").textContent="焼いた"};document.getElementById("ops").appendChild(b);
document.getElementById("card").onclick=function(){document.getElementById("out").textContent="引いた"};</script>`;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "play-")), "k.mp4");
  const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "焼く" }, { do: "click", target: "焼きへ" }, { do: "click", target: "カードを引く" }] }, html, {}, "焼く", out);
  // 押せない文字「焼く」は押したことにせず、見えているボタンの名前を添えて知らせる
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /1番目の「焼く」が見つからなかった（見えているボタン: 焼きへ（1個））/);
  // ボタンの文字の一部・指の形のカーソルの所は、今までどおり押せる
  assert.equal(r.done, 2);
  // なぞる手順は、押せる所でない帯の中の文字からでも、今までどおり探せる（PR #106 の ai-review の指摘）
  const strip = `<div id="pad" style="height:120px;background:#eee;touch-action:none;cursor:ew-resize"><p>右へなぞる</p></div><button id="ok" disabled>とじる</button>
<script>var p=document.getElementById("pad");p.addEventListener("pointerdown",function(e){p.setPointerCapture(e.pointerId);p.dataset.on="1"});
p.addEventListener("pointermove",function(){if(p.dataset.on)document.getElementById("ok").disabled=false});p.addEventListener("pointerup",function(){p.dataset.on=""});</script>`;
  const r2 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "drag", target: "右へなぞる", dx: 0.5 }, { do: "click", target: "とじる" }] }, strip, {}, "なぞる", out.replace("k.mp4", "k2.mp4"));
  assert.deepEqual(r2.failed, []);
  assert.equal(r2.done, 2);
  // 入力欄の形のボタン・画像だけのボタンの名前も添える。なぞる所が見つからないときは添えない（PR #106 の ai-review の指摘）
  const forms = `<input type="button" value="はじめる"><button><img alt="もう一度" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="  width="20" height="20"></button><button aria-label="閉じる">×</button><span id="lb">設定</span><button aria-labelledby="lb">⚙</button><div role="menuitem">メニューを開く</div><div id="pad" style="height:80px;background:#eee"></div>`;
  const r3 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "ないボタン" }, { do: "drag", target: "#ないなぞり面", dx: 0.5 }, { do: "click", target: "はじめる" }] }, forms, {}, "形", out.replace("k.mp4", "k3.mp4"));
  // 名前は正式な名前（aria-labelledby・aria-label）を表の文字より先に使う（PR #106 の ai-review の指摘）
  assert.equal(r3.failed[0], "1番目の「ないボタン」が見つからなかった（見えているボタン: はじめる・もう一度・閉じる・設定）");
  // 同じ文字の押せない見出しが10個より多くても、そのあとの押せる所を見落とさない（PR #106 の ai-review の指摘）
  const many = `${"<p>次へ進む</p>".repeat(12)}<div id="n" style="cursor:pointer">次へ進む</div><div id="o"></div><script>document.getElementById("n").onclick=function(){document.getElementById("o").textContent="進んだ"};</script>`;
  const r6 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "次へ進む" }] }, many, {}, "多い", out.replace("k.mp4", "k6.mp4"));
  assert.deepEqual(r6.failed, []);
  assert.equal(r6.done, 1);
  // JS で onclick を付けた div（指の形のカーソルなし）の中の文字も押せる（PR #106 の ai-review の指摘）
  const jsClick = `<div id="c"><span>カードを開く</span></div><div id="o"></div><script>document.getElementById("c").onclick=function(){document.getElementById("o").textContent="開いた"};</script>`;
  const r5 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "カードを開く" }] }, jsClick, {}, "JS", out.replace("k.mp4", "k5.mp4"));
  assert.deepEqual(r5.failed, []);
  assert.equal(r5.done, 1);
  // 押せる役の印（menuitem）の要素は、指の形のカーソルでなくても、文字で押せる（PR #106 の ai-review の指摘）
  const r4 = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "メニューを開く" }] }, forms, {}, "形", out.replace("k.mp4", "k4.mp4"));
  assert.deepEqual(r4.failed, []);
  assert.equal(r4.done, 1);
  assert.equal(r3.failed[1], "2番目の「#ないなぞり面」が見つからなかった");
});

test("遊ぶ様子の動画（#66 の動画で運営者が見つけた）: 確かめ用のコマでは、押す所を示す赤い丸を消して撮る（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) { await browser.close(); return t.skip("ffmpeg がありません"); }
  // 枠いっぱいの青いボタン。押したあとの途中のコマで、ボタンの真ん中（赤い丸が残っている所）の色を見る
  const html = `<style>html,body{margin:0}</style><button id="b" style="position:absolute;left:0;top:0;width:360px;height:200px;border:0;background:#0000ff">押す</button>`;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "play-")), "f.mp4");
  const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "押す" }, { do: "wait", ms: 300 }] }, html, {}, "丸", out);
  assert.equal(r.done, 1);
  const page = await browser.newPage();
  const at = async (shot: Buffer, x: number, y: number) => page.evaluate(async ({ src, x, y }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const g = c.getContext("2d")!;
    g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
  }, { src: `data:image/jpeg;base64,${shot.toString("base64")}`, x, y });
  // ボタンの真ん中は、枠の上端（270px）＋ ボタンの高さの半分（100px）× 3倍
  const [red, , blue] = await at(r.shots[1], 540, 270 + 300);
  await browser.close();
  assert.ok(red < 80 && blue > 180, `途中のコマのボタンの真ん中の色 ${red},${blue}（赤い丸が残っていない青のはず）`);
});

test("遊ぶ様子の動画を作り直すとき（運営者が決めた）: 同じ版のいちばん新しい動画に残った指摘だけを、次の台本に渡す", () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('作り直し', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const add = (version: number, ok: number, issues: string[]) => db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok) VALUES (?, ?, 'f.mp4', 'h', 'c', '{}', ?, ?)").run(pid, version, JSON.stringify({ ok: !!ok, issues }), ok);
  assert.deepEqual(lastPlayIssues(pid, 1), [], "動画がなければ空");
  add(1, 0, ["最後まで届かない"]);
  assert.deepEqual(lastPlayIssues(pid, 1), ["最後まで届かない"]);
  assert.deepEqual(lastPlayIssues(pid, 2), [], "別の版の指摘は渡さない");
  add(1, 1, []);
  assert.deepEqual(lastPlayIssues(pid, 1), [], "いちばん新しい動画が問題なしなら渡さない");
});

test("遊ぶ様子の動画を作り直すとき（PR #171 の ai-review の指摘）: Claude Code の台本の一言は、運営者の指示があるときだけ書き直させる", () => {
  assert.equal(keepGivenHook({ hook: "回して遊ぶ" }, undefined), true);
  assert.equal(keepGivenHook({ hook: "回して遊ぶ" }, "  "), true, "空白だけの指示は、指示なしと同じ");
  assert.equal(keepGivenHook({ hook: "回して遊ぶ" }, "最後の結果まで映す"), false);
  assert.equal(keepGivenHook({}, undefined), false, "一言のない台本は、もともと書かせる");
  assert.equal(keepGivenHook(undefined, undefined), false);
});

// 12/8: 作った動画23本のうち16本が確かめに落ちていた。落ちた動画を調べて見つけた4つの原因を、運営者が「4つとも直す」と決めた

const toolProject = (html: string, version = 2) => {
  const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html, shareText: "x" } });
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp, lp_version) VALUES ('石割り ― 何が出る', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, ?)").run(lp, version).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, ?, ?)").run(pid, version, lp);
  return pid;
};
const maker: GivenPlay = { hook: "割ると何が出る？", steps: [{ do: "click", target: "割る" }, { do: "wait", ms: 1500 }] };
// AI と録画を差し替えて、どの台本で録画し、AI に何を渡したかを見る
const fakes = (o: { render?: string[][]; check?: string[][] } = {}) => {
  const writes: { issues: string[]; given?: GivenPlay; prev?: PlayScript }[] = [], renders: PlayScript[] = [];
  const deps: PlayDeps = {
    write: async (_p, _html, issues = [], opts = {}) => {
      writes.push({ issues, given: opts.given, prev: opts.prev });
      return { hook: opts.given?.hook ?? "AIの一言", caption: "投稿文", steps: opts.given?.steps ?? [{ do: "click", target: `AIの手順${writes.length}` }] };
    },
    render: async (script) => { const failed = o.render?.[renders.length] ?? []; renders.push(script); return { done: failed.length ? 0 : 1, failed, shots: [Buffer.from("a")] }; },
    check: async () => { const issues = o.check?.shift() ?? []; return { ok: !issues.length, issues }; },
  };
  return { deps, writes, renders };
};
const saved = (id: number) => {
  const v = db().prepare("SELECT ok, script, check_json FROM play_videos WHERE id = ?").get(id) as { ok: number; script: string; check_json: string };
  return { ok: v.ok, steps: (JSON.parse(v.script) as PlayScript).steps, issues: (JSON.parse(v.check_json) as { issues: string[] }).issues };
};

test("動画の台本の引き継ぎ: ツールを直したあとも、前の版の台本が今の版で動けば、その手順で録画する", async () => {
  const pid = toolProject("<p>v2</p>");
  savePlayScript(pid, "<p>v1</p>", maker);
  const f = fakes();
  const v = saved(await makeOnce(pid, undefined, undefined, f.deps));
  assert.deepEqual(f.renders.map((r) => r.steps), [maker.steps, maker.steps], "AI を呼ぶ前に1回試し、同じ手順で録画する");
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.writes[0].given, maker);
  assert.deepEqual([v.ok, v.steps], [1, maker.steps]);
  assert.equal(inheritedPlayScript(pid, 2, "<p>v2</p>")?.failed, false);
});

test("動画の台本の引き継ぎ: 今の版で動かなければ、その台本とできなかった手順を渡して AI に書き直させる", async () => {
  const pid = toolProject("<p>v2</p>");
  savePlayScript(pid, "<p>v1</p>", maker);
  const f = fakes({ render: [["1番目の「割る」が見つからなかった"]] });
  const v = saved(await makeOnce(pid, undefined, undefined, f.deps));
  assert.equal(f.writes[0].given, undefined);
  assert.deepEqual(f.writes[0].prev?.steps, maker.steps);
  assert.deepEqual(f.writes[0].issues, ["1番目の「割る」が見つからなかった"]);
  assert.deepEqual([v.ok, v.steps], [1, [{ do: "click", target: "AIの手順1" }]]);
});

test("動画の台本の引き継ぎ: 確かめに落ちたら AI に手順も直させ、同じ版ではもう使わない", async () => {
  const pid = toolProject("<p>v2</p>");
  savePlayScript(pid, "<p>v1</p>", maker);
  const f = fakes({ check: [["結果が見えない"], ["まだ見えない"]] });
  const v = saved(await makeOnce(pid, undefined, undefined, f.deps));
  assert.equal(f.writes[1].given, undefined, "撮り直しでは手順を決めつけない");
  assert.deepEqual(f.writes[1].issues, ["結果が見えない"]);
  assert.deepEqual([v.ok, v.issues], [0, ["まだ見えない"]]);
  assert.equal(inheritedPlayScript(pid, 2, "<p>v2</p>")?.failed, true);
  assert.equal(inheritedPlayScript(pid, 3, "<p>v3</p>")?.failed, false, "次の版では、また試す");
  // もう一度作ると、試しの録画をせず、AI が書く
  const again = fakes();
  await makeOnce(pid, undefined, undefined, again.deps);
  assert.deepEqual([again.renders.length, again.writes[0].given], [1, undefined]);
  // 運営者の指示があるときは、落ちた台本でも、書き直しの元として渡す（PR #355 の ai-review の指摘）
  const hinted = fakes();
  await makeOnce(pid, undefined, "結果を長く見せる", hinted.deps);
  assert.deepEqual([hinted.writes[0].given, hinted.writes[0].prev?.steps], [undefined, maker.steps]);
  // 台本を入れ直したら、落ちた印は消える
  savePlayScript(pid, "<p>v1</p>", maker);
  assert.equal(inheritedPlayScript(pid, 2, "<p>v2</p>")?.failed, false);
});

test("動画の台本の引き継ぎ: 落ちたことは、撮り直しが途中で失敗しても残る（PR #355 の ai-review の指摘）", async () => {
  const pid = toolProject("<p>v2</p>");
  savePlayScript(pid, "<p>v1</p>", maker);
  const f = fakes({ check: [["結果が見えない"]] });
  const write = f.deps.write;
  f.deps.write = async (...a) => { if (f.writes.length) throw new Error("AI の呼び出しに失敗"); return write(...a); };
  await assert.rejects(makeOnce(pid, undefined, undefined, f.deps), /AI の呼び出しに失敗/);
  assert.equal(inheritedPlayScript(pid, 2, "<p>v2</p>")?.failed, true);
});

test("動画の台本の引き継ぎ: 今の版の台本があればそれを使い、運営者の指示があれば、前の台本を元に AI が書き直す", async () => {
  const pid = toolProject("<p>v2</p>");
  savePlayScript(pid, "<p>v1</p>", maker);
  const hinted = fakes();
  await makeOnce(pid, undefined, "最後の結果を長く見せる", hinted.deps);
  assert.equal(hinted.renders.length, 1, "試しの録画はしない");
  assert.deepEqual([hinted.writes[0].given, hinted.writes[0].prev?.steps], [undefined, maker.steps]);
  const now: GivenPlay = { hook: "今の版", steps: [{ do: "click", target: "今のボタン" }] };
  savePlayScript(pid, "<p>v2</p>", now);
  const f = fakes({ check: [["直す所"]] });
  await makeOnce(pid, undefined, undefined, f.deps);
  assert.deepEqual(f.writes.map((w) => w.given), [now, now], "今の版の台本は、撮り直しでも手順を変えない");
});

test("動画の台本を書く AI には、手順を書くときツールの全文を渡す。時間の決まりは、書く AI と確かめる AI で同じ", () => {
  const html = "a".repeat(64_000);
  assert.equal(playHtmlFor(html, false).length, 64_000);
  assert.equal(playHtmlFor(html, true).length, 30_000);
  assert.match(PLAY_TIME_RULE, /15秒まで.*click 1\.2秒.*drag 1\.9秒.*1回3000msまで/);
  const sys = playCheckSystem();
  assert.ok(sys.includes(PLAY_TIME_RULE));
  assert.match(sys, /幅360px・高さ510px/);
  assert.match(sys, /要素を隠す・画面を切り取ることはできない/);
  assert.match(sys, /いちばん見せたい場面.*結果が見えていないとはしない/);
  // わざと失敗したオチで終わる動画も、結果が見えているとみなす（台本の決まりで、最初はわざと失敗する。12/28 に #112 の動画が「0点」で落ちた）
  assert.match(sys, /わざと失敗した結果.*結果が見えているとみなす/);
  assert.match(playCheckSystem(true), /わざと失敗した結果.*結果が見えているとみなす/);
});

test("遊ぶ様子の動画: 最後の早送りが15秒に収まらなくても、入る分は早送りし、最後のコマは切ったあとの動画から取る（PR #355 の ai-review の指摘）", async (t) => {
  assert.deepEqual(waitWithin({ do: "wait", ms: 1500 }, 1), { do: "wait", ms: 1000 });
  assert.deepEqual(waitWithin({ do: "wait", ms: 500 }, 1), { do: "wait", ms: 500 });
  assert.deepEqual(waitWithin({ do: "wait", ms: 15_000, fast: 8 }, 1), { do: "wait", ms: Math.floor(8000 / fastSlack(8)), fast: 8 });
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がない");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-cut-"));
  const out = path.join(dir, "c.mp4");
  // 始めてから16秒（ツールの中の時間）で、画面が緑になる。早送りしなければ、15秒の動画の中では緑にならない
  const html = `<button>始める</button><script>document.querySelector("button").onclick=function(){setTimeout(function(){document.body.style.background="#00c000"},16000)}</script>`;
  try {
    const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "始める" }, { do: "wait", ms: 3000 }, { do: "wait", ms: 3000 }, { do: "wait", ms: 3000 }, { do: "wait", ms: 15_000, fast: 8 }] }, html, {}, "切る", out);
    assert.deepEqual(r.failed, []);
    assert.equal(r.shots.length, 3);
    // 最後のコマは、動画の終わりのコマと同じ
    const ref = path.join(dir, "ref.jpg");
    spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-threads", "1", "-sseof", "-0.3", "-i", out, "-frames:v", "1", "-q:v", "3", ref]);
    assert.ok(r.shots[2].equals(fs.readFileSync(ref)), "最後のコマが、動画の終わりのコマと違う");
    const px = spawnSync("ffmpeg", ["-loglevel", "error", "-i", ref, "-vf", "crop=2:2:540:1500,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).stdout;
    assert.ok(px[1] > 140 && px[0] < 90 && px[2] < 90, `早送りが届いていない（最後のコマの色 ${[...px].join(",")}）`);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["c.mp4", "ref.jpg"], "取り出したコマのファイルを残さない");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("遊ぶ様子の動画: スマホと同じく指で触る画面として録画する（パソコン向けの説明が映らない。#86）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がない");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-touch-"));
  // スマホ（hover なし）のときだけ出るボタンを押せ、パソコンのときだけ出るボタンは見つからない
  const html = `<style>.pc{display:none}@media (hover:hover){.pc{display:block}.sp{display:none}}</style><button class="pc">キーで遊ぶ</button><button class="sp">指で遊ぶ</button><div id="pad" style="height:120px;background:#ccc"></div><script>var n=0;document.getElementById("pad").onpointermove=function(e){if(e.buttons&&++n===4)this.innerHTML="<button>なぞれた</button>"}</script>`;
  try {
    const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "指で遊ぶ" }, { do: "drag", target: "#pad", dx: 0.4 }, { do: "click", target: "なぞれた" }, { do: "click", target: "キーで遊ぶ" }] }, html, {}, "触る", path.join(dir, "t.mp4"));
    assert.equal(r.done, 3, r.failed.join(" / "));
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0], /「キーで遊ぶ」が見つからなかった/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("遊ぶ様子の動画: 押したあとはマウスを枠の外へ逃がし、マウスが乗ったときだけ出る表示を残さない（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  // ボタンにマウスが乗っている間だけ、下の箱が赤くなる（#93 の星の吹き出しと同じ）
  const html = `<style>body{margin:0}#go{display:block;width:100%;height:80px}#box{height:400px;background:#0000ff}#go:hover+#box{background:#ff0000}</style><button id="go">回す</button><div id="box"></div>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "v.mp4");
  const r = await renderPlay({ hook: "x", caption: "", steps: [{ do: "click", target: "回す" }, { do: "wait", ms: 300 }] }, html, {}, "マウス", out);
  assert.equal(r.done, 1);
  // 最後のコマの、箱の真ん中の色を読む（帯の下 270px からツールの枠。枠は3倍に映る）
  const last = path.join(path.dirname(out), "last.jpg");
  fs.writeFileSync(last, r.shots.at(-1)!);
  const got = spawnSync("ffmpeg", ["-loglevel", "error", "-i", last, "-vf", "format=rgb24,crop=2:2:540:900", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
  const px = (got.stdout as Buffer).subarray(0, 3);
  assert.equal(px.length, 3, String(got.stderr));
  assert.ok(px[2] > 150 && px[0] < 100, `箱が青のまま（マウスが離れている）: rgb(${[...px].join(",")})`);
});

test("遊ぶ様子の動画を1コマずつ録る（#102 の3D の動画がカクついていた）: 動く画面は毎コマ変わり、同じ種なら同じ動き、間に合わなければふつうの録り方にする（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-step-"));
  // 重い描き（1コマごとに決まった量の計算をする。止めた時計では時刻で待てないので、回数で重くする）で、ツールの中の時刻を毎コマ大きく出すツール。乱数で決めた数も出す
  const html = `<div id="t" style="font-size:40px">0</div><div id="r" style="font-size:40px"></div><button>はじめる</button><script>
document.getElementById("r").textContent = String(Math.floor(Math.random() * 1e6));
(function f(){ var x = 0; for (var i = 0; i < 3e6; i++) x += Math.sqrt(i); document.getElementById("t").textContent = Math.round(performance.now()) + (x > 0 ? "" : "!"); requestAnimationFrame(f); })();
</script>`;
  try {
    const script = { hook: "x", caption: "c", steps: [{ do: "click" as const, target: "はじめる" }, { do: "wait" as const, ms: 1500 }] };
    const a = await renderPlay(script, html, { seed: 5 }, "時刻", path.join(dir, "a.mp4"));
    assert.equal(a.stepped, true);
    assert.equal(a.done, 1, a.failed.join(" / "));
    // 1秒30コマで、動いている画面は毎コマ変わる（ほぼ同じコマを除いても、ほとんど残る）
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-count_frames", "-show_entries", "stream=nb_read_frames,r_frame_rate,width,height", "-of", "csv=p=0", path.join(dir, "a.mp4")], { encoding: "utf8" });
    const [w, h, rate, frames] = probe.stdout.trim().split(",");
    assert.equal(`${w},${h},${rate}`, "1080,1920,30/1");
    const unique = spawnSync("ffmpeg", ["-i", path.join(dir, "a.mp4"), "-vf", "mpdecimate=hi=64*2:lo=64:frac=0.05", "-f", "null", "-"], { encoding: "utf8" });
    const kept = Number(/frame=\s*(\d+)/.exec(unique.stderr.split("frame=").length > 1 ? unique.stderr.slice(unique.stderr.lastIndexOf("frame=")) : "")?.[1] ?? NaN);
    assert.ok(kept >= Number(frames) * 0.8, `動いている画面なのに、変わったコマが ${kept}/${frames} しかない`);
    // 同じ種なら、乱数で決まる画面も同じ。違う種なら違う
    const b = await renderPlay(script, html, { seed: 5 }, "時刻", path.join(dir, "b.mp4"));
    const c = await renderPlay(script, html, { seed: 6 }, "時刻", path.join(dir, "c.mp4"));
    assert.ok(a.shots[0].equals(b.shots[0]), "同じ種なのに、最初の画面が違う");
    assert.ok(!a.shots[0].equals(c.shots[0]), "違う種なのに、最初の画面が同じ");
    // ツールのタイマーで押せるようになるボタンも、止めた時計を進めながら待って押せる（PR #513 の ai-review の指摘）
    const later = `<button id="g" disabled>はじめる</button><div id="o"></div><script>setTimeout(function(){document.getElementById("g").disabled=false},600);document.getElementById("g").onclick=function(){document.getElementById("o").textContent="押せた"}</script>`;
    const lr = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "#g" }, { do: "wait", ms: 300 }] }, later, { seed: 1 }, "あとで", path.join(dir, "l.mp4"));
    assert.equal(lr.stepped, true);
    assert.equal(lr.done, 1, lr.failed.join(" / "));
    // 決めた時間のうちに録り終えなければ、ふつうの録り方で録り直す（動画は作る）
    const slow = await renderPlay(script, html, { seed: 5, stepBudgetMs: 1 }, "時刻", path.join(dir, "d.mp4"));
    assert.equal(slow.stepped, false);
    assert.match(slow.fallback ?? "", /1コマずつ録る時間の上限/);
    assert.ok(fs.statSync(path.join(dir, "d.mp4")).size > 10_000);
    // 時刻で待つ書き方のツールは、止めた時計の上ではページが止まる。見張りで終えて、ふつうの録り方で録り直す
    const busy = `<div id="t">0</div><button onclick="var s=Date.now();while(Date.now()-s<50){}document.getElementById('t').textContent='押した'">はじめる</button>`;
    // 押すまでは録れる長さにして、押したあとに止まるところを見張りで終える
    const hang = await renderPlay(script, busy, { seed: 5, stepBudgetMs: 4000 }, "待つ", path.join(dir, "e.mp4"));
    assert.equal(hang.stepped, false);
    assert.match(hang.fallback ?? "", /ページが止まった/);
    assert.equal(hang.done, 1, hang.failed.join(" / "));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("遊ぶ様子の動画（12/28。PR #575 のあと #112 で分かった）: 画素2倍で1コマずつ録れなければ、画素1倍で1コマずつ録り直す（ブラウザと ffmpeg があるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がありません");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "play-dpr-"));
  // 画素2倍のときだけ、止めた時計の上で時刻を待って止まるツール（重くて間に合わない場面の代わり）。画素1倍ならふつうに動く
  const html = `<div id="o">まだ</div><button id="b">はじめる</button><script>
document.getElementById("b").onclick = function () {
  if (devicePixelRatio > 1) { var s = Date.now(); while (Date.now() - s < 50) {} }
  document.getElementById("o").textContent = "押した";
};</script>`;
  try {
    const r = await renderPlay({ hook: "x", caption: "c", steps: [{ do: "click", target: "はじめる" }, { do: "wait", ms: 400 }] }, html, { seed: 1, stepBudgetMs: 15000 }, "画素", path.join(dir, "p.mp4"));
    assert.equal(r.stepped, true, r.fallback);
    assert.equal(r.done, 1, r.failed.join(" / "));
    assert.match(r.lowRes ?? "", /画素2倍では時間に収まらなかった/);
    assert.equal(r.fallback, undefined);
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path.join(dir, "p.mp4")], { encoding: "utf8" });
    if (probe.status === 0) assert.equal(probe.stdout.trim(), "1080,1920");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
