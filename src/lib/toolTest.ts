import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { wrapToolHtml } from "../../lp-site/src/lp/toolHtml";
import { PLAY_MIN_HEIGHT } from "../../lp-site/src/lp/inApp";
import type { ToolImages } from "../../lp-site/src/lp/content";
import { dataDir } from "./db";
import { launchBrowser } from "./browser";
import { libsForHtml, toolLibNames } from "../../lp-site/src/lp/toolLibs";

// 動くツールを、公開する前に本物のブラウザ（スマホの画面幅）で動かして確かめる
// - 開いたとき・操作したときにエラーが出ないか
// - ボタンなどを押すと画面が変わるか（結果が出るか）
// - スマホ幅で横にはみ出していないか
// - 画面に、中身の入っていない値（undefined・NaN・Invalid Date・[object Object]）がそのまま出ていないか
//   （12/10 の週の外の調べもので、ほかの人が AI に作らせたものの確かめに入れていると分かった。運営者が足すと決めた）
// - 操作したときに「使った」の知らせ（公開サイトの計測のもと）が出るか。出ないと、公開しても利用が0人と数えられる
// - 振って遊ぶツール（window.labMotion を使う）は、振る動きを流すと、振らずに待ったときより画面が変わるか
//   （#72 で、強く振っても雪がほとんど舞わなかった。運営者が実機で見つけたものを、公開前に見つけられるように）
// - 遊びの短いページのツール（short）は、決まった高さ（640px）の画面で、押す所が画面の下に出ていないか
//   （X などのアプリの中で、いちばん下の操作が隠れた。運営者が見つけたものを、公開前に見つけられるように）
// - 遊びの短いページのツールで、キー（矢印・スペースなど）でも遊べるものは、PC の大きさでページに埋め込んで開き、押してからキーを押して、ツールに届くか・外のページが動かないか
//   （#86 で、案内のとおりに矢印キーを押しても遊べず、外のページが動いていた。載せてくれるゲームの紹介サイトの人が見つけた。運営者が足すと決めた）
// - 3D（WebGL）のツールは、1秒に描ける画面の数を測る。サーバーには GPU がなく、CPU で代わりに描く（SwiftShader）ので、
//   重い場面は、テストの画面も宣伝の動画の録画も、1秒に数コマになる（12/8 に本番で測った。物800個・影あり・粒2万で約3コマ、物150個・影ありで約20〜25コマ）。
//   遅すぎるものは、直しの指摘として返す（運営者が決めた。実際のスマホは GPU で描くので速いが、いちばん効く届け方の動画がカクカクになる）
// - 3D（WebGL）のツールは、WebGL を使えない端末・ブラウザのつもりでも開き、ボタンを押していって、エラーで止まらないかを見る
//   （#102 の第11版が、WebGL を使えない来た人の画面で、three の描画の準備（WebGLRenderer）の失敗のまま止まっていた。12/21 に本番のエラーの集計で見つけ、運営者が足すと決めた）
// ブラウザが無い環境（サーバーなど）では、テストを飛ばして理由を返す

export type ToolTest = {
  ok: boolean;
  skipped?: string;
  errors: string[];
  clicked: number;
  changed: boolean;
  overflow: boolean;
  leaked?: string[]; // 画面に出ていた、中身の入っていない値（undefined・NaN など。この確かめを足す前のテストの結果には無い）
  used?: boolean; // 「使った」の知らせが出たか（この確かめを足す前のテストの結果には無い）
  motion?: { idle: number; shake: number; ok: boolean }; // 振って遊ぶツールで、振らずに待ったとき・振ったときに変わった画面の割合（0〜1）
  offscreen?: string[]; // 短いページのツールで、決まった高さの画面の下に出ていた押す所の名前
  keys?: { keys: string[]; reached: boolean; handled: boolean; scrolled: string[]; ok: boolean }; // キーでも遊べるツールで、押したキー・枠に届いたか・ツールが受け取ったか（preventDefault）・外のページが動いたキー
  fps?: { value: number | null; ok: boolean; error?: string }; // 3D（WebGL）のツールで、テストのブラウザが1秒に描けた画面の数（開いてすぐと、押したあとの遅い方。どちらも測れなければ null）。ok は両方を測れて TOOL_MIN_FPS 以上か。error は測れなかった理由
  noWebgl?: { errors: string[]; ok: boolean }; // 3D（WebGL）のツールを、WebGL を使えないつもりで開いて押していったときに出たエラー（この確かめを足す前のテストの結果には無い）
  screenshot?: string; // dataDir("screenshots") の中のファイル名（押したあとのページ全体）
  firstShot?: string; // 開いてすぐ、何も押す前の1画面（dataDir("screenshots") の中のファイル名）。一覧のカードとシェア画像に使う
  firstShotError?: string; // 何も押す前の1画面を撮れなかったときの理由（撮れないとカードはイラストのままになるので、記録に残す。テストの合否には入れない）
  at: string;
};

// 画面の文の中の、中身の入っていない値（英字の単語の一部は数えない。「undefinedness」などを拾わないように）
const LEAK_RE = /(?<![A-Za-z])(undefined|NaN|Invalid Date|\[object Object\])(?![A-Za-z])/g;
export function leakedValues(...texts: string[]): string[] {
  return [...new Set(texts.flatMap((t) => [...t.matchAll(LEAK_RE)].map((m) => m[1])))].slice(0, 4);
}
// 入力欄・ボタンの欄に入っている値（innerText には出ないので別に読む。結果を読み取り専用の欄に出すツールがあるため。PR #381 の ai-review の指摘）
// 見えない欄（type=hidden・hidden 属性や親が隠れている・visibility: hidden）と、値が画面に出ないチェックボックス・ラジオは読まない（PR #382 の ai-review の指摘）
const FIELD_VALUES_JS = `Array.prototype.filter.call(document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea"), function (el) { return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"; }).map(function (el) { return el.value; }).join("\\n")`;

// 押す所（順に押す流れ・センサーまで進む流れ）と、画面の下に出ていないかを見る操作の所（押す所に、入力欄・選択肢を足したもの）
// 両方の確かめで食い違わないよう、ここにまとめる（PR #125 の ai-review の指摘）
const PRESSABLE = "button, [role=button], input[type=button], input[type=submit], input[type=checkbox], input[type=radio], a[href^='#']";
const CONTROLS = `${PRESSABLE}, input:not([type=hidden]), select, textarea`;

// 3D のツールで、これより少ないと「重い」と返す1秒の画面の数（12/8 に本番で測った。重い場面は約3コマ、物150個・影ありの中くらいは約20〜25コマ。
// 同じときに動いているほかの作業で少し遅くなっても、中くらいの場面を止めないよう、低めにしている）
export const TOOL_MIN_FPS = 10;
const FPS_LIMIT_MS = 10_000;
// 3D（WebGL）を使うツールか。three.js は、使うツールが必ず書く宣言（lab-libs）で見分ける（window.THREE・別名など、書き方に左右されないように）
// WebGL を自分で使うものは、種類の名前（"webgl" など）が文字として書かれているかで見る（getContext の書き方や、変数に入れて渡す形に左右されないように。PR #354 の ai-review の指摘）
export const uses3d = (html: string) => toolLibNames(html).names.includes("three") || /["'`](?:webgl2?|experimental-webgl)["'`]/.test(html);
// 1秒の間に描けた画面の数。ページの画面の書き換えの合図（requestAnimationFrame）を数える。ツールの描画が重いと、同じ1秒に入る数が減る
// （ブラウザに渡す関数の中で名前を付けた関数を作らないよう、文字で渡す。下の offscreenTargets と同じ理由）
const FRAME_RATE_JS = `new Promise(function (res) { var n = 0, t0 = performance.now(); requestAnimationFrame(function f() { n++; var dt = performance.now() - t0; if (dt < 1000) requestAnimationFrame(f); else res(Math.round(n * 10000 / dt) / 10); }); })`;
export type FrameRate = { value: number } | { error: string };
// 合図が来ないまま待ち続けて自動テストが止まらないよう、上限を付ける。時間切れは、描けていないので 0 コマとする（PR #354 の ai-review の指摘）
export async function frameRate(page: Pick<Page, "evaluate">, limitMs = FPS_LIMIT_MS): Promise<FrameRate> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      (page.evaluate(FRAME_RATE_JS) as Promise<number>).then((value): FrameRate => ({ value }), (e: unknown): FrameRate => ({ error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200) })),
      new Promise<FrameRate>((res) => { timer = setTimeout(() => res({ value: 0 }), limitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// 開いてすぐと、押したあとの遅い方で決める。片方でも測れなければ、測れた方が速くても合格にしない
export function fpsResult(rates: FrameRate[]): NonNullable<ToolTest["fps"]> {
  const values = rates.flatMap((r) => ("value" in r ? [r.value] : []));
  const error = rates.flatMap((r) => ("error" in r ? [r.error] : []))[0];
  const value = values.length ? Math.min(...values) : null;
  return { value, ok: error === undefined && value !== null && value >= TOOL_MIN_FPS, ...(error !== undefined ? { error } : {}) };
}

async function launch(): Promise<Browser | string> {
  return (await launchBrowser()) ?? "テスト用のブラウザ（Chrome）が見つからないため、自動テストを飛ばしました";
}

// opts: じっくり案件のデータ・人が入れた画像と、Google Fonts を使ってよいか（公開サイトの枠と同じ形で入れて動かす）
// short: 遊びの短いページで出すツール（決まった高さの画面で動かし、押す所が画面の中にあるかを見る）
export async function testTool(html: string, name: string, opts: { data?: unknown[]; fonts?: boolean; images?: ToolImages; short?: boolean } = {}): Promise<ToolTest> {
  const at = new Date().toISOString();
  const browser = await launch();
  if (typeof browser === "string") return { ok: true, skipped: browser, errors: [], clicked: 0, changed: false, overflow: false, at };
  // 何も押す前の1画面の結果。このあとの処理が失敗しても、撮れた・撮れなかった理由を失わないよう、try の外に置く
  let shot: { firstShot: string } | { firstShotError: string } | Record<string, never> = {};
  try {
    const height = opts.short ? PLAY_MIN_HEIGHT : 812;
    const ctx = await browser.newContext({ viewport: { width: 375, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`エラー: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error") errors.push(`コンソール: ${m.text()}`); });
    // lab-libs で書いたライブラリも、公開サイトと同じく枠の中に埋め込む（toolLibs.ts）
    await page.setContent(wrapToolHtml(html, { data: opts.data, fonts: opts.fonts, images: opts.images, libs: await libsForHtml(html) }), { waitUntil: "load", timeout: 10_000 });
    await page.waitForTimeout(500);
    // 一覧のカードとシェア画像に使う、何も押す前の1画面（撮れなくてもテストは続ける）
    const firstShot = `${name.replace(/[^a-z0-9-]/gi, "_")}-first.png`;
    const shotError = await page.screenshot({ path: path.join(dataDir("screenshots"), firstShot), timeout: 10_000 }).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300),
    );
    shot = shotError === null ? { firstShot } : { firstShotError: shotError };
    const before = await page.evaluate(() => document.body.innerText);
    // 枠の中のスクリプトは、親の画面に「使った」を知らせる。テストでは枠に入れないので、自分あての知らせを受け取って数える
    // （setContent では addInitScript が効かないため、開いたあとに受け取り口を付ける。操作はこのあとに行う）
    await page.evaluate(() => {
      addEventListener("message", (e) => { if ((e.data as { __lab?: string } | null)?.__lab === "use") (window as unknown as { __labUsed?: boolean }).__labUsed = true;
        // 結果が出た知らせ（window.labResult・labShare）。このあとの画面は、押す所がすべて1画面に入っていなくてもよい（offscreenTargets）
        // 静かな知らせ（quiet。遊んでいる途中にシェアの文を更新するだけ）は、結果に数えない
        const d = e.data as { __lab?: string; quiet?: boolean } | null;
        if (d?.__lab === "result" || (d?.__lab === "share-text" && !d.quiet)) (window as unknown as { __labResult?: boolean }).__labResult = true; });
    });
    const offscreen = new Set<string>();
    const inResult = resultScene();
    const lookOffscreen = async () => { for (const x of await offscreenTargets(page, inResult(await page.evaluate(SCENE_JS) as Scene))) offscreen.add(x); };
    if (opts.short) await lookOffscreen();
    // 3D のツールは、開いてすぐの描く速さを測る（押したあとにも測り、遅い方を使う。始めるボタンを押してから重くなるツールがあるため）
    const fps0 = uses3d(html) ? await frameRate(page) : undefined;

    // 空の入力欄に、それらしい値を入れる
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll("input"))) {
        if (el.value) continue;
        const v = { number: "30", date: "2000-01-01", range: "", text: "テスト", search: "テスト", "": "テスト" }[el.type as "number"];
        if (v) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }
      }
      for (const s of Array.from(document.querySelectorAll("select"))) {
        if (s.options.length > 1 && s.selectedIndex <= 0) { s.selectedIndex = 1; s.dispatchEvent(new Event("change", { bubbles: true })); }
      }
    });
    // 入力したあとに出てくるボタンも、押す前に確かめる（押すときは自動でスクロールされて、見逃すため。PR #125 の ai-review の指摘）
    if (opts.short) {
      await page.waitForTimeout(150);
      await lookOffscreen();
    }
    // 押せるものを順に押す（多すぎるときは最初の20個）
    const targets = page.locator(PRESSABLE);
    const n = Math.min(await targets.count(), 20);
    let clicked = 0;
    // 押すたびの画面の文（途中の結果の画面にだけ NaN が出て、「もう一度」で消えることがあるため）
    const seen: string[] = [await page.evaluate(FIELD_VALUES_JS) as string];
    for (let i = 0; i < n; i++) {
      const t = targets.nth(i);
      try {
        if (!(await t.isVisible())) continue;
        await t.click({ timeout: 1000 });
        clicked++;
        await page.waitForTimeout(150);
        seen.push(await page.evaluate(() => document.body.innerText), await page.evaluate(FIELD_VALUES_JS) as string);
        if (opts.short) await lookOffscreen();
      } catch {}
    }
    await page.waitForTimeout(300);
    const fps = fps0 ? fpsResult([fps0, await frameRate(page)]) : undefined;
    const after = await page.evaluate(() => document.body.innerText);
    // スマホの表示では画面の幅が中身に合わせて広がることがあるので、決まった幅（375px）と比べる
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > 377);
    const used = await page.evaluate(() => !!(window as unknown as { __labUsed?: boolean }).__labUsed);

    const file = `${name.replace(/[^a-z0-9-]/gi, "_")}.png`;
    await page.screenshot({ path: path.join(dataDir("screenshots"), file), fullPage: true, timeout: 10_000 });
    const uniq = [...new Set(errors)].slice(0, 6).map((e) => e.slice(0, 300));
    const changed = before !== after;
    const leaked = leakedValues(before, ...seen, after, await page.evaluate(FIELD_VALUES_JS) as string);
    const off = [...offscreen].slice(0, 5);
    // 振って遊ぶツールは、開き直して、センサーを使うまで進めてから振る動きを流す（上の順に押す流れでは、一覧などが開いてセンサーまで届かないことがある）
    const motion = /labMotion|labmotion/.test(html) ? await motionCheck(ctx, html, opts) : undefined;
    const keys = opts.short && toolKeys(html).length ? await keysCheck(browser, html, opts) : undefined;
    const noWebgl = fps ? await noWebglCheck(ctx, html, opts) : undefined;
    return {
      ok: uniq.length === 0 && changed && !overflow && leaked.length === 0 && used && (motion?.ok ?? true) && (keys?.ok ?? true) && off.length === 0 && (fps?.ok ?? true) && (noWebgl?.ok ?? true),
      errors: uniq, clicked, changed, overflow, leaked, used, ...(motion ? { motion } : {}), ...(keys ? { keys } : {}), ...(fps ? { fps } : {}), ...(noWebgl ? { noWebgl } : {}), ...(opts.short ? { offscreen: off } : {}), screenshot: file, ...shot, at,
    };
  } catch (e) {
    return { ok: false, errors: [`テストの途中で失敗: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`], clicked: 0, changed: false, overflow: false, ...shot, at };
  } finally {
    await browser.close().catch(() => {});
  }
}

// いま結果の画面か。結果の知らせが来たときに新しく出た文字を覚え、その半分以上が見えている間だけ、結果の画面とみなす
// （「もう一度」で遊びに戻ったあとまで、結果の画面のゆるい見方を続けないように。PR #357 の ai-review の指摘）
// 「コピー」→「コピーしました」のように一部の文字が変わっても、結果の画面のままとみなす。新しい文字がなければ（絵だけの結果など）、次の操作で遊びに戻ったとみなす
export type Scene = { result: boolean; lines: string[] };
const SCENE_JS = `(function () { var r = !!window.__labResult; window.__labResult = false; return { result: r, lines: document.body.innerText.split("\\n").map(function (x) { return x.trim(); }).filter(Boolean) }; })()`;
export function resultScene(): (now: Scene) => boolean {
  let prev: string[] = [], shown: string[] = [];
  return ({ result, lines }) => {
    const added = result ? lines.filter((x) => !prev.includes(x)) : [];
    if (added.length) shown = added;
    prev = lines;
    const on = result || (shown.length > 0 && shown.filter((x) => lines.includes(x)).length * 2 >= shown.length);
    if (!on) shown = [];
    return on;
  };
}

// 決まった高さの画面で、押す所（ボタンなど）が画面の下に出ていないか。名前を返す
// 画面がはみ出してスクロールできるとき（中身が画面より高いとき）だけ見る。はみ出していなければ、画面の外に動かして隠した画面（切り替えの途中など）なので数えない
// 中身をスクロールできる箱（一覧など）の中にあるものと、見えなくした画面（透明・hidden・aria-hidden・inert）の中にあるものも数えない
// （ブラウザに渡す関数の中では、名前を付けた関数を作らない。テストで動かすときに、ブラウザにない補助の関数が差し込まれるため）
async function offscreenTargets(page: Page, result: boolean): Promise<string[]> {
  return page.evaluate(({ sel, result }) => {
    const out: string[] = [];
    let shown = 0; // 最初の1画面に見えている押す所の数
    if (Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) <= innerHeight + 1) return out;
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const r = el.getBoundingClientRect();
      // ページのいちばん上から見た位置で比べる（押す操作で自動でスクロールしたあとでも、見逃さないように）
      if (!r.width || !r.height) continue;
      const below = r.bottom + (window.scrollY || document.body.scrollTop || 0) > innerHeight + 1;
      let skip = false;
      for (let p: Element | null = el; p && p !== document.documentElement; p = p.parentElement) {
        const st = getComputedStyle(p);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) < 0.1 || p.getAttribute("aria-hidden") === "true" || p.hasAttribute("inert")) { skip = true; break; }
        if (p !== el && p !== document.body && (st.overflowY === "auto" || st.overflowY === "scroll") && p.scrollHeight > p.clientHeight + 1) { skip = true; break; }
      }
      // 名前は、入力で変わる値より、決まった名前（aria-label・placeholder）を先にする
      if (!skip && !below) shown++;
      if (!skip && below) out.push(((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || (el as HTMLInputElement).value || el.tagName.toLowerCase()).trim().slice(0, 20));
    }
    // 結果が出たあとは、押す所が1つでも最初の画面に見えていればよい（ほかはスクロールして見る形でよい。12/8 に運営者が決めた）
    return result && shown > 0 ? [] : out;
  }, { sel: CONTROLS, result });
}

// 振るテストの仕掛け: 枠の仕組みが window.labMotion を置くと、許可を「許可された」と答えて頼まれたかを覚えるものに替わる
// 置かれる前は、本番と同じく何もない（ツールの見え方を変えない）
const MOTION_SPY = `<script>(function(){var v;Object.defineProperty(window,"labMotion",{configurable:true,get:function(){return v},set:function(o){v=o&&{request:function(){window.__labMotionAsked=true;return Promise.resolve("granted")}}}})})()</script>`;

// 開き直して、ツールが動きのセンサーを頼むまで進め（押せるボタンのうち、センサー・振る・傾けるなどの名前のものを先に、なければ並び順に押す。8回まで）、振る動きを流す
// 枠に入れないので、動きのセンサーの許可は「許可された」として答え、頼まれたかを覚える
// 最後まで頼まれなければ、確かめない（undefined）
async function motionCheck(ctx: BrowserContext, html: string, opts: { data?: unknown[]; fonts?: boolean; images?: ToolImages }): Promise<ToolTest["motion"]> {
  const page = await ctx.newPage();
  try {
    // ツールより前に仕掛けを入れ、枠の仕組みが window.labMotion を置いた時点で、頼まれたかを覚えるものに替える
    // （読み込みのあとで替えると、読み込み中に頼むツールや、labMotion を変数に取っておくツールを見逃す。PR #125 の ai-review の指摘）
    await page.setContent(wrapToolHtml(MOTION_SPY + html, { data: opts.data, fonts: opts.fonts, images: opts.images, libs: await libsForHtml(html) }), { waitUntil: "load", timeout: 10_000 });
    await page.waitForTimeout(500);
    const asked = () => page.evaluate("!!window.__labMotionAsked") as Promise<boolean>;
    // 押したものは、そのときの画面の中身と組で覚える。画面の中身が変わったら、同じ名前のボタン（「次へ」など）もまた押せる（PR #125 の ai-review の指摘）
    // 画面の中身からは数字を除く（時計・カウントダウン・スコアが動くたびに「変わった」とみなして、同じボタンを押し続けないように）
    const pressed = new Set<string>();
    for (let step = 0; step < 8 && !(await asked()); step++) {
      const state = ((await page.evaluate("document.body.innerText")) as string).replace(/[0-9０-９]/g, "");
      const buttons = page.locator(PRESSABLE);
      const names = await buttons.evaluateAll((els) => els.map((el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        // 押せるか: 画面の中にあり、真ん中を押したときに、ほかのもの（重なった別の画面など）に隠れていない
        const hit = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight ? document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, innerHeight - 1)) : null;
        const visible = !!hit && (hit === el || el.contains(hit)) && st.visibility !== "hidden" && Number(st.opacity) > 0.1;
        return visible ? ((el as HTMLElement).innerText || el.getAttribute("aria-label") || (el as HTMLInputElement).value || "").trim() : null;
      }));
      // 名前と並びの番号で見分ける（同じ画面に同じ名前のボタンが並び、1つ目で画面が変わらなくても、2つ目を押す。PR #125 の ai-review の指摘）
      const key = (n: string, i: number) => `${n}#${i}\u0000${state}`;
      const order = names.map((n, i) => ({ n, i })).filter((x): x is { n: string; i: number } => x.n !== null && !pressed.has(key(x.n, x.i)));
      const pick = order.find((x) => /センサー|振|ふる|ゆら|傾|かたむ|shake|motion|sensor/i.test(x.n)) ?? order[0];
      if (!pick) break;
      pressed.add(key(pick.n, pick.i));
      await buttons.nth(pick.i).click({ timeout: 1000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    if (!(await asked())) return undefined;
    return await shakeCheck(page, ctx);
  } finally {
    await page.close();
  }
}

// 振る動きを流して、画面がどれだけ変わるかを見る
// 静かに持った動きを1秒流したときの変化（雪が降るなど、ひとりでに動く分）と、振る動きを1秒流したときの変化を比べる
async function shakeCheck(page: Page, ctx: BrowserContext): Promise<NonNullable<ToolTest["motion"]>> {
  const stream = (shake: boolean) => page.evaluate(async (shake) => {
    for (let i = 0; i < 60; i++) {
      const t = i / 60, a = shake ? 15 * Math.sin(2 * Math.PI * 4 * t) : 0;
      dispatchEvent(new CustomEvent("labmotion", { detail: { x: 0.1 + a, y: -9.6 + a * 0.4, z: 1.5 } }));
      await new Promise((r) => setTimeout(r, 16));
    }
  }, shake);
  await stream(false); // 重力をならす分
  const s0 = await page.screenshot({ scale: "css" });
  await stream(false);
  const s1 = await page.screenshot({ scale: "css" });
  await stream(true);
  const s2 = await page.screenshot({ scale: "css" });
  const idle = await diffRatio(ctx, s0, s1);
  const shake = await diffRatio(ctx, s1, s2);
  // 振ったときに、画面の1%以上が変わり、かつ待ったときの1.5倍以上変わること（#72 の直す前の版は、傾きで景色が少しずれるだけで 0.5% ほどだった）
  return { idle, shake, ok: shake >= Math.max(0.01, idle * 1.5) };
}

// 2枚の画面の画像で、はっきり色が変わった点の割合（0〜1）。画像の読み込みはブラウザに任せる
async function diffRatio(ctx: BrowserContext, a: Buffer, b: Buffer): Promise<number> {
  const p = await ctx.newPage();
  try {
    return await p.evaluate(async ([a, b]) => {
      const [ia, ib] = await Promise.all([a, b].map((src) => new Promise<HTMLImageElement>((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ng; i.src = src; })));
      const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
      const [da, db] = [ia, ib].map((img) => { const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d")!; x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h).data; });
      let changed = 0, n = 0;
      for (let i = 0; i < da.length; i += 8) {
        n++;
        if (Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2])) > 32) changed++;
      }
      return n ? changed / n : 0;
    }, [`data:image/png;base64,${a.toString("base64")}`, `data:image/png;base64,${b.toString("base64")}`]);
  } finally {
    await p.close();
  }
}

// WebGL を使えない端末・ブラウザのつもりにする仕掛け（ツールより前に置く）: canvas に WebGL を頼むと、使えない端末と同じく null が返る
// three の WebGLRenderer は、このとき例外（Error creating WebGL context）を投げる。本番の #102 で来た人の画面に出たものと同じ
const NO_WEBGL = `<script>(function(){var g=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(t){if(/^(?:webgl2?|experimental-webgl)$/i.test(String(t)))return null;return g.apply(this,arguments)}})()</script>`;

// WebGL を使えないつもりで開き直し、見えているボタンなどを並び順に押していく（8回まで）。止まらずに、遊べないことを伝えられるかを見る
// three は、描けないときに console.error も出すので、コンソールの文は数えない（備えて try で囲んだツールでも出るため）。止まったエラーだけを数える
export async function noWebglCheck(ctx: BrowserContext, html: string, opts: { data?: unknown[]; fonts?: boolean; images?: ToolImages }): Promise<NonNullable<ToolTest["noWebgl"]>> {
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`エラー: ${e.message}`));
  try {
    await page.setContent(wrapToolHtml(NO_WEBGL + html, { data: opts.data, fonts: opts.fonts, images: opts.images, libs: await libsForHtml(html) }), { waitUntil: "load", timeout: 10_000 });
    await page.waitForTimeout(500);
    // 押すたびに一覧を取り直し、いま見えていて、まだ押していないものの先頭を押す（押すとボタンが入れ替わるツールで、次のボタンを飛ばさないように。
    // 隠れたボタンは数えない（隠れたメニューのボタンが先に並んでいても、そのあとの「はじめる」まで届くように）。PR #511 の ai-review の指摘）
    // 押したものには印を付けて覚える
    for (let step = 0; step < 8; step++) {
      const i = await page.evaluate(`Array.prototype.findIndex.call(document.querySelectorAll(${JSON.stringify(PRESSABLE)}), function (el) { return !el.hasAttribute("data-lab-pressed") && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"; })`) as number;
      if (i < 0) break;
      const t = page.locator(PRESSABLE).nth(i);
      await t.evaluate((el) => el.setAttribute("data-lab-pressed", ""));
      await t.click({ timeout: 1000 }).catch(() => {});
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(300);
  } catch (e) {
    errors.push(`テストの途中で失敗: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
  } finally {
    await page.close().catch(() => {});
  }
  const uniq = [...new Set(errors)].slice(0, 3).map((e) => e.slice(0, 300));
  return { errors: uniq, ok: uniq.length === 0 };
}

// ツールのコードが使っている、遊ぶためのキー（矢印・スペース・文字のキー）。Enter・Escape だけのもの（ボタンの代わり・閉じる）は数えない。多くても6つ
export function toolKeys(html: string): string[] {
  if (!/keydown/.test(html)) return [];
  const out: string[] = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].filter((k) => new RegExp(`\\b${k}\\b`).test(html));
  if (/["'`]Space(?:bar)?["'`]|\.key\s*===?\s*(["'`]) \1/.test(html)) out.push("Space");
  out.push(...[...html.matchAll(/["'`](Key[A-Z])["'`]/g)].map((m) => m[1]));
  return [...new Set(out)].slice(0, 6);
}

// キーのテストの仕掛け（ツールより前に置く）: 届いたキーと、ツールが受け取ったか（preventDefault を呼んだか）を覚える
// 画面全体（window・document・body）でキーを受け取るツールかも覚える。決まったボタンや一覧を選んでいる間だけ効くキーは、押しても効かないのがふつうなので、確かめない
// 枠の仕組みが付ける受け取り口（passive。触ったことを知らせるだけ）は数えない（toolHtml.ts の BRIDGE）
const KEY_SPY = `<script>(function(){var A=EventTarget.prototype.addEventListener,K=window.__labKeys={global:false,got:{}};EventTarget.prototype.addEventListener=function(t,f,o){var x=this===undefined||this===null?window:this;if(t==="keydown"&&!(o&&o.passive)&&(x===window||x===document||x===document.body||x===document.documentElement))K.global=true;return A.apply(x,arguments)};A.call(window,"keydown",function(e){var g=K.got[e.code]=K.got[e.code]||{n:0,p:0};g.n++;setTimeout(function(){if(e.defaultPrevented)g.p++},0)},true)})()</script>`;
const KEYS_JS = `({ global: !!(window.__labKeys.global || window.onkeydown || document.onkeydown || document.body.onkeydown), got: window.__labKeys.got })`;

// ページに埋め込んだ形（PC の大きさ。上下に長いページの途中に枠を置く）で開き、枠を押してからキーを押す
// まだ受け取らなければ（始める前の画面など）、押せるボタンを並び順に押しながら、8回までくり返す
// キーを画面全体で受け取るツールでなければ、確かめない（undefined）
async function keysCheck(browser: Browser, html: string, opts: { data?: unknown[]; fonts?: boolean; images?: ToolImages }): Promise<ToolTest["keys"]> {
  const keys = toolKeys(html);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await ctx.newPage();
    // ツールの頼みごと（AI・共有の保存など）には、すぐ「使えない」と答える（待たせてテストを止めないため。playVideo.ts と同じ）
    await page.setContent(`<!doctype html><body style="margin:0"><div style="height:1000px"></div><iframe id="f" sandbox="allow-scripts allow-downloads" style="display:block;width:100%;height:700px;border:0"></iframe><div style="height:2000px"></div><script>
addEventListener("message",function(e){var f=document.getElementById("f");if(e.source!==f.contentWindow||!e.data)return;if(e.data.__lab==="ready-ask"){f.contentWindow.postMessage({__lab:"ping"},"*");return}if(e.ports[0]){e.ports[0].postMessage({ok:false,reason:"unavailable"});e.ports[0].close()}});
</script>`);
    const el = page.locator("#f");
    const doc = wrapToolHtml(KEY_SPY + html, { data: opts.data, fonts: opts.fonts, images: opts.images, fill: true, libs: await libsForHtml(html) });
    await el.evaluate((f, d) => { (f as HTMLIFrameElement).srcdoc = d; }, doc);
    const frame = await (await el.elementHandle())!.contentFrame();
    if (!frame) return undefined;
    for (let i = 0; i < 50 && !(await frame.evaluate("document.readyState === 'complete' && !!window.__labKeys").catch(() => false)); i++) await page.waitForTimeout(100);
    await page.waitForTimeout(500);
    const state = async () => await frame.evaluate(KEYS_JS) as { global: boolean; got: Record<string, { n: number; p: number }> };
    if (!(await state()).global) return undefined;
    const scrolled = new Set<string>();
    const result = async () => {
      const got = (await state()).got;
      const reached = keys.some((k) => (got[k]?.n ?? 0) > 0);
      const handled = keys.some((k) => (got[k]?.p ?? 0) > 0);
      return { keys, reached, handled, scrolled: [...scrolled], ok: reached && handled && scrolled.size === 0 };
    };
    const press = async () => {
      for (const k of keys) {
        await page.evaluate("scrollTo(0, 950)");
        await page.waitForTimeout(50);
        const y0 = await page.evaluate("scrollY") as number;
        await page.keyboard.press(k, { delay: 80 });
        await page.waitForTimeout(150);
        if (Math.abs((await page.evaluate("scrollY") as number) - y0) > 1) scrolled.add(k);
      }
    };
    // まず、枠の真ん中（遊ぶ場面）を押してから
    await page.evaluate("scrollTo(0, 950)");
    const box = await el.boundingBox();
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(200);
    await press();
    const pressed = new Set<string>();
    for (let step = 0; step < 8 && !(await result()).handled; step++) {
      const buttons = frame.locator(PRESSABLE);
      let hit = false;
      for (let i = 0; i < Math.min(await buttons.count(), 20) && !hit; i++) {
        const b = buttons.nth(i);
        if (!(await b.isVisible().catch(() => false))) continue;
        const name = `${i}\u0000${((await b.innerText().catch(() => "")) || "").trim()}`;
        if (pressed.has(name)) continue;
        pressed.add(name);
        hit = await b.click({ timeout: 1000 }).then(() => true, () => false);
      }
      if (!hit) break;
      await page.waitForTimeout(400);
      await press();
    }
    return await result();
  } finally {
    await ctx.close().catch(() => {});
  }
}

const KEY_LABEL: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Space: "スペース" };
const keyNames = (ks: string[]) => ks.map((k) => KEY_LABEL[k] ?? k.replace(/^Key/, "")).join("・");
// キーのテストで見つかった問題（案件の画面と、AIに直させる指示で同じ文を使う）
export function keyIssues(k: ToolTest["keys"]): string[] {
  if (!k || k.ok) return [];
  return [
    ...(k.scrolled.length ? [`PCでページに埋め込んで開くと、キー（${keyNames(k.scrolled)}）を押したときに外のページが動く`] : []),
    ...(!k.reached ? [`PCで画面を押したあとにキー（${keyNames(k.keys)}）を押しても、ツールに届かない`] : []),
    ...(k.reached && !k.handled ? [`PCで画面を押したあとにキー（${keyNames(k.keys)}）を押しても、ツールが受け取らない`] : []),
  ];
}

// AIに直させるときの指示文
export function testIssues(t: ToolTest): string[] {
  if (t.skipped) return [];
  return [
    ...t.errors.map((e) => `ブラウザで動かしたら出た${e}`),
    ...(t.clicked > 0 && !t.changed ? ["ボタンなどを押しても画面が何も変わらない（結果が表示されない）"] : []),
    ...(t.clicked === 0 ? ["押せるボタンや入力欄が見つからない"] : []),
    ...(t.overflow ? ["スマホ幅（375px）で、横にはみ出している"] : []),
    ...(t.leaked?.length ? [`画面に ${t.leaked.map((x) => `「${x}」`).join("・")} がそのまま出ている（値が入る前や、数にできない入力のときの表示を決める。数は入力を確かめてから計算し、値がないときは「—」などを出す）`] : []),
    ...(t.motion && !t.motion.ok ? [`スマホを振る動き（labmotion）を流しても、画面がほとんど変わらない（振らずに待ったときに変わった画面 ${pct(t.motion.idle)}・振ったとき ${pct(t.motion.shake)}）。振りの強さは、1つ前に届いた値との差で測らず、重力をならした値からのずれで測る`] : []),
    ...keyIssues(t.keys).map((x) => `${x}（キーは window の keydown で受け取り、遊びに使うキーでは必ず event.preventDefault() を呼ぶ。画面を押したあとに、枠からキーの入力先を外さない（blur() を呼ばない・押した知らせを stopImmediatePropagation で止めない））`),
    ...(t.offscreen?.length ? [`高さ${PLAY_MIN_HEIGHT}pxの画面で、押す所（${t.offscreen.map((x) => `「${x}」`).join("・")}）が画面の下に出ていて、スクロールしないと押せない。遊びの場面は画面いっぱいのまま、ボタンを場面の上に重ねるなどして、遊ぶのに要るものを1画面に入れる`] : []),
    ...(t.fps?.error !== undefined ? [`3D の描く速さを測れなかった（${t.fps.error}）。操作の途中で、ページを移る・読み込み直すことをしない`] : []),
    ...(t.fps && t.fps.value !== null && t.fps.value < TOOL_MIN_FPS ? [`3D の描画が重く、GPU のないテストのブラウザで1秒に${t.fps.value}コマしか描けない（${TOOL_MIN_FPS}コマ未満）。宣伝の動画も同じブラウザで撮るので、カクカクになる。見せたい物と遊びは残したまま、物の数・影（shadowMap）・粒（Points）の数・細かい形（球などの分割数）を減らし、setPixelRatio は Math.min(devicePixelRatio, 2) までにして軽くする`] : []),
    ...(t.noWebgl && !t.noWebgl.ok ? [`WebGL を使えない端末・ブラウザ（古いスマホ・アプリの中のブラウザなど）で開くと、止まって遊べない（${t.noWebgl.errors.join(" / ")}）。new THREE.WebGLRenderer は try で囲み（WebGL を自分で使うなら getContext の答えが null かを確かめ）、失敗したら「この端末・ブラウザでは3Dの画面を表示できません」と画面に出す。そのときは3Dを使うボタンを隠すか、押しても描こうとしないようにして、どのボタンを押しても止まらないようにする`] : []),
    ...(t.clicked > 0 && t.used === false ? ["操作しても「使った」と数えられない（画面全体のクリック・入力の知らせを止めない（stopPropagation などを window や document に付けない）。押す所は button 要素にする）"] : []),
  ];
}

// 何も押す前の1画面を撮れなかったときの、記録に残す一文（撮れたとき・テストを飛ばしたときは null）
export function firstShotNote(t: ToolTest): string | null {
  return t.firstShotError ? `何も押す前の1画面を撮れませんでした（一覧のカードとシェア画像はイラストのままになります）: ${t.firstShotError}` : null;
}

const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;

export function screenshotPath(file: string): string | null {
  if (!/^[a-z0-9_-]+\.(png|jpg)$/i.test(file)) return null;
  const p = path.join(dataDir("screenshots"), file);
  return fs.existsSync(p) ? p : null;
}
