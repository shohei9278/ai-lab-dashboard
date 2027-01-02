import "./setup";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { IDEA_LIBS_RULE, PHYSICS_RULE, THREE_LOOK_RULE, isReview, reviewChecked, staticToolIssues, toolReviewSystem, toolRules } from "../src/lib/loop";
import { libWishSummary, recordToolLibWishes, toolLibWishes } from "../src/lib/libWishes";
import { launch } from "../src/lib/freePage";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { TOOL_LIBS, TOOL_LIBS_LIGHT, TOOL_LIBS_LIMIT_TEXT, TOOL_LIB_NAMES, libScripts, libsForHtml, loadToolLibs, toolLibNames } from "../lp-site/src/lp/toolLibs";

// ツールで使えるライブラリ（toolLibs.ts。12/1 に運営者が決めた）: 決まった版を置き、ツールが lab-libs で書いたときだけ枠の中に埋め込む

const tag = (v: unknown) => `<script type="application/json" id="lab-libs">${JSON.stringify(v)}</script>`;

test("ライブラリの中身: 置いた中身が一覧の sha256 と同じで、1行（ツールの行の番号をずらさない）・枠のスクリプトを閉じる文字がない", async () => {
  const libs = await loadToolLibs(TOOL_LIB_NAMES);
  for (const n of TOOL_LIB_NAMES) {
    const src = libs[n]!;
    assert.equal(crypto.createHash("sha256").update(src).digest("hex"), TOOL_LIBS[n].sha256, `${n}: 中身が変わった（scripts/vendor-tool-libs.mts で取り直し、差分を読んでから sha256 を直す）`);
    assert.ok(![...src].some((c) => [10, 13, 0x2028, 0x2029].includes(c.charCodeAt(0))), `${n}: 改行がある`);
    // 先頭の1行のコメントに、著作権の表示と許諾文（ライセンスの全文）を残す（PR #276 の ai-review の指摘）
    const banner = src.slice(0, src.indexOf("*/"));
    assert.ok(banner.startsWith(`/*! ${TOOL_LIBS[n].npm} ${TOOL_LIBS[n].version} | `), `${n}: 先頭の表示`);
    assert.match(banner, /Copyright/, `${n}: 著作権の表示`);
    assert.match(banner, /Permission (is hereby granted|to use, copy, modify)/, `${n}: 許諾文`);
  }
  assert.match((libs.noise ?? "").slice(0, (libs.noise ?? "").indexOf("*/")), /Alea[^|]*Johannes Baag/, "中に含まれる Alea の作者の表示");
  // 中身に </script があっても、埋め込んだ枠のスクリプトは閉じない
  assert.equal(libScripts({ matter: "var s='</script>';" }), "<script>var s='<\\/script>';</script>");
});

test("lab-libs の読み方: 一覧の名前だけを使い、書き方が違うもの・多すぎるものはエラーにする", async () => {
  assert.deepEqual(toolLibNames("<p>x</p>"), { names: [], unknown: [], error: null });
  assert.deepEqual(toolLibNames(`<p>x</p>${tag(["matter", " noise ", "matter"])}`), { names: ["matter", "noise"], unknown: [], error: null });
  assert.deepEqual(toolLibNames(tag(["matter", "babylon"])), { names: ["matter"], unknown: ["babylon"], error: null });
  assert.deepEqual(toolLibNames(tag(["matter", "three"])), { names: ["matter", "three"], unknown: [], error: null }); // three は 12/3 に足した
  assert.match(toolLibNames('<script type="application/json" id="lab-libs">matter</script>').error ?? "", /JSON/);
  assert.match(toolLibNames(tag({ matter: true })).error ?? "", /配列/);
  assert.match(toolLibNames(tag(["matter"]) + tag(["noise"])).error ?? "", /2つ以上/);
  assert.match(toolLibNames('<script id="lab-libs">["matter"]</script>').error ?? "", /application\/json/);
  // 大きいものは、書いた数そのもので3つまで（重なりを除く前に見る。PR #276 の ai-review の指摘）
  assert.match(toolLibNames(tag(["matter", "three", "cannon", "matter"])).error ?? "", /大きいライブラリは3つまで/);
  assert.match(toolLibNames(tag(["three", "three_addons", "cannon", "babylon"])).error ?? "", /3つまで/, "一覧にない名前は大きいものとして数える");
  // 小さいもの（confetti・noise・zzfx）は数えない（1/1 に運営者が決めた。#127 で、4つ目の noise か confetti をあきらめていた）
  assert.deepEqual(TOOL_LIBS_LIGHT, ["confetti", "noise", "zzfx"]);
  assert.deepEqual(toolLibNames(tag(["three", "three_addons", "cannon", "noise", "confetti", "zzfx"])), { names: ["three", "three_addons", "cannon", "noise", "confetti", "zzfx"], unknown: [], error: null });
  // 小さいものを何度も書いても、全体は一覧の数（大きい3つ＋小さい3つ）まで
  assert.match(toolLibNames(tag(["noise", "noise", "noise", "noise", "noise", "noise", "noise"])).error ?? "", /合わせて6つまで/);
  assert.match(TOOL_LIBS_LIMIT_TEXT, /^大きいライブラリは3つまで。confetti・noise・zzfx は小さいので数えない$/);
  // 小さいものは、本当に小さい（大きいものを小さいとして数えないように。置いた中身が 30KB まで）
  for (const n of TOOL_LIBS_LIGHT) assert.ok((await loadToolLibs([n]))[n]!.length <= 30_000, n);
  // HTML のコメントの中の書き方の例は数えない。data-id・data-type は id・type と見なさない（PR #276 の ai-review の指摘）
  assert.deepEqual(toolLibNames(`<!-- 例: ${tag(["noise"])} -->${tag(["matter"])}`), { names: ["matter"], unknown: [], error: null });
  assert.deepEqual(toolLibNames('<script type="application/json" data-id="lab-libs">["matter"]</script>'), { names: [], unknown: [], error: null });
  assert.match(toolLibNames('<script data-type="application/json" id="lab-libs">["matter"]</script>').error ?? "", /application\/json/);
  assert.deepEqual(toolLibNames(`<script type='application/json' id=lab-libs>["noise"]</script>`).names, ["noise"]);
});

test("枠の中身: 書いたライブラリだけを、ツールより前に1行で埋め込む（書かなければ何も埋め込まない）", async () => {
  const html = `<div id="a"></div><script>window.ok = !!window.Matter;</script>${tag(["matter"])}`;
  const doc = wrapToolHtml(html, { libs: await libsForHtml(html) });
  const [head, body] = doc.split("<body>");
  assert.ok(head.includes(TOOL_LIBS.matter.npm) && !head.includes(TOOL_LIBS.confetti.npm));
  assert.ok(!head.includes("\n"), "ツールより前に改行がない（ツールの行の番号がずれない）");
  assert.ok(body.startsWith('<div id="a">'));
  assert.equal(await libsForHtml("<p>x</p>"), undefined);
  assert.ok(!wrapToolHtml("<p>x</p>").includes(TOOL_LIBS.matter.npm));
});

test("公開前のチェック: 一覧にない名前・書き方の違い・書き忘れを止め、書いて使うものは止めない。作る決まりにも一覧を渡す", () => {
  const code = '<canvas id="c"></canvas><script>var e = Matter.Engine.create();</script>';
  assert.deepEqual(staticToolIssues(`${code}${tag(["matter"])}`), []);
  assert.ok(staticToolIssues(code).some((x) => x.includes("lab-libs に書いていない")));
  assert.ok(staticToolIssues(`${code}${tag(["matter", "babylon"])}`).some((x) => x.includes("使えないライブラリ（babylon）")));
  assert.ok(staticToolIssues(`<script>1</script><script type="application/json" id="lab-libs">matter</script>`).some((x) => x.includes("JSON")));
  // 紙吹雪を confetti(...) だけで呼んでも、書き忘れを止める。自分で同じ名前の関数を作ったときは止めない（PR #276 の ai-review の指摘）
  assert.ok(staticToolIssues("<script>confetti({ particleCount: 50 });</script>").some((x) => x.includes("ライブラリ（confetti）を使っているのに")));
  assert.deepEqual(staticToolIssues("<script>function confetti(n) { return n; } confetti(3);</script>"), []);
  assert.deepEqual(staticToolIssues(`<script>confetti({ particleCount: 50 });</script>${tag(["confetti"])}`), []);
  // 書き忘れの目印（PR #276 の ai-review の指摘）: 分割代入・window.名前 も見つけ、別のものの同じ名前のメソッドや、画面の文の中の言葉では止めない
  const missing = (h: string) => staticToolIssues(h).filter((x) => x.includes("lab-libs に書いていない"));
  assert.equal(missing("<script>const { Engine, Bodies } = Matter;</script>").length, 1, "Matter の分割代入");
  assert.equal(missing("<script>var e = window.Matter.Engine.create();</script>").length, 1, "window.Matter");
  assert.equal(missing("<script>const confetti = window.confetti.create(c, { useWorker: false }); confetti();</script>").length, 1, "同じ名前の変数があっても window.confetti は使っている");
  assert.equal(missing("<script>var n = new SimplexNoise();</script>").length, 1, "SimplexNoise");
  assert.equal(missing("<script>var scene = new THREE.Scene();</script>").length, 1, "THREE（12/3 に足した）");
  assert.deepEqual(missing(`<script>var scene = new THREE.Scene();</script>${tag(["three"])}`), [], "three を書けば止めない");
  assert.deepEqual(missing("<h1>THREE TWO ONE</h1><script>var a = 1;</script>"), [], "画面の文の中の THREE");
  // 分割代入・別名も見つける（PR #296 のレビューで見つけた）
  assert.equal(missing("<script>const { Scene, Mesh } = THREE;</script>").length, 1, "THREE の分割代入");
  assert.equal(missing("<script>var T = THREE; var s = new T.Scene();</script>").length, 1, "THREE の別名");
  assert.equal(missing(`<script>var w = new CANNON.World();</script>${tag(["three"])}`).length, 1, "CANNON（12/8 に足した）");
  assert.equal(missing("<script>const { World, Body } = CANNON;</script>").length, 1, "CANNON の分割代入");
  assert.deepEqual(missing(`<script>var w = new CANNON.World(), s = new THREE.Scene();</script>${tag(["three", "cannon"])}`), [], "three と cannon を書けば止めない");
  assert.equal(missing("<script>var w = planck.World();</script>").length, 1, "planck（12/25 に足した）");
  assert.deepEqual(missing(`<script>var w = window.planck.World();</script>${tag(["planck"])}`), [], "planck を書けば止めない");
  assert.equal(missing("<script>const { zzfx } = ZzFX; zzfx(...[,,90]);</script>").length, 1, "ZzFX（1/1 に足した）");
  assert.deepEqual(missing(`<script>const { zzfx } = window.ZzFX; zzfx(...[,,90]);</script>${tag(["zzfx"])}`), [], "zzfx を書けば止めない");
  assert.deepEqual(missing("<script>const effects = { confetti() {} }; effects.confetti();</script>"), [], "別のものの同じ名前のメソッド");
  assert.deepEqual(missing("<h1>Dark Matter ガチャ</h1><script>var a = 1;</script>"), [], "画面の文の中の言葉");
  assert.deepEqual(missing("<script>const Matter = { Engine: 1 }; Matter.Engine;</script>"), [], "自分で作った同じ名前");
  // コメントの中の名前では止めない
  assert.deepEqual(staticToolIssues("<script>/* Matter.Engine を使わずに書いた */ var a = 1;</script>"), []);
  const rules = toolRules(null);
  for (const n of TOOL_LIB_NAMES) assert.ok(rules.includes(`${n}（${TOOL_LIBS[n].npm} ${TOOL_LIBS[n].version}`), n);
  assert.ok(rules.includes(`（${TOOL_LIBS_LIMIT_TEXT}）`), "作る決まりに、上限の数え方を渡す");
  assert.match(rules, /lab-lib-wish/);
  assert.match(rules, /入れ替えは collide の中でせず.*world\.fixedStep\(\) が終わってから removeBody・addBody する/); // PR #358 の ai-review の指摘
});

test("使いたいライブラリ: ツールの lab-lib-wish（同じ案件・同じ名前は1件）とアイデアの lib_wish を名前ごとに数える", () => {
  db().exec("DELETE FROM tool_lib_wishes; DELETE FROM idea_candidates");
  const wish = (v: unknown) => `<script>1</script><script type="application/json" id="lab-lib-wish">${JSON.stringify(v)}</script>`;
  assert.deepEqual(toolLibWishes(wish([{ name: "babylon.js", purpose: "3D の部屋" }, { name: "", purpose: "x" }])), [{ name: "babylon.js", purpose: "3D の部屋" }]);
  assert.deepEqual(toolLibWishes(wish({ name: "Tone.js", purpose: "音" })), [{ name: "Tone.js", purpose: "音" }]);
  assert.deepEqual(toolLibWishes("<script>1</script>"), []);
  const p = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude')").run().lastInsertRowid);
  assert.equal(recordToolLibWishes(p, wish([{ name: "babylon.js", purpose: "3D の部屋" }])), 1);
  assert.equal(recordToolLibWishes(p, wish([{ name: "Babylon", purpose: "作り直し" }])), 0, "同じ案件・同じ名前（.js と大文字・小文字をそろえる）は数え直さない");
  const idea = (title: string, lib_wish: unknown) => db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload) VALUES ('b', 'A', 'claude-opus-5-5', ?, ?)").run(title, JSON.stringify({ title, lib_wish }));
  idea("立体の迷路", { name: "babylon", purpose: "立体の迷路" });
  idea("物理のおもちゃ", { name: "matter-js", purpose: "積み木" });
  idea("ない", null);
  const sum = libWishSummary(30);
  assert.deepEqual(sum.map((s) => [s.name, s.ideas, s.tools, s.available]), [["babylon", 1, 1, false], ["matter-js", 1, 0, true]]);
  assert.deepEqual(sum[0].purposes, ["立体の迷路", "3D の部屋"]);
});

test("枠の中で動く: CSP を変えずに、埋め込んだ matter・confetti・noise が使える（外から読み込まない）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const requests: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("about:") && !r.url().startsWith("data:")) requests.push(r.url()); });
    const html = `<canvas id="c" width="200" height="200"></canvas><script>
      var out = {};
      try {
        var engine = Matter.Engine.create();
        var ball = Matter.Bodies.circle(100, 0, 10);
        Matter.Composite.add(engine.world, [ball, Matter.Bodies.rectangle(100, 190, 200, 20, { isStatic: true })]);
        for (var i = 0; i < 60; i++) Matter.Engine.update(engine, 1000 / 60);
        out.fell = ball.position.y > 10;
        var fire = confetti.create(document.getElementById("c"), { resize: false, useWorker: false });
        fire({ particleCount: 5 });
        out.confetti = typeof fire === "function";
        var n = new SimplexNoise(function () { return 0.5; });
        out.noise = typeof n.noise2D(0.3, 0.7) === "number";
      } catch (e) { out.error = String(e); }
      parent.postMessage({ result: out }, "*");
    </script>${tag(["matter", "confetti", "noise"])}`;
    await page.setContent('<iframe id="f" sandbox="allow-scripts"></iframe><script>addEventListener("message", function (e) { if (e.data && e.data.result) window.__result = e.data.result; });</script>');
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(html, { libs: await libsForHtml(html) }));
    await page.waitForFunction("!!window.__result", null, { timeout: 5000 });
    assert.deepEqual(await page.evaluate("window.__result"), { fell: true, confetti: true, noise: true });
    assert.deepEqual(requests, [], "外への読み込みがない");
  } finally {
    await browser.close();
  }
});

test("枠の中で動く: 埋め込んだ three.js（window.THREE）で立体を作って描ける（外から読み込まない。12/3 に足した）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const requests: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("about:") && !r.url().startsWith("data:")) requests.push(r.url()); });
    const html = `<canvas id="c" width="120" height="120"></canvas><script>
      var out = {};
      try {
        out.revision = THREE.REVISION;
        // three.js を縮めるときに足された補助の変数は、関数の中に入っていて、ツールと同じ場所に出ていない（PR #296 のレビューで見つけた）
        out.globals = Object.keys(window).filter(function (k) { return /^[A-Za-z_$][\w$]?$/.test(k); });
        var scene = new THREE.Scene();
        var camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
        camera.position.z = 3;
        var cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xd4a017 }));
        scene.add(cube, new THREE.AmbientLight(0xffffff, 1));
        out.mesh = scene.children.length === 2;
        try {
          var renderer = new THREE.WebGLRenderer({ canvas: document.getElementById("c") });
          renderer.render(scene, camera);
          out.render = true;
        } catch (e) { out.render = "WebGL を使えない: " + String(e); }
      } catch (e) { out.error = String(e); }
      parent.postMessage({ result: out }, "*");
    </script>${tag(["three"])}`;
    await page.setContent('<iframe id="f" sandbox="allow-scripts"></iframe><script>addEventListener("message", function (e) { if (e.data && e.data.result) window.__result = e.data.result; });</script>');
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(html, { libs: await libsForHtml(html) }));
    await page.waitForFunction("!!window.__result", null, { timeout: 10000 });
    const r = await page.evaluate("window.__result") as { revision?: string; mesh?: boolean; render?: true | string; error?: string; globals?: string[] };
    assert.equal(r.error, undefined);
    assert.deepEqual(r.globals, [], "1〜2文字の名前が大域に出ていない");
    assert.equal(r.revision, "170");
    assert.equal(r.mesh, true);
    // 描くには WebGL が要る。テストのブラウザで WebGL が使えないときは、描くところだけ飛ばす（作る・組み立てるところまでは確かめる）
    if (r.render !== true) t.diagnostic(String(r.render));
    assert.deepEqual(requests, [], "外への読み込みがない");
  } finally {
    await browser.close();
  }
});

test("枠の中で動く: 埋め込んだ cannon-es（window.CANNON）で、立体の物が落ちて当たり、積んだ物が崩れる（外から読み込まない。12/8 に足した）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const requests: string[] = [], errors: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("about:") && !r.url().startsWith("data:")) requests.push(r.url()); });
    page.on("pageerror", (e) => errors.push(String(e)));
    // ツールが const CANNON = window.CANNON と書いても、二重の宣言で止まらない（大域の var にしていない）
    const html = `<p>x</p><script>
      const CANNON = window.CANNON;
      var out = {};
      try {
        out.globals = Object.keys(window).filter(function (k) { return /^([A-Za-z_$][\\w$]?|module|exports)$/.test(k); });
        var world = new CANNON.World({ gravity: new CANNON.Vec3(0, -9.82, 0) });
        var floor = new CANNON.Body({ mass: 0, shape: new CANNON.Plane() });
        floor.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
        world.addBody(floor);
        var boxes = [0, 1, 2].map(function (i) { var b = new CANNON.Body({ mass: 1, shape: new CANNON.Box(new CANNON.Vec3(0.5, 0.5, 0.5)) }); b.position.set(0, 0.5 + i, 0); world.addBody(b); return b; });
        for (let i = 0; i < 60; i++) world.step(1 / 60);
        out.stacked = boxes[2].position.y > 2.3;
        var ball = new CANNON.Body({ mass: 5, shape: new CANNON.Sphere(0.5) }), hit = 0;
        ball.position.set(-4, 1.5, 0); ball.velocity.set(15, 0, 0);
        ball.addEventListener("collide", function (e) { hit = Math.max(hit, Math.abs(e.contact.getImpactVelocityAlongNormal())); });
        world.addBody(ball);
        for (let j = 0; j < 180; j++) world.step(1 / 60);
        out.hit = hit > 5;
        out.fell = boxes[2].position.y < 1.8;
        out.onFloor = boxes.every(function (b) { return b.position.y > 0.2; });
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        m.position.copy(boxes[2].position); m.quaternion.copy(boxes[2].quaternion);
        out.copied = m.position.y === boxes[2].position.y && m.quaternion.w === boxes[2].quaternion.w;
      } catch (e) { out.error = String(e); }
      parent.postMessage({ result: out }, "*");
    </script>${tag(["three", "cannon"])}`;
    await page.setContent('<iframe id="f" sandbox="allow-scripts"></iframe><script>addEventListener("message", function (e) { if (e.data && e.data.result) window.__result = e.data.result; });</script>');
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(html, { libs: await libsForHtml(html) }));
    await page.waitForFunction("!!window.__result", null, { timeout: 10000 }).catch(() => assert.fail(`結果が来ない: ${errors.join(" / ")}`));
    assert.deepEqual(await page.evaluate("window.__result"), { globals: [], stacked: true, hit: true, fell: true, onFloor: true, copied: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, [], "外への読み込みがない");
  } finally {
    await browser.close();
  }
});

test("枠の中で動く: 埋め込んだ planck（window.planck）で、積んだ物が崩れず眠り、速い玉は bullet なら薄い板をすり抜けず、同じ操作なら同じ結果（12/25 に足した）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const requests: string[] = [], errors: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("about:") && !r.url().startsWith("data:")) requests.push(r.url()); });
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.setContent('<iframe id="f" sandbox="allow-scripts"></iframe><script>addEventListener("message", function (e) { if (e.data && e.data.result) window.__result = e.data.result; });</script>');
    const run = async (html: string) => {
      await page.evaluate("window.__result = null");
      await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(html, { libs: await libsForHtml(html) }));
      await page.waitForFunction("!!window.__result", null, { timeout: 10000 }).catch(() => assert.fail(`結果が来ない: ${errors.join(" / ")}`));
      return page.evaluate("window.__result") as Promise<Record<string, unknown>>;
    };
    // 大域の名前は、planck なしの枠と比べて、増えたのが planck だけ（PR #546 の ai-review の指摘）
    // 列挙されない名前も含めて見る（PR #546 の「あとで直す」）
    const keys = "<script>parent.postMessage({ result: { keys: Object.getOwnPropertyNames(window) } }, '*');</script>";
    const without = (await run(`<p>x</p>${keys}`)).keys as string[];
    const withLib = (await run(`<p>x</p>${keys}<script>var x = window.planck;</script>${tag(["planck"])}`)).keys as string[];
    assert.deepEqual(withLib.filter((k) => !without.includes(k)), ["planck"]);
    const html = `<p>x</p><script>
      const planck = window.planck;
      var out = {};
      try {
        // 箱を5つ積む: 崩れずに止まり、眠る（止まったかを決められる）
        var world = planck.World({ gravity: planck.Vec2(0, -10) });
        world.createBody().createFixture(planck.Edge(planck.Vec2(-10, 0), planck.Vec2(10, 0)));
        var boxes = [0, 1, 2, 3, 4].map(function (i) { var b = world.createDynamicBody(planck.Vec2(0, 0.5 + i * 1.0)); b.createFixture(planck.Box(0.5, 0.5), { density: 1, friction: 0.6 }); return b; });
        var steps = 0;
        while (steps < 1200 && boxes.some(function (b) { return b.isAwake(); })) { world.step(1 / 60); steps++; }
        out.slept = steps < 1200;
        out.stacked = Math.abs(boxes[4].getPosition().x) < 0.05 && boxes[4].getPosition().y > 4.3;
        // 速い玉が、動く薄い板（厚さ4cm）に当たる。1コマに2単位（planck の1コマの上限）進む速さ
        var shoot = function (bullet, plate) {
          var v = planck.World({ gravity: planck.Vec2(0, 0) });
          var board = plate ? v.createDynamicBody(planck.Vec2(5, 0)) : null;
          if (board) board.createFixture(planck.Box(0.02, 3), { density: 1 });
          var ball = v.createBody({ type: "dynamic", position: planck.Vec2(0, 0), bullet: bullet });
          ball.createFixture(planck.Circle(0.05), { density: 1 });
          ball.setLinearVelocity(planck.Vec2(600, 7));
          v.step(1 / 60);
          var first = ball.getPosition().x;
          for (var i = 0; i < 29; i++) v.step(1 / 60);
          // 板は押されて動くので、玉が板のどちら側にいるかで見る
          return { first: first, end: ball.getPosition(), behind: board ? ball.getPosition().x < board.getPosition().x : null };
        };
        out.perStep = Math.round(shoot(true, false).first * 10) / 10;
        out.tunneled = !shoot(false, true).behind;
        var a1 = shoot(true, true), a2 = shoot(true, true);
        out.blocked = a1.behind;
        out.same = a1.end.x === a2.end.x && a1.end.y === a2.end.y;
      } catch (e) { out.error = String(e); }
      parent.postMessage({ result: out }, "*");
    </script>${tag(["planck"])}`;
    const got = await run(html);
    // bullet なしならすり抜け、bullet ならすり抜けない（bullet の効き目を見る）
    assert.deepEqual(got, { slept: true, stacked: true, perStep: 2, tunneled: true, blocked: true, same: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, [], "外への読み込みがない");
  } finally {
    await browser.close();
  }
});

test("物理を使うときの作り方を、ツールを作る決まりに渡す（12/25）", () => {
  const r = toolRules(null);
  assert.ok(r.includes(PHYSICS_RULE));
  assert.match(PHYSICS_RULE, /決まった刻み（1\/60秒）/);
  assert.match(PHYSICS_RULE, /bullet: true/);
  assert.match(PHYSICS_RULE, /早送り/);
  assert.match(PHYSICS_RULE, /world\.allowSleep = true/);
  assert.match(PHYSICS_RULE, /入れる刻みの番号を決めて/);
  assert.match(PHYSICS_RULE, /前の刻みと今の刻みの位置を結んだ線が、その所と交わるか/);
  assert.match(PHYSICS_RULE, /当たりの形は、見た目の絵の輪郭に合わせる/);
  assert.match(r, /planck（planck 1\.5\.1。2D の物理（Box2D/);
});

test("立体（three）で作るときの見た目の決まりを、どの作る決まりにも渡す（1/2）", () => {
  for (const r of [toolRules(null), toolRules(null, true, "ゲーム"), toolRules({ data: null })]) assert.ok(r.includes(THREE_LOOK_RULE));
  // ライブラリの決まりの中で、物理の作り方の後ろに、同じ深さの項目として置く
  const r = toolRules(null);
  const physics = r.indexOf(PHYSICS_RULE);
  assert.ok(physics >= 0 && r.indexOf(THREE_LOOK_RULE) > physics);
  assert.match(THREE_LOOK_RULE, /^ {2}- 立体（three）で作るときの見た目:\n/);
  assert.match(THREE_LOOK_RULE, /1つずつ大きさ・向き・欠け方・色の濃さを少しずつ変え/);
  assert.match(THREE_LOOK_RULE, /揺れ始めの時間をずらす/);
  assert.match(THREE_LOOK_RULE, /画面に映らない所に置いた物の、影や映り込みだけ/);
  assert.match(THREE_LOOK_RULE, /金属・ガラス・濡れた物・つやのある物が主役なら、three_addons の景色の映り込み（RoomEnvironment）/);
  assert.match(THREE_LOOK_RULE, /1つの定数で外せる/);
  assert.match(THREE_LOOK_RULE, /同じカメラの位置で見た目と1秒のコマ数を比べ/);
  // 名前を挙げたライブラリと部品が、使える一覧にある（消えたのに指示だけ残らないように）
  assert.ok(TOOL_LIB_NAMES.includes("three_addons"));
  assert.ok(TOOL_LIBS.three_addons.entries?.includes("environments/RoomEnvironment"));
});

test("ツールのチェックの AI に、枠が hidden を必ず効かせることを伝える（提案箱 #152・#79 で、枠を知らずに「消えない」と止めた）", () => {
  const p = { solution: "返信の文体から世代を当てる", brief: null } as unknown as Parameters<typeof toolReviewSystem>[0];
  const sys = toolReviewSystem(p);
  assert.match(sys, /\[hidden\]\{display:none!important\} を差し込む/);
  assert.match(sys, /!important を付け、しかも詳細度が \[hidden\] と同じか高い/);
  assert.match(sys, /:where\(\) や要素名だけで指定したものは、!important でも hidden が勝つ/); // PR #298 の ai-review の指摘
  // 伝えている中身が、実際の枠と同じであること（枠の作りが変わったら、ここも直す）
  assert.ok(wrapToolHtml("<p>x</p>").includes("[hidden]{display:none!important}"));
});

test("ツールのチェックの AI に、ページがいつも用意している窓口（シェア・スマホの動き）を伝え、許されていない・用意されているか不明と書かせない（12/18 に運営者が決めた。#106・#102 で誤りの指摘になった）", () => {
  const p = { id: 1, solution: "外野手の目線で本塁へ投げる", brief: null, needs: null, needs_done: null } as unknown as Parameters<typeof toolReviewSystem>[0];
  const sys = toolReviewSystem(p);
  for (const fn of ["labShare", "labResult", "labShareImage", "labShareTo", "labMotion", "labStore", "labAssets"]) assert.ok(sys.includes(`window.${fn}`) || sys.includes(`・${fn}`), fn);
  assert.match(sys, /labShareTo\("x"\) はページが X の投稿画面を開き/);
  assert.match(sys, /どのツールでもページがいつも用意している（labData は、データのある案件で用意している）ので、「ページに用意されているか不明」「許可されていない関数」とは書かない/);
  // 窓口の説明は、使ってよい物の決まり（外部への通信 などの行）の中に入れる（ほかの箇条の補足に見えないように。PR #481 の ai-review の指摘）
  const line = sys.split("\n").find((l) => l.startsWith("- 外部への通信")) ?? "";
  assert.match(line, /labShareTo/);
  assert.match(line, /とは書かない/);
  // 中身が、実際の枠と同じであること（枠の作りが変わったら、ここも直す）
  const wrapped = wrapToolHtml("<p>x</p>");
  for (const fn of ["labShare", "labResult", "labShareImage", "labShareTo", "labMotion", "labStore"]) assert.ok(wrapped.includes(`window.${fn}=`) || wrapped.includes(`window.${fn} =`) || wrapped.includes(`window.${fn}={`), fn);
  // データのある案件では、枠が window.labData を置く（PR #481 の ai-review の指摘）
  assert.ok(wrapToolHtml("<p>x</p>", { data: [{ a: 1 }] }).includes("window.labData="));
  assert.ok(!wrapped.includes("window.labData="));
});

test("アイデア出しに、ライブラリを勧める書き方で、向いている遊びと一緒に渡す（12/3 に運営者が決めた）", () => {
  const rule = IDEA_LIBS_RULE();
  assert.match(rule, /遠慮せずに使う前提で考え、solution に、どのライブラリを何にどう使うかを書く/);
  assert.match(rule, /ライブラリなしで十分に作れる案には、無理に使わない/);
  assert.match(rule, /solution で使えるのは、この一覧のライブラリだけ/); // 一覧の外は使えない（PR #302 の ai-review の指摘）
  assert.match(rule, /一覧にないものを使いたいときは、下の lib_wish に書く/);
  for (const n of TOOL_LIB_NAMES) {
    assert.ok(TOOL_LIBS[n].idea.length > 0, n);
    assert.ok(rule.includes(`${TOOL_LIBS[n].npm}（`) && rule.includes(TOOL_LIBS[n].idea), n);
  }
  assert.doesNotMatch(rule, /決まったライブラリだけを使える（/); // 止める向きの書き出しにしない
  // 3D を使うかは、動きの向きではなく、何が売りかで決める。アイデア出しと作る側で同じ基準にする（12/8 に運営者が決めた）
  for (const text of [rule, toolRules(null)]) {
    assert.match(text, /奥行き・質感・光・壊れ方などの本物らしさが売りになるなら、動きが横や縦の一方向だけの遊びでも使う。文・当たった驚き・データが売りのものや、飾りだけのためには使わない/);
    assert.doesNotMatch(text, /3D が遊びの中心のときだけ/);
  }
});

test("ツールのチェックの AI に、確かめて問題がなかったことは checked に書かせ、issues には直すべき問題だけを書かせる（提案箱 #297。確かめの文が issues に入り、通る版が止まっていた）", () => {
  const p = { id: 1, solution: "返信の文体から世代を当てる", brief: null, needs: null, needs_done: null } as unknown as Parameters<typeof toolReviewSystem>[0];
  const sys = toolReviewSystem(p);
  assert.match(sys, /issues には直すべき問題だけを書く/);
  assert.match(sys, /checked に書く/);
  assert.match(sys, /\{"ok":true または false,"issues":\["直すべき問題"\],"checked":\["確かめて問題がなかったこと"\]\}/);
  // checked は任意で、形が違っても答えは捨てない（LPのチェックなど、ほかの使い手の答えを落とさない。PR #587 の GPT のレビューの指摘）
  assert.ok(isReview({ ok: true, issues: [] }));
  assert.ok(isReview({ ok: true, issues: [], checked: ["修正指示1: 直っている"] }));
  assert.ok(isReview({ ok: true, issues: [], checked: null }));
  assert.ok(isReview({ ok: true, issues: [], checked: "問題なし" }));
  // 記録に残す checked は、文字だけにする
  assert.deepEqual(reviewChecked(["修正指示1: 直っている", 1, null]), ["修正指示1: 直っている"]);
  assert.deepEqual(reviewChecked(null), []);
  assert.deepEqual(reviewChecked("問題なし"), []);
  assert.deepEqual(reviewChecked(undefined), []);
});

test("枠の中で動く: 埋め込んだ zzfx（window.ZzFX）で、効果音の音を作って鳴らせる（外から読み込まない。1/1 に足した）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const requests: string[] = [];
    page.on("request", (r) => { if (!r.url().startsWith("about:") && !r.url().startsWith("data:")) requests.push(r.url()); });
    const html = `<button id="b">鳴らす</button><script>
      var out = {};
      try {
        const { zzfx, ZZFX } = window.ZzFX;
        var samples = ZZFX.buildSamples(...[,,1675,,.06,.24,1,1.82,,,837,.06]);
        out.samples = samples instanceof Float32Array && samples.length > 1000 && samples.some(function (x) { return Math.abs(x) > 0.01; });
        var hit = new window.ZzFX.ZZFXSound([,,90,,.01,.3,4,,,,,,,,1]); // 使い方（use）に書いたのと同じ書き方
        out.sound = hit.samples.length > 0;
        out.ctx = ZZFX.audioContext instanceof AudioContext;
        ZZFX.volume = 0;
        out.played = typeof zzfx(...[,,220]).stop === "function" && typeof hit.play().stop === "function";
      } catch (e) { out.error = String(e); }
      parent.postMessage({ result: out }, "*");
    </script>${tag(["zzfx"])}`;
    await page.setContent('<iframe id="f" sandbox="allow-scripts"></iframe><script>addEventListener("message", function (e) { if (e.data && e.data.result) window.__result = e.data.result; });</script>');
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(html, { libs: await libsForHtml(html) }));
    await page.waitForFunction("!!window.__result", null, { timeout: 5000 });
    assert.deepEqual(await page.evaluate("window.__result"), { samples: true, sound: true, ctx: true, played: true });
    assert.deepEqual(requests, [], "外への読み込みがない");
  } finally {
    await browser.close();
  }
});
