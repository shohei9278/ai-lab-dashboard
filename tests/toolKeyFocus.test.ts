import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "../src/lib/freePage";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// 枠の中を押したら、キーがツールに届く（lp-site/src/lp/toolHtml.ts の BRIDGE）
// 押したときに preventDefault するツールは、押しても枠がキーの入力先にならず、矢印キーで外のページが動いていた
// （#86「のびろ、お餅」。ゲームの紹介サイトに埋め込んだページで、サイトの人が見つけた）

type Page = import("playwright-core").Page;

// 縦に長いページの途中にツールの枠を置き、act のあとの、外のページの位置・枠の中の window.got を返す
async function embedded(body: string, act: (page: Page) => Promise<void>): Promise<{ scroll: number; got: string } | string> {
  const browser = await launch();
  if (typeof browser === "string") return browser;
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<body style="margin:0"><div style="height:900px"></div><iframe id="f" sandbox="allow-scripts" style="width:400px;height:300px;border:0;display:block"></iframe><div style="height:2000px"></div>`);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(body, { fill: true }));
    // 枠の中の準備（イベントの受け取り口まで）ができてから操作する（決まった時間だけ待つと、遅い環境で先に操作してしまう。PR #395 の ai-review の指摘）
    const frame = (await (await page.locator("#f").elementHandle())!.contentFrame())!;
    for (let i = 0; i < 100 && !(await frame.evaluate("document.readyState === 'complete' && window.got !== undefined").catch(() => false)); i++) await page.waitForTimeout(100);
    await page.evaluate("scrollTo(0, 700)");
    await page.waitForTimeout(100);
    await act(page);
    await page.waitForTimeout(300);
    return { scroll: (await page.evaluate("scrollY")) as number, got: (await frame.evaluate("String(window.got)")) as string };
  } finally {
    await browser.close();
  }
}

// 枠は、外のページの 700px の所から見て y=200〜500 にある
const GAME = `<canvas id="c" width="400" height="300" style="display:block"></canvas><script>
  window.got = "";
  c.addEventListener("pointerdown", function (e) { e.preventDefault(); try { c.setPointerCapture(e.pointerId); } catch (_) {} });
  addEventListener("keydown", function (e) { window.got += e.key + " "; e.preventDefault(); });
</script>`;

test("キー: 押したときに preventDefault するツールでも、枠を押したら矢印キーがツールに届き、外のページは動かない", async (t) => {
  const r = await embedded(GAME, async (page) => { await page.mouse.click(200, 350); await page.keyboard.press("ArrowUp"); });
  if (typeof r === "string") return t.skip(r);
  assert.deepEqual(r, { scroll: 700, got: "ArrowUp " });
});

test("キー: 枠を押していなければ、キーを取り上げない（外のページをキーで動かせる）", async (t) => {
  const r = await embedded(GAME, async (page) => { await page.mouse.click(600, 100); await page.keyboard.press("ArrowUp"); });
  if (typeof r === "string") return t.skip(r);
  assert.equal(r.got, "");
  assert.ok(r.scroll < 700, `外のページが動く（scroll=${r.scroll}）`);
});

test("キー: 入力欄を押したら、その欄に文字が入る（別の所を押しても、次に押した欄に入る）", async (t) => {
  const r = await embedded(`<input id="a" style="position:absolute;left:0;top:0;width:200px;height:40px"><input id="b" style="position:absolute;left:0;top:100px;width:200px;height:40px"><script>
    window.got = "";
    document.addEventListener("input", function () { window.got = a.value + "/" + b.value; });
  </script>`, async (page) => {
    await page.mouse.click(50, 220); await page.keyboard.type("x");
    await page.mouse.click(600, 100);
    await page.mouse.click(50, 320); await page.keyboard.type("y");
  });
  if (typeof r === "string") return t.skip(r);
  assert.equal(r.got, "x/y");
});

test("キー: 右クリックでは、枠をキーの入力先にしない（PR #395 の ai-review の指摘）", async (t) => {
  const r = await embedded(GAME, async (page) => { await page.mouse.click(200, 350, { button: "right" }); await page.keyboard.press("ArrowUp"); });
  if (typeof r === "string") return t.skip(r);
  assert.equal(r.got, "");
});
