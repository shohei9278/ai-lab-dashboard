import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { launch } from "../src/lib/freePage";
import { toolRules } from "../src/lib/loop";
import { composeShare, splitTags, xIntentUrl } from "../lp-site/src/lp/shareCompose";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// 遊んだ人のシェア: 「Xでポスト」と「共有」の2つにそろえ、ツールの中のボタンもページと同じ文・同じリンクにする（12/14 に運営者が決めた）
// #101 で、結果の画面のシェアは文のコピーだけ、メニューのシェアは X の投稿画面で、動きが違った。文はハッシュタグが2回・真ん中にも入っていた

const URL1 = "https://hitoride.vercel.app/p101?r=0";

test("シェアの文: 結果の一文を本文にし、タグは両方から集めて1回だけ最後に。X は本文 → リンク → タグ", () => {
  const post = composeShare("三塁手で連続アウト0人。最後はふつうの打者のゴロでセーフ。 #三塁手30人連続アウト", "三塁手の目線で打球をさばいて、何人連続でアウトにできるか。 #三塁手30人連続アウト #野球", URL1);
  assert.equal(post.body, "三塁手で連続アウト0人。最後はふつうの打者のゴロでセーフ。");
  assert.equal(post.tags, "#三塁手30人連続アウト #野球");
  assert.equal(post.x, `三塁手で連続アウト0人。最後はふつうの打者のゴロでセーフ。\n\n${URL1}\n\n#三塁手30人連続アウト #野球`);
  // OS の共有は、本文とタグを text、リンクを url で渡す
  assert.deepEqual(post.share, { text: "三塁手で連続アウト0人。最後はふつうの打者のゴロでセーフ。\n\n#三塁手30人連続アウト #野球", url: URL1 });
  // X には、リンクも本文に入れて渡す（url で別に渡すと、X がタグの後ろに付ける）
  // 運営のアカウントを via で付ける（遊んだ人の投稿に「via @hitoride_app」と出る）
  assert.equal(xIntentUrl(post), `https://x.com/intent/post?text=${encodeURIComponent(post.x)}&via=hitoride_app`);
  assert.equal(xIntentUrl(post, ""), `https://x.com/intent/post?text=${encodeURIComponent(post.x)}`);
  // 結果がまだなければ、紹介ページのシェアの文を本文にする。タグがなければ本文 → リンク
  assert.equal(composeShare("", "何人連続でアウトにできるか。#野球", URL1).x, `何人連続でアウトにできるか。\n\n${URL1}\n\n#野球`);
  assert.equal(composeShare("", "何人いける？", URL1).x, `何人いける？\n\n${URL1}`);
  // 文の途中のタグは本文のまま。空白なしで続くタグも1つずつに分け、同じものは1つにする（PR #434 の ai-review の指摘）
  assert.deepEqual(splitTags("#野球 好きなら一度は"), { body: "#野球 好きなら一度は", tags: [] });
  assert.equal(composeShare("結果。#野球#野球", "遊ぶ #野球", URL1).tags, "#野球");
  // 結果の一文がタグだけなら、本文は紹介ページのシェアの文で補い、タグは重ねない
  assert.deepEqual(splitTags("#野球 #ブラウザゲーム"), { body: "", tags: ["#野球", "#ブラウザゲーム"] });
  assert.equal(composeShare("#野球", "何人いける？ #野球", URL1).x, `何人いける？\n\n${URL1}\n\n#野球`);
  // 本文がどちらも空なら、空の段落を作らない
  assert.deepEqual(composeShare("#野球", "", URL1).share, { text: "#野球", url: URL1 });
});

test("ツールを作る決まり: 結果の一文にタグ・URL・「—」を入れず、結果のシェアは Xでポスト・共有の2つ（labShareTo）にし、画像は先に預ける（labShareImage）", () => {
  const rules = toolRules(null, true);
  assert.match(rules, /ハッシュタグ・URL は入れない（ページが付ける）/);
  assert.match(rules, /「—」「-」「\?」のような記号を入れない/);
  assert.match(rules, /「Xでポスト」と「共有」の2つにし、押したら window\.labShareTo/);
  // 今あるツールを直すときも、コピーのボタンなどなら2つのボタンにそろえる（12/14 に運営者が決めた）
  assert.match(rules, /今あるツールを直すときに、結果のシェアが文をコピーするボタンなど、window\.labShareTo を使わない形なら、今回の修正指示になくても、上の「Xでポスト」と「共有」の2つにそろえる/);
  assert.match(rules, /window\.labShare を呼んだあとに window\.labShareImage && window\.labShareImage\(その Blob, 番号\) で預ける。番号は window\.labShare が返す結果の番号/);
});

test("ツールの枠の窓口: labShareImage は画像だけをページに預け、labShareTo は X をページに頼み、共有は枠の中で開けなければページに頼む。ページの文とリンクを受け取る", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe><script>
      window.got = [];
      addEventListener("message", function (e) {
        var d = e.data; if (!d || typeof d.__lab !== "string" || d.__lab.indexOf("share-") !== 0 || d.__lab === "share-text") return;
        window.got.push(d.__lab === "share-image" ? { __lab: d.__lab, type: d.image.type, size: d.image.size, blob: d.image instanceof Blob } : d);
      });
    </script>`);
    const tool = `<script>window.run = async function () {
      labShareImage(new Blob(["x"], { type: "text/plain" }));
      labShareImage(new Blob([new Uint8Array(10)], { type: "image/png" }));
      labShareTo("x");
      labShareTo("nope");
      labShareTo("share");
    };</script>`;
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(tool));
    await page.waitForTimeout(300);
    // ページが組み立てた文とリンクを渡す（この枠には web-share の許可がないので、共有は枠の中では開けず、ページに頼む）
    await page.locator("#f").evaluate((el, u) => (el as HTMLIFrameElement).contentWindow!.postMessage({ __lab: "share-info", text: "本文\n\n#野球", url: u }, "*"), URL1);
    await page.waitForTimeout(100);
    await page.frames()[1].evaluate("window.run()");
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate("window.got"), [
      { __lab: "share-image", type: "image/png", size: 10, blob: true },
      { __lab: "share-to", kind: "x" },
      { __lab: "share-to", kind: "share" },
    ]);
  } finally {
    await browser.close();
  }
});

test("ツールの枠の窓口: 結果の番号で、作っている間に次の結果が出た画像を捨て、今の結果の文とリンクが届いているときだけ枠の中で共有を開く（PR #434 の ai-review の指摘）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe><script>
      window.got = [];
      addEventListener("message", function (e) {
        var d = e.data; if (!d || typeof d.__lab !== "string") return;
        if (d.__lab === "share-image") window.got.push({ __lab: d.__lab, size: d.image.size, n: d.n });
        else if (d.__lab === "share-text") window.got.push({ __lab: d.__lab, text: d.text, n: d.n });
        else if (d.__lab === "share-to" || d.__lab === "shared") window.got.push(d);
      });
    </script>`);
    // 枠の中の OS の共有の画面を、呼ばれた中身を残すものに差し替える
    const tool = `<script>
      window.calls = [];
      Object.defineProperty(navigator, "share", { configurable: true, value: function (d) { window.calls.push({ text: d.text, url: d.url, files: (d.files || []).map(function (f) { return f.name + ":" + f.size; }) }); return Promise.resolve(); } });
      Object.defineProperty(navigator, "canShare", { configurable: true, value: function () { return true; } });
      window.png = function (n) { return new Blob([new Uint8Array(n)], { type: "image/png" }); };
      window.step1 = function () { window.a = labShare("結果A"); return [window.a, labShareImage(png(10), window.a)]; };
      window.step2 = function () { labShareTo("share"); };
      window.step3 = function () { var b = labShare("結果B"); return [b, labShareImage(png(20), window.a)]; };
    </script>`;
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(tool));
    await page.waitForTimeout(300);
    const frame = page.frames()[1];
    const info = (text: string, n: number) => page.locator("#f").evaluate((el, a) => (el as HTMLIFrameElement).contentWindow!.postMessage({ __lab: "share-info", text: a.text, url: a.url, n: a.n }, "*"), { text, url: URL1, n });
    // 結果A: 番号1。番号を付けて預けた画像は受け付ける
    assert.deepEqual(await frame.evaluate("window.step1()"), [1, true]);
    // ページから結果Aの文とリンクが届いたら、枠の中で画像つきの共有を開く
    await info("結果A", 1);
    await page.waitForTimeout(100);
    await frame.evaluate("window.step2()");
    await page.waitForTimeout(200);
    assert.deepEqual(await frame.evaluate("window.calls"), [{ text: "結果A", url: URL1, files: ["result.png:10"] }]);
    // 結果Aの画像を作っている間に結果B（番号2）が出た: 遅れて届いた結果Aの画像は捨てる
    assert.deepEqual(await frame.evaluate("window.step3()"), [2, false]);
    // ページの文とリンクがまだ結果Aのもの（番号1）なら、枠の中では開かず、ページに頼む
    await frame.evaluate("window.step2()");
    await page.waitForTimeout(200);
    assert.equal((await frame.evaluate("window.calls") as unknown[]).length, 1);
    // 結果Bの文とリンクが届いたら、画像なしで開く（結果Aの画像は付けない）
    await info("結果B", 2);
    await page.waitForTimeout(100);
    await frame.evaluate("window.step2()");
    await page.waitForTimeout(200);
    assert.deepEqual((await frame.evaluate("window.calls") as unknown[])[1], { text: "結果B", url: URL1, files: [] });
    assert.deepEqual(await page.evaluate("window.got"), [
      { __lab: "share-text", text: "結果A", n: 1 },
      { __lab: "share-image", size: 10, n: 1 },
      { __lab: "shared", image: true },
      { __lab: "share-text", text: "結果B", n: 2 },
      { __lab: "share-to", kind: "share" },
      { __lab: "shared", image: false },
    ]);
  } finally {
    await browser.close();
  }
});
