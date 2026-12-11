import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { launch } from "../src/lib/freePage";

// ツールが頼みごとをする窓口（labStore・labAi・labShared・labRecord・labApi）を、ツールより前に置く（toolHtml.ts の GATES）
// #86 は、開いた瞬間に人数を読む作りで、窓口がツールの後ろにあったため「これまで◯人が挑戦」が出ていなかった（12/11 に運営者が直すと決めた）

// ページ（ToolFrame）の代わり: 共有の保存・記録の頼みに答え、ready-ask には ping を返す
const PARENT = `window.got = []; window.asked = []; addEventListener("message", function (e) {
  var d = e.data || {}, f = document.getElementById("f").contentWindow;
  if (e.source !== f) return;
  if (d.__lab === "ready-ask") f.postMessage({ __lab: "ping" }, "*");
  if (d.__lab === "shared" && e.ports[0]) { window.asked.push(d.op.op); e.ports[0].postMessage({ ok: true, op: "count", players: 20 }); e.ports[0].close(); }
  if (d.__lab === "store-get") { window.asked.push("get"); f.postMessage({ __lab: "store", id: d.id, ok: true, value: "7" }, "*"); }
  if (d.__lab === "store-set") window.asked.push("set");
  if (d.__lab === "got") window.got.push(d.a);
});`;
const PING = `document.getElementById("f").contentWindow.postMessage({ __lab: "ping" }, "*");`;
const FRAME = `<iframe id="f" sandbox="allow-scripts"></iframe>`;
const got = (js: string) => `${js}.then(function (a) { parent.postMessage({ __lab: "got", a: a }, "*"); });`;

test("窓口はツールより前に、1行で置く（ツールの行の番号をずらさない）。結果・シェア・動きの窓口は、これまでどおり後ろ", () => {
  const doc = wrapToolHtml("<p>ツール</p>");
  const before = doc.slice(0, doc.indexOf("<p>ツール"));
  assert.equal(before.split("\n").length, 1);
  const after = doc.slice(before.length);
  for (const k of ["labStore", "labAi", "labShared", "labRecord", "labApi"]) {
    assert.ok(before.includes(`window.${k}=`), k);
    assert.ok(!after.includes(`window.${k}=`), k);
  }
  for (const k of ["labShare", "labResult", "labMotion"]) {
    assert.ok(!before.includes(`window.${k}=`), k);
    assert.ok(after.includes(`window.${k}=`), k);
  }
});

test("開いた瞬間に窓口を呼んでも答えが届く。ページの準備が枠より遅くても・先でも（#86 の「これまで◯人が挑戦」）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const tool = wrapToolHtml(`<script>if (window.labShared) ${got("window.labShared.count()")} if (window.labStore) ${got("window.labStore.get()")}</script>`);
    const load = () => page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, tool);
    const sorted = async () => ((await page.evaluate("window.got")) as unknown[]).map((x) => JSON.stringify(x)).sort();
    const want = [{ ok: true, op: "count", players: 20 }, 7].map((x) => JSON.stringify(x)).sort();
    // ① 枠が先に読み込まれて頼み、ページはあとから受け取り口を付けて ping を送る（公開サイトでふつうに起きる）
    await page.setContent(FRAME);
    await load();
    await page.waitForTimeout(500);
    await page.evaluate(`${PARENT} ${PING}`);
    await page.waitForTimeout(300);
    assert.deepEqual(await sorted(), want);
    // ② ページが先に受け取り口を付けた（枠の ready-ask に ping を返す）
    await page.setContent(FRAME);
    await page.evaluate(PARENT);
    await load();
    await page.waitForTimeout(500);
    assert.deepEqual(await sorted(), want);
    assert.deepEqual((await page.evaluate("window.asked") as string[]).sort(), ["count", "get"], "頼みは1回ずつだけ届く");
  } finally {
    await browser.close();
  }
});

test("窓口: 待ちきれなくなった頼みは、ページの準備ができてもあとから送らない（false と答えたのに保存される、とならないように）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(FRAME);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(`<script>window.labStore.set(1).then(function (a) { window.answer = a; });</script>`));
    await page.waitForTimeout(2000); // 保存の頼みを待つのは1.5秒
    assert.equal(await page.frames()[1].evaluate("window.answer"), false);
    await page.evaluate(`${PARENT} ${PING}`);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate("window.asked"), []);
  } finally {
    await browser.close();
  }
});

test("窓口: ツールが同じ名前の関数や変数でつぶしても、読み込みが終わったら使える（後ろに置いていたときと同じ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.setContent(FRAME);
    await page.evaluate(PARENT);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(`<script>
      function labShared() {} var labStore = null;
      addEventListener("DOMContentLoaded", function () { ${got("window.labShared.count()")} ${got("window.labStore.get()")} });
    </script>`));
    await page.waitForTimeout(500);
    assert.deepEqual(errors, []);
    assert.equal(((await page.evaluate("window.got")) as unknown[]).length, 2);
  } finally {
    await browser.close();
  }
});
