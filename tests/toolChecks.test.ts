import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "../src/lib/freePage";
import { db } from "../src/lib/db";
import { TOOL_MIN_FPS, testIssues, testTool, uses3d } from "../src/lib/toolTest";
import { checkToolErrors, toolErrors } from "../src/lib/funnel";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { parseToolError, toolErrorDetail } from "../lp-site/src/lp/toolErrors";

// 運営者が実機で見つけた不具合（#72 で強く振っても雪がほとんど舞わない・X の中で下の操作が隠れる）を、公開前の自動テストで見つけられるようにした
// 本番で来た人の画面でツールが止まっても誰も気づけなかったので、ツールの中のエラーを集めて案件の画面と通知に出す（運営者が「1と2で」と決めた）

// 振ると大きな四角を描くツール（weak: 1つ前の値との差で測るので、強く振ってもほとんど反応しない）
const motionTool = (weak: boolean) => `<div id="v" style="width:300px;height:300px;background:#000"></div>
<button type="button" id="s">センサーで振る</button><button type="button" id="o">おしまい</button>
<script>
var last = null, g = null, n = 0;
document.getElementById("o").onclick = function () { document.getElementById("v").dataset.end = "1"; };
document.getElementById("s").onclick = function () {
  window.labMotion.request().then(function (st) {
    if (st !== "granted") return;
    addEventListener("labmotion", function (e) {
      var d = e.detail, m;
      ${weak
        ? "if (last) { m = Math.hypot(d.x - last.x, d.y - last.y); if (m > 10) n++; } last = d;"
        : "if (!g) g = { x: d.x, y: d.y }; g.x += (d.x - g.x) * 0.05; g.y += (d.y - g.y) * 0.05; m = Math.hypot(d.x - g.x, d.y - g.y); if (m > 5) n++;"}
      document.getElementById("v").style.background = n ? "hsl(" + (n * 37 % 360) + ",90%,60%)" : "#000";
    });
  });
};
</script>`;

test("公開前の自動テスト: 振って遊ぶツールは、振る動きを流して画面が変わるかを見る（弱い測り方を見つける）", async (t) => {
  const good = await testTool(motionTool(false), "test-motion-good");
  if (good.skipped) return t.skip(good.skipped);
  assert.equal(good.motion?.ok, true, JSON.stringify(good.motion));
  const weak = await testTool(motionTool(true), "test-motion-weak");
  assert.equal(weak.motion?.ok, false, JSON.stringify(weak.motion));
  assert.equal(weak.ok, false);
  assert.ok(testIssues(weak).some((x) => /振る動き/.test(x) && /重力をならした/.test(x)));
  // 「次へ」を何回か押してからセンサーに進むツールでも、センサーまで進んで確かめる（同じ名前のボタンも、画面が変わればまた押す。PR #125 の ai-review の指摘）
  const steps = `<div id="a">はじめ<button type="button" onclick="a.hidden=true;b.hidden=false">次へ</button></div>
<div id="b" hidden>つぎ<button type="button" onclick="b.hidden=true;c.hidden=false">次へ</button></div>
<div id="c" hidden>${motionTool(true)}</div>`;
  const stepped = await testTool(steps, "test-motion-steps");
  assert.equal(stepped.motion?.ok, false, JSON.stringify(stepped.motion));
  // 時計などの数字が動き続けるツールでも、同じボタンを押し続けずに先へ進む（画面の中身は数字を除いて比べる。PR #125 の ai-review の指摘）
  const clock = `<span id="t"></span><button type="button">もどる</button><button type="button" id="go">はじめる</button>
<script>setInterval(function () { document.getElementById("t").textContent = String(Date.now()); }, 50);
document.getElementById("go").onclick = function () { window.labMotion.request(); };</script>`;
  const ticking = await testTool(clock, "test-motion-clock");
  assert.ok(ticking.motion, "センサーまで進めなかった");
  // 読み込みのときに labMotion を変数に取っておくツール・読み込みのときに頼むツールも、頼んだと分かる（PR #125 の ai-review の指摘）
  const held = `<button type="button" id="go">はじめる</button>
<script>addEventListener("DOMContentLoaded", function () { var req = window.labMotion.request; document.getElementById("go").onclick = function () { req(); }; });</script>`;
  assert.ok((await testTool(held, "test-motion-held")).motion, "取っておいた labMotion で頼んだのを見逃した");
  const auto = `<p>あそぶ</p><script>addEventListener("load", function () { window.labMotion.request(); });</script>`;
  assert.ok((await testTool(auto, "test-motion-auto")).motion, "読み込みのときに頼んだのを見逃した");
  // 同じ画面に同じ名前のボタンが並び、1つ目で画面が変わらなくても、2つ目を押す（PR #125 の ai-review の指摘）
  const twins = `<div id="a"><button type="button">次へ</button><button type="button" onclick="a.hidden=true;c.hidden=false">次へ</button></div>
<div id="c" hidden>${motionTool(false)}</div>`;
  assert.ok((await testTool(twins, "test-motion-twins")).motion, "2つ目の「次へ」を押さなかった");
  // 動きのセンサーを使わないツールは、振りを確かめない
  const plain = await testTool(`<button type="button" onclick="this.textContent='押した'">押す</button>`, "test-motion-none");
  assert.equal(plain.motion, undefined);
});

test("公開前の自動テスト: 遊びの短いページのツールは、640px の画面で押す所が画面の下に出ていないかを見る", async (t) => {
  const tall = `<div style="height:900px">絵</div><button type="button" onclick="document.body.dataset.done='1';this.insertAdjacentText('afterend','押した')">ふる</button>`;
  const r = await testTool(tall, "test-tall-short", { short: true });
  if (r.skipped) return t.skip(r.skipped);
  assert.deepEqual(r.offscreen, ["ふる"]);
  assert.equal(r.ok, false);
  assert.ok(testIssues(r).some((x) => /640px/.test(x) && /「ふる」/.test(x)));
  // 入力欄なども、押す所と同じく見る（PR #125 の ai-review の指摘）
  const input = await testTool(`<div style="height:900px">絵</div><input placeholder="答え"><button type="button" onclick="document.body.dataset.done='1';this.insertAdjacentText('afterend','押した')">決める</button>`, "test-tall-input", { short: true });
  assert.deepEqual(input.offscreen, ["答え", "決める"]);
  // 入力すると画面の下に出てくるボタンも見る（押すときの自動のスクロールで見逃さない。PR #125 の ai-review の指摘）
  const reveal = await testTool(`<input placeholder="答え" oninput="document.getElementById('b').hidden=false"><div style="height:700px"></div><button type="button" id="b" hidden onclick="document.body.dataset.done='1';this.insertAdjacentText('afterend','押した')">決める</button>`, "test-reveal-short", { short: true });
  assert.deepEqual(reveal.offscreen, ["決める"]);
  // 紹介ページのあるツール（枠が中身の高さに伸びる）では見ない
  const long = await testTool(tall, "test-tall-long");
  assert.equal(long.offscreen, undefined);
  // 画面に収まっているもの・スクロールできる一覧の中のものは数えない
  const fit = await testTool(`<div style="height:300px">絵</div><div style="height:200px;overflow:auto"><div style="height:600px"></div><button type="button">一覧の下</button></div><button type="button" onclick="document.body.dataset.done='1';this.insertAdjacentText('afterend','押した')">ふる</button>`, "test-fit-short", { short: true });
  assert.deepEqual(fit.offscreen, []);
});

test("本番のエラー: ツールの中で起きたエラーの種類と行の番号を、読み込み中のものも含めて3つまで知らせる", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe><script>
      window.got = [];
      addEventListener("message", function (e) { if (e.data && e.data.__lab === "error") window.got.push(e.data); });
    </script>`);
    const tool = `<p>遊び</p>
<script>
null.x;
</script>
<script>window.run = function () { setTimeout(function () { undefined.y; }); setTimeout(function () { undefined.y; }); Promise.reject(new RangeError("r")); setTimeout(function () { throw new SyntaxError("s"); }); setTimeout(function () { throw new EvalError("e"); }); };</script>`;
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(tool));
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate("window.got"), [{ __lab: "error", name: "TypeError", line: 3 }]); // 読み込み中のエラーも、ツールのコードの行の番号で
    await page.frames()[1].evaluate("window.run()");
    await page.waitForTimeout(300);
    const got = (await page.evaluate("window.got")) as { name: string; line: number }[];
    assert.equal(got.length, 3); // 同じものは1回、全部で3つまで
    assert.deepEqual(got.map((x) => x.name).slice(0, 2), ["TypeError", "TypeError"]);
  } finally {
    await browser.close();
  }
});

test("本番のエラー: ページが受け取れるようになる前に起きたエラーも、ping でもう一度送る（PR #125 の ai-review の指摘）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe>`);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(`<script>\nnull.x;\n</script>`));
    await page.waitForTimeout(300); // 枠が読み込まれ、エラーが起きたあとに、受け取り口を付ける
    await page.evaluate(`window.got = []; addEventListener("message", function (e) { if (e.data && e.data.__lab === "error") window.got.push(e.data); }); document.getElementById("f").contentWindow.postMessage({ __lab: "ping" }, "*");`);
    await page.waitForTimeout(200);
    assert.deepEqual(await page.evaluate("window.got"), [{ __lab: "error", name: "TypeError", line: 2 }]);
    // Promise の失敗も、エラーの経路からツールのコードの行の番号を取り出す（PR #125 の ai-review の指摘）
    await page.evaluate(`window.got = [];`);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(`<p>遊び</p>\n<script>\nPromise.reject(new RangeError("r"));\n</script>`));
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate("window.got"), [{ __lab: "error", name: "RangeError", line: 3 }]);
  } finally {
    await browser.close();
  }
});

test("本番のエラー: 記録の形を確かめ、案件ごとにまとめ、増えたときだけ経過に残して知らせる", () => {
  assert.equal(toolErrorDetail("TypeError", 12), "TypeError.L12");
  assert.equal(toolErrorDetail("Type Error!", 0), "TypeError.L0");
  assert.equal(toolErrorDetail("", 3), null);
  assert.deepEqual(parseToolError("TypeError.L12"), { name: "TypeError", line: 12 });
  assert.deepEqual(parseToolError("Rejection.L0"), { name: "Rejection", line: null });
  assert.equal(parseToolError("TypeError.L12;drop"), null);
  assert.deepEqual(toolErrors([
    { name: "tool_error", detail: "TypeError.L12", visitors: 2 }, { name: "tool_error", detail: "TypeError.L12", visitors: 1 },
    { name: "tool_error", detail: "bad", visitors: 9 }, { name: "tool_error", detail: "RangeError.L3", visitors: 1 }, { name: "play_time", detail: "15", visitors: 4 },
  ]), [{ name: "TypeError", line: 12, visitors: 3 }, { name: "RangeError", line: 3, visitors: 1 }]);

  const conn = db();
  const id = Number(conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version, public_version) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 2, 2)").run().lastInsertRowid);
  const p = () => conn.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Parameters<typeof checkToolErrors>[0];
  const logged = () => (conn.prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'tool-runtime-error' ORDER BY id").all(id) as { message: string }[]).map((r) => r.message);
  const add = (v: number, detail: string, n: number) => conn.prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, ?, 'tool_error', ?, ?)").run(id, v, detail, n);
  checkToolErrors(p());
  assert.deepEqual(logged(), []);
  add(2, "TypeError.L12", 2);
  checkToolErrors(p());
  checkToolErrors(p()); // 増えていなければ知らせない
  assert.equal(logged().length, 1);
  assert.match(logged()[0], /第2版.*のべ2人.*TypeError（12行目） 2人/);
  add(2, "RangeError.L3", 1);
  checkToolErrors(p());
  assert.equal(logged().length, 2);
  add(1, "TypeError.L5", 9); // 公開中でない版は見ない
  checkToolErrors(p());
  assert.equal(logged().length, 2);
});

test("公開前の自動テスト: 何も押す前の1画面を撮り、一覧のカードとシェア画像に使えるようにする", async (t) => {
  const { default: fs } = await import("node:fs");
  const { default: path } = await import("node:path");
  const { dataDir } = await import("../src/lib/db");
  const { pngSize } = await import("../src/lib/publish");
  const r = await testTool(`<h1 id="h">はじめ</h1><button type="button" onclick="document.getElementById('h').textContent='おわり'">押す</button>`, "test-first-shot");
  if (r.skipped) return t.skip(r.skipped);
  assert.equal(r.firstShot, "test-first-shot-first.png");
  assert.notEqual(r.firstShot, r.screenshot);
  const size = pngSize(fs.readFileSync(path.join(dataDir("screenshots"), r.firstShot!)));
  // スマホの1画面（375×812）を2倍で撮る
  assert.deepEqual(size, { width: 750, height: 1624 });
});

// 3D の場面（n 個の物。shadow があれば影も付ける）を回し続ける three.js のツール
const scene3d = (n: number, shadow: boolean) => `<canvas id="c" style="display:block;width:100%;height:420px"></canvas><button type="button" onclick="this.textContent='回した'">回す</button><script>
var c = document.getElementById("c"), r = new THREE.WebGLRenderer({ canvas: c, antialias: true });
r.setPixelRatio(devicePixelRatio); r.setSize(c.clientWidth, c.clientHeight, false);
var s = new THREE.Scene(), cam = new THREE.PerspectiveCamera(55, c.clientWidth / c.clientHeight, 0.1, 200), objs = [];
cam.position.set(0, 6, 14); cam.lookAt(0, 0, 0);
var dl = new THREE.DirectionalLight(0xffffff, 2); dl.position.set(5, 10, 5); s.add(new THREE.AmbientLight(0xffffff, 0.6), dl);
if (${shadow}) { r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap; dl.castShadow = true; dl.shadow.mapSize.set(2048, 2048); }
var g = new THREE.SphereGeometry(0.35, 32, 16);
for (var i = 0; i < ${n}; i++) { var m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(i / ${n}, 0.7, 0.5) })); m.position.set((Math.random() - 0.5) * 16, (Math.random() - 0.3) * 8, (Math.random() - 0.5) * 12); m.castShadow = m.receiveShadow = ${shadow}; s.add(m); objs.push(m); }
(function f() { for (var j = 0; j < objs.length; j++) { objs[j].rotation.y += 0.03; } r.render(s, cam); requestAnimationFrame(f); })();
</script><script type="application/json" id="lab-libs">["three"]</script>`;

test("公開前の自動テスト: 3D のツールは描く速さを測り、遅すぎると直しの指摘を返す（サーバーに GPU がなく、宣伝の動画がカクカクになる。12/8 に運営者が決めた）", async (t) => {
  // 3D かどうか: three.js（THREE）か、WebGL を自分で使うもの
  assert.equal(uses3d("<script>var s = new THREE.Scene();</script>"), true);
  assert.equal(uses3d("<script>var gl = c.getContext('webgl2');</script>"), true);
  assert.equal(uses3d("<script>var g = c.getContext('2d'); var THREEish = 1; x.THREE = 2;</script>"), false);
  // 指摘の文: 遅いときだけ返す
  const base = { ok: false, errors: [], clicked: 1, changed: true, overflow: false, used: true, at: "" };
  assert.ok(testIssues({ ...base, fps: { value: 3.3, ok: false } }).some((x) => /3D の描画が重く/.test(x) && /1秒に3\.3コマ/.test(x) && /shadowMap/.test(x)));
  assert.equal(testIssues({ ...base, fps: { value: 24, ok: true } }).some((x) => /3D/.test(x)), false);

  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  const light = await testTool(scene3d(1, false), "test-3d-light");
  if (!light.fps) return t.skip(`WebGL を使えないブラウザ: ${light.errors.join(" / ")}`);
  assert.equal(light.fps.ok, true, `軽い場面が遅いと出た（${light.fps.value}コマ）`);
  assert.ok(light.fps.value >= TOOL_MIN_FPS);
  assert.equal(testIssues(light).some((x) => /3D/.test(x)), false);
  // 物400個・影あり（手元で約5コマ。12/8 に本番で測った物800個は約3コマ・物150個は約20コマ。800個はテストに15秒かかるので減らした）
  const heavy = await testTool(scene3d(400, true), "test-3d-heavy");
  assert.ok(heavy.fps, "3D のツールなのに測っていない");
  assert.equal(heavy.fps.ok, false, `重い場面が速いと出た（${heavy.fps.value}コマ）`);
  assert.equal(heavy.ok, false);
  assert.ok(testIssues(heavy).some((x) => /3D の描画が重く/.test(x)));
  // 3D でないツールは測らない
  assert.equal((await testTool(`<button type="button" onclick="this.textContent='押した'">押す</button>`, "test-3d-none")).fps, undefined);
});
