import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "../src/lib/freePage";
import { db } from "../src/lib/db";
import { TOOL_MIN_FPS, fpsResult, frameRate, leakedValues, testIssues, resultScene, testTool, uses3d } from "../src/lib/toolTest";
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

test("公開前の自動テスト: 結果が出たあとの画面は、押す所が1つ見えていればよい。遊んでいる途中は、これまでどおり1画面に入れる（12/8 に運営者が決めた）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  // 割ると、結果の下に長い説明とボタンが出る（result: 結果の知らせを出すか。again: 「もう一度」が最初の画面に見えるか）
  const tool = (result: string, again: boolean) => `<button type="button" id="a">割る</button><div id="r"></div><script>document.getElementById("a").onclick = function () { this.remove(); document.getElementById("r").innerHTML = '${again ? '<button type="button">もう一度</button>' : ""}<div style="height:900px">金が出た</div><button type="button">保存</button>'; ${result} };</script>`;
  const off = async (html: string, name: string) => (await testTool(html, name, { short: true })).offscreen;
  assert.deepEqual(await off(tool('window.labShare("金が出た");', true), "test-result-ok"), []);
  assert.deepEqual(await off(tool("", true), "test-result-none"), ["保存"], "結果の知らせがなければ、遊んでいる途中とみなす");
  assert.deepEqual(await off(tool('window.labShare("途中", { quiet: true });', true), "test-result-quiet"), ["保存"], "静かな知らせは、結果ではない");
  assert.deepEqual(await off(tool('window.labShare("金が出た");', false), "test-result-hidden"), ["保存"], "最初の画面に押す所が1つもない");
  // 「もう一度」で遊びに戻ったら、また1画面に入れる。結果の画面で「コピー」を押しただけなら、結果の画面のまま（PR #357 の ai-review の指摘）
  const again = (back: boolean) => `<button type="button" id="a">割る</button><div id="r" hidden><button type="button" id="b">${back ? "もう一度" : "コピー"}</button><p>金が出た</p><p>3回目で割れた</p><div style="height:900px"></div><button type="button">保存</button></div><div id="p" hidden><button type="button">構える</button><div style="height:900px"></div><button type="button">たたく</button></div><script>
    var $ = function (i) { return document.getElementById(i); };
    $("a").onclick = function () { $("a").hidden = true; $("r").hidden = false; window.labShare("金が出た"); };
    $("b").onclick = function () { ${back ? '$("r").hidden = true; $("p").hidden = false;' : '$("b").textContent = "コピーしました";'} };</script>`;
  assert.deepEqual(await off(again(true), "test-result-again"), ["たたく"]);
  assert.deepEqual(await off(again(false), "test-result-copy"), []);
});

test("結果の画面か: 結果の知らせで新しく出た文字の半分以上が見えている間だけ。遊びに戻ったら外し、次の結果でまた始める", () => {
  const at = resultScene();
  assert.equal(at({ result: false, lines: ["割る"] }), false);
  assert.equal(at({ result: true, lines: ["金", "3回目", "コピー"] }), true);
  assert.equal(at({ result: false, lines: ["金", "3回目", "コピーしました"] }), true);
  assert.equal(at({ result: true, lines: ["金", "3回目", "コピーしました"] }), true, "同じ結果の知らせがもう一度来た");
  assert.equal(at({ result: false, lines: ["割る"] }), false);
  assert.equal(at({ result: false, lines: ["金", "割る"] }), false, "戻ったあとは、前の結果の文字で結果の画面とみなさない");
  assert.equal(at({ result: true, lines: ["銀", "割る"] }), true);
  const picture = resultScene(); // 絵だけの結果（新しい文字がない）
  picture({ result: false, lines: ["割る"] });
  assert.deepEqual([picture({ result: true, lines: ["割る"] }), picture({ result: false, lines: ["割る"] })], [true, false]);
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

// 立方体を回し続ける three.js のツール（window.THREE の書き方）
const scene3d = `<canvas id="c" style="display:block;width:100%;height:300px"></canvas><button type="button" onclick="this.textContent='回した'">回す</button><script>
var T = window.THREE, c = document.getElementById("c"), r = new T.WebGLRenderer({ canvas: c }), s = new T.Scene(), cam = new T.PerspectiveCamera(50, 1, 0.1, 100);
cam.position.z = 3;
var m = new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshBasicMaterial({ color: 0xff2020 })); s.add(m);
(function f() { m.rotation.y += 0.03; r.render(s, cam); requestAnimationFrame(f); })();
</script><script type="application/json" id="lab-libs">["three"]</script>`;

test("3D のツールの描く速さ: 見分け方・線・遅い方を使うこと・測れないときの扱い（サーバーに GPU がなく、宣伝の動画がカクカクになる。12/8 に運営者が決めた）", async () => {
  // 見分け方: three.js は宣言（lab-libs）で、WebGL は種類の名前で（書き方に左右されない。PR #354 の ai-review の指摘）
  const libs = (n: string) => `<script type="application/json" id="lab-libs">["${n}"]</script>`;
  assert.equal(uses3d(`<script>var s = new window.THREE.Scene();</script>${libs("three")}`), true);
  assert.equal(uses3d(`<script>var T = THREE, s = new T.Scene();</script>${libs("three")}`), true);
  assert.equal(uses3d(`<script>var gl = c.getContext ("webgl2");</script>`), true);
  assert.equal(uses3d("<script>var k = 'webgl'; var gl = c.getContext(k);</script>"), true);
  assert.equal(uses3d(`<script>var g = c.getContext("2d");</script>${libs("matter")}`), false);
  // 線と、遅い方を使うこと（決まった数字で確かめる。速い環境でも落ちないように）
  assert.deepEqual(fpsResult([{ value: 60 }, { value: TOOL_MIN_FPS }]), { value: TOOL_MIN_FPS, ok: true });
  assert.deepEqual(fpsResult([{ value: 60 }, { value: TOOL_MIN_FPS - 0.1 }]), { value: TOOL_MIN_FPS - 0.1, ok: false });
  assert.deepEqual(fpsResult([{ value: 3.3 }, { value: 60 }]), { value: 3.3, ok: false });
  // 片方でも測れなければ、合格にしない
  assert.deepEqual(fpsResult([{ value: 60 }, { error: "途中で移った" }]), { value: 60, ok: false, error: "途中で移った" });
  assert.deepEqual(fpsResult([{ error: "a" }, { error: "b" }]), { value: null, ok: false, error: "a" });
  // 合図が来ないまま待ち続けない（時間切れは 0 コマ）。測る途中の失敗は、理由を残す
  const page = (evaluate: () => Promise<unknown>) => ({ evaluate }) as unknown as Parameters<typeof frameRate>[0];
  assert.deepEqual(await frameRate(page(() => new Promise(() => {})), 20), { value: 0 });
  assert.deepEqual(await frameRate(page(() => Promise.reject(new Error("移った\n詳しく")))), { error: "移った" });
  assert.deepEqual(await frameRate(page(() => Promise.resolve(24))), { value: 24 });
  // 描く速さは記録だけ: 重くても・測れなくても、直す AI への指摘にはしない（テストに合わせて見た目を落とさない。12/24 に運営者が決めた）
  const base = { ok: false, errors: [], clicked: 1, changed: true, overflow: false, used: true, at: "" };
  const about3d = (fps: ReturnType<typeof fpsResult>) => testIssues({ ...base, fps }).filter((x) => /3D|描/.test(x));
  assert.deepEqual(about3d({ value: 3.3, ok: false }), []);
  assert.deepEqual(about3d({ value: 60, ok: false, error: "途中で移った" }), []);
  assert.deepEqual(about3d({ value: 24, ok: true }), []);
});

test("公開前の自動テスト: 3D のツールだけ、本物のブラウザで描く速さを測る", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  // 速さは動かす環境で変わるので、値の大小では落とさない（線は上のテストで確かめている）
  const r = await testTool(scene3d, "test-3d");
  assert.ok(r.fps, "3D のツールなのに測っていない");
  assert.equal(r.fps.error, undefined);
  assert.ok(r.fps.value !== null && r.fps.value > 0, `描けていない（${r.fps.value}コマ）`);
  assert.equal((await testTool(`<button type="button" onclick="this.textContent='押した'">押す</button>`, "test-3d-none")).fps, undefined);
});

test("公開前の自動テスト: 3D のツールは、WebGL を使えない端末のつもりでも開き、止まるなら直させる（#102 が来た人の画面で止まっていた。12/21 に運営者が決めた）", async (t) => {
  // 備えのないツール（上の立方体）: three が例外を投げて止まる
  const bad = await testTool(scene3d, "test-3d-nowebgl-bad");
  if (bad.skipped) return t.skip(bad.skipped);
  assert.ok(bad.noWebgl, "3D のツールなのに確かめていない");
  assert.equal(bad.noWebgl.ok, false);
  assert.match(bad.noWebgl.errors.join(), /WebGL/);
  assert.equal(bad.errors.length, 0, "ふつうに開いたときは止まらない");
  assert.equal(bad.ok, false);
  assert.ok(testIssues(bad).some((x) => /WebGL を使えない端末/.test(x) && /try で囲み/.test(x)));
  // try で囲み、描けないと伝えるツール。押すボタンも描こうとしない
  const guarded = `<p id="msg"></p><canvas id="c"></canvas><button type="button" id="b">回す</button><script>
var T = window.THREE, r = null;
try { r = new T.WebGLRenderer({ canvas: document.getElementById("c") }); } catch (e) { document.getElementById("msg").textContent = "この端末・ブラウザでは3Dの画面を表示できません"; }
document.getElementById("b").onclick = function () { this.textContent = "回した"; if (r) r.render(new T.Scene(), new T.PerspectiveCamera()); };
</script><script type="application/json" id="lab-libs">["three"]</script>`;
  const good = await testTool(guarded, "test-3d-nowebgl-good");
  assert.deepEqual(good.noWebgl, { errors: [], ok: true });
  assert.ok(!testIssues(good).some((x) => /WebGL を使えない/.test(x)));
  // 隠れたボタンが先に8個並んでいても、そのあとの見えている「はじめる」まで押す（PR #511 の ai-review の指摘）
  const draw = `try { if (!window.__r) window.__r = new THREE.WebGLRenderer(); } catch (e) {}`;
  const hiddenFirst = `<div style="display:none">${"<button type=\"button\">隠れた</button>".repeat(8)}</div><p id="m">まだ</p><button type="button" onclick="m.textContent='始めた';new THREE.WebGLRenderer()">はじめる</button><script>${draw}</script><script type="application/json" id="lab-libs">["three"]</script>`;
  assert.equal((await testTool(hiddenFirst, "test-3d-nowebgl-hidden")).noWebgl?.ok, false);
  // 押すとボタンが入れ替わり、次に先頭に出たボタンで止まるツール（PR #511 の ai-review の指摘）
  const swap = `<div id="box"><button type="button" id="go">はじめる</button></div><p id="m">まだ</p><script>${draw}
document.getElementById("go").onclick = function () { m.textContent = "始めた"; document.getElementById("box").innerHTML = '<button type="button" id="play">プレイ</button><button type="button">あとで</button>'; document.getElementById("play").onclick = function () { new THREE.WebGLRenderer(); }; };
</script><script type="application/json" id="lab-libs">["three"]</script>`;
  assert.equal((await testTool(swap, "test-3d-nowebgl-swap")).noWebgl?.ok, false);
  // 3D でないツールは確かめない
  assert.equal((await testTool(`<button type="button" onclick="this.textContent='押した'">押す</button>`, "test-nowebgl-none")).noWebgl, undefined);
});

test("公開前の自動テスト: 画面に中身の入っていない値（undefined・NaN など）がそのまま出ていたら止め、直し方を添える（12/10 に運営者が決めた）", async (t) => {
  assert.deepEqual(leakedValues("合計 NaN 円", "名前: undefined", "Invalid Date / [object Object]"), ["NaN", "undefined", "Invalid Date", "[object Object]"]);
  assert.deepEqual(leakedValues("undefinedness・Banana・NaNa・ナン"), [], "英字の単語の一部や、カタカナは数えない");
  // 押すと途中で NaN を出し、もう一度押すと消えるツール（最後の画面だけ見ると見逃す）
  const bad = `<p id="r">まだ</p><button type="button" id="a" onclick="r.textContent='合計 ' + (Number('x') * 2) + ' 円'">計算</button><button type="button" onclick="r.textContent='まだ'">もどす</button>`;
  const res = await testTool(bad, "test-leaked-bad");
  if (res.skipped) return t.skip(res.skipped);
  assert.deepEqual(res.leaked, ["NaN"]);
  assert.equal(res.ok, false);
  assert.ok(testIssues(res).some((x) => /「NaN」 がそのまま出ている/.test(x)));
  const good = await testTool(`<p id="r">まだ</p><button type="button" onclick="r.textContent='合計 4 円'">計算</button>`, "test-leaked-good");
  assert.deepEqual(good.leaked, []);
  assert.ok(!testIssues(good).some((x) => /そのまま出ている/.test(x)));
  // 結果を読み取り専用の入力欄に出すツール（欄の値は画面の文に入らないので、別に読む。PR #381 の ai-review の指摘）
  // 画面の文も変わるので、止まるのは値のもれだけのため
  const field = await testTool(`<p id="r">まだ</p><input id="out" readonly><button type="button" onclick="out.value=String(Number('x')*2);r.textContent='計算した'">計算</button>`, "test-leaked-field");
  assert.deepEqual(field.leaked, ["NaN"]);
  assert.equal(field.changed, true);
  assert.equal(field.errors.length, 0);
  assert.equal(field.ok, false, "値のもれだけで止める");
  const fieldGood = await testTool(`<p id="r">まだ</p><input id="out" readonly><button type="button" onclick="out.value='8';r.textContent='計算した'">計算</button>`, "test-leaked-field-good");
  assert.deepEqual(fieldGood.leaked, []);
  // 隠れている欄（hidden 属性・親が隠れている・visibility: hidden）の値は、画面に出ないので数えない（PR #382 の ai-review の指摘）
  const hiddenField = await testTool(`<p id="r">まだ</p><input id="a" readonly hidden><div style="display:none"><input id="b" readonly></div><input id="c" readonly style="visibility:hidden"><button type="button" onclick="a.value=b.value=c.value=String(Number('x'));r.textContent='計算した'">計算</button>`, "test-leaked-field-hidden");
  assert.deepEqual(hiddenField.leaked, []);
});
