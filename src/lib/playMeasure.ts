import type { Browser, Frame, Page } from "playwright-core";
import { db } from "./db";
import { launch } from "./freePage";
import { find, htmlHash, parsePlayScript, type PlayStep } from "./playVideo";
import { seededRandomScript } from "./steppedRecord";
import { wrapToolHtml } from "../../lp-site/src/lp/toolHtml";
import type { ToolFiles, ToolImages } from "../../lp-site/src/lp/content";
import { libsForHtml } from "../../lp-site/src/lp/toolLibs";

// 遊びの物差し（12/26 に運営者と決めた。docs/design-play-measure.md）
// できたツールを本物の Chromium で何回も遊ばせ、遊びの型ごとに「その型の楽しさ」が成り立っているかを数で見る（AI は呼ばない）
// - ツールは結果が出たら labScore(数, { fail, item, rare }) を呼ぶ（toolHtml.ts）。測る用の台本 lab-measure に、型と、いくつかの遊び方（runs）を書く
// - 型: skill（腕を競う）/ luck（運試し）/ chill（まったり・集める）/ guess（診断・当てる）。mix に混ざっている型を書く（混ざっている型の項目は記録だけ）
// - 段1: 測って画面に出し、×があれば見た目の直しと一緒にルーティンに1回だけ返す。公開は止めない

export type MeasureKind = "skill" | "luck" | "chill" | "guess";
export const MEASURE_KINDS: MeasureKind[] = ["skill", "luck", "chill", "guess"];
export const MEASURE_KIND_LABEL: Record<MeasureKind, string> = { skill: "腕を競う", luck: "運試し", chill: "まったり・集める", guess: "診断・当てる" };
export type MeasureRun = { name: string; steps: PlayStep[] };
// again: 結果のあと、同じ画面のまま、次の回を遊んで結果が出るまでの手順（「もう一回」を押す → 遊ぶ。腕を競う型は、続けて遊ばせて回ごとに変わるものがあるかを見る）
export type MeasureScript = { kind: MeasureKind; mix: MeasureKind[]; runs: MeasureRun[]; again?: PlayStep[] };
export const MEASURE_RUNS_MAX = 8;
// 同じ遊び方を、乱数の種だけ変えて足す回（腕・診断: 運で変わらないか / 運試し・まったり: ちゃんと変わるか）と、1つの版で遊ばせる回の上限
const EXTRA_SEEDS: Record<MeasureKind, number[]> = { skill: [2], luck: [2, 3, 4, 5, 6], chill: [2, 3], guess: [2] };
export const MEASURE_PLAYS_MAX = 12;
// 型ごとの遊び方の上限（乱数を変える回を先に取っておく。運試しは7つまで。PR #552 の ai-review の指摘）
export const runsMax = (k: MeasureKind) => Math.min(MEASURE_RUNS_MAX, MEASURE_PLAYS_MAX - EXTRA_SEEDS[k].length);
export const MEASURE_STEPS_MAX = 60;
export const MEASURE_SECONDS_MAX = 60;
// 型ごとに要る遊び方の数（腕と診断は、操作を変えた回で結果が分かれるかを見るので3つ。運試し・まったりは、乱数を変えて見るので1つでよい）
const RUNS_MIN: Record<MeasureKind, number> = { skill: 3, luck: 1, chill: 1, guess: 3 };
// 最後の操作のあと、結果を待つ長さ（ゲームの中の時間）
export const RESULT_WAIT_MS = 15_000;
// 押す・入れる所が押せるようになるまで待つ長さ（ゲームの時間。提案箱 #325）
const ACT_WAIT_MS = 3000;
// 合否の線
export const WAIT_OK_MS = 5_000;
export const LUCK_WAIT_MAX_MS = 6_000;
export const LUCK_WAIT_MIN_MS = 500;
export const SAME_TOLERANCE = 0.01;
export const SKILL_DISTINCT = 3;
// くり返しの変化（12/26 に運営者が決めた。#117 は、毎回同じ手順・同じ見た目の繰り返しで単調だった）: 腕を競う型を、同じ画面のまま続けて何回遊ばせるか
// 変わったかは、その回の条件（labScore の round）だけで見る（画面の比べ方は、回と関係なく動く演出や、1回目だけの画面を取り違えるため。PR #556 の ai-review の指摘）
export const REPEAT_ROUNDS = 3;
// その回の条件（round）の長さの上限（ツールの枠と測る側のページで切る長さ）
export const ROUND_MAX = 60;
const RESPOND_DIFF = 0.004;
// 実時間の上限（ツールが止めた時計を待ち続けるなどで返らないときも、公開前の流れを止めない。PR #552 の ai-review の指摘）
export const RUN_REAL_MS = 90_000;
export const MEASURE_REAL_MS = 10 * 60_000;
// 1回を始めるのに要る最低の実時間（残りがこれより短ければ、その回は遊ばせない）
export const RUN_MIN_MS = 5_000;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isKind = (v: unknown): v is MeasureKind => typeof v === "string" && (MEASURE_KINDS as string[]).includes(v);

// 測る用の台本を読む。形が違えば理由（文）を返す（ツールの取り込みで、そのまま作る側に返す）
export function parseMeasureScript(v: unknown): MeasureScript | string {
  if (!isObj(v)) return "lab-measure は JSON のオブジェクトで書いてください";
  if (!isKind(v.kind)) return `lab-measure の kind は ${MEASURE_KINDS.join("・")} のどれかにしてください`;
  const mix = Array.isArray(v.mix) ? [...new Set(v.mix.filter(isKind))].filter((k) => k !== v.kind) : [];
  if (!Array.isArray(v.runs)) return "lab-measure の runs に、遊び方を配列で書いてください";
  const runs: MeasureRun[] = [];
  for (const [i, r] of v.runs.slice(0, runsMax(v.kind)).entries()) {
    if (!isObj(r) || !Array.isArray(r.steps)) return `lab-measure の runs[${i}] に steps を書いてください`;
    // 動画の台本と同じ手順の書き方（click・fill・wait・drag）で読む。長さの上限だけ広げる
    const parsed = parsePlayScript({ hook: "m", caption: "m", steps: r.steps }, { steps: MEASURE_STEPS_MAX, seconds: MEASURE_SECONDS_MAX });
    if (!parsed) return `lab-measure の runs[${i}] の手順が読めません（click か drag を1つは入れる）`;
    runs.push({ name: typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 30) : `遊び方${i + 1}`, steps: parsed.steps });
  }
  let again: PlayStep[] | undefined;
  if (v.again !== undefined) {
    const parsed = Array.isArray(v.again) ? parsePlayScript({ hook: "m", caption: "m", steps: v.again }, { steps: MEASURE_STEPS_MAX, seconds: MEASURE_SECONDS_MAX }) : null;
    if (!parsed) return "lab-measure の again（結果のあと、次の回を遊んで結果が出るまでの手順）が読めません（click か drag を1つは入れる）";
    again = parsed.steps;
  }
  if (runs.length < RUNS_MIN[v.kind]) return `lab-measure の runs は、${MEASURE_KIND_LABEL[v.kind]}（${v.kind}）なら${RUNS_MIN[v.kind]}つ以上書いてください（結果が分かれるような、違う遊び方）`;
  return again ? { kind: v.kind, mix, runs, again } : { kind: v.kind, mix, runs };
}

// ツールのコードごとに持つ（動画の台本と同じ）
export function saveMeasureScript(projectId: number, html: string, s: MeasureScript | null): () => void {
  const hash = htmlHash(html);
  const before = db().prepare("SELECT script, at FROM measure_scripts WHERE project_id = ? AND html_hash = ?").get(projectId, hash) as { script: string; at: string } | undefined;
  if (s) db().prepare("INSERT INTO measure_scripts (project_id, html_hash, script) VALUES (?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET script = excluded.script, at = datetime('now')").run(projectId, hash, JSON.stringify(s));
  else db().prepare("DELETE FROM measure_scripts WHERE project_id = ? AND html_hash = ?").run(projectId, hash);
  return () => {
    if (before) db().prepare("INSERT INTO measure_scripts (project_id, html_hash, script, at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET script = excluded.script, at = excluded.at").run(projectId, hash, before.script, before.at);
    else db().prepare("DELETE FROM measure_scripts WHERE project_id = ? AND html_hash = ?").run(projectId, hash);
  };
}
export function measureScriptOf(projectId: number, html: string): MeasureScript | null {
  const row = db().prepare("SELECT script FROM measure_scripts WHERE project_id = ? AND html_hash = ?").get(projectId, htmlHash(html)) as { script: string } | undefined;
  if (!row) return null;
  const s = parseMeasureScript(JSON.parse(row.script));
  return typeof s === "string" ? null : s;
}

// ---- 1回遊ばせる ----

// 遊ばせている間に通してよい通信: 登録した素材の URL そのもの（GET）と、Google Fonts の読み取り（GET）
export function measureAllowed(url: string, method: string, assetUrls: Set<string>): boolean {
  if (method !== "GET") return false;
  if (assetUrls.has(url)) return true;
  try {
    const x = new URL(url);
    return (x.origin === "https://fonts.googleapis.com" && x.pathname.startsWith("/css")) || x.origin === "https://fonts.gstatic.com";
  } catch {
    return false;
  }
}

export type Score = { v: number | null; fail: boolean; item?: string; rare?: number; better?: "low"; round?: string; at: number };
// rounds: 続けて遊ばせた回（くり返しの変化を見る回だけ）。各回の結果
export type Rounds = { results: (Score | null)[] };
// repeat: 続けて遊ぶ回として遊ばせた（遊ばせ方の印。途中で止まって rounds がなくても、ほかの項目には混ぜない。PR #556 の ai-review の指摘）
export type RunResult = { index: number; run: string; seed: number; scores: Score[]; result: Score | null; waitMs: number | null; responds: number[]; shared: boolean; rounds?: Rounds; repeat?: boolean; error?: string; skipped?: boolean };
export type ToolEnv = { data?: unknown[]; fonts?: boolean; images?: ToolImages; files?: ToolFiles };

const HOST = `<!doctype html><meta charset="utf-8"><style>*{margin:0}html,body{width:375px;height:812px;overflow:hidden}iframe{width:375px;height:812px;border:0}</style><iframe id="f" sandbox="allow-scripts allow-downloads"></iframe><script>
window.__m=[];addEventListener("message",function(e){var f=document.getElementById("f");if(!f||e.source!==f.contentWindow||!e.data)return;var d=e.data;
if(d.__lab==="ready-ask"){f.contentWindow.postMessage({__lab:"ping"},"*");return}
if(d.__lab==="score"||d.__lab==="share-text"){if(window.__m.length>=200)return;var n=function(x){return typeof x==="number"&&isFinite(x)?x:null},t=function(x,m){return typeof x==="string"?x.slice(0,m):undefined};window.__m.push({k:d.__lab,d:{v:n(d.v),fail:d.fail===true,item:t(d.item,40),rare:n(d.rare),better:d.better==="low"?"low":undefined,round:t(d.round,${ROUND_MAX}),text:t(d.text,200)},at:Date.now()});if(window.__labRec)try{window.__labRec(window.__m[window.__m.length-1])}catch(x){}return}
if((d.__lab==="ai-ask"||d.__lab==="shared"||d.__lab==="api")&&e.ports[0]){e.ports[0].postMessage({ok:false,reason:"unavailable"});e.ports[0].close()}});
</script>`;

export async function playOnce(html: string, env: ToolEnv, steps: PlayStep[], seed: number, o: { index: number; name: string; watchResponse?: boolean; realMs?: number; kind?: MeasureKind; launch?: typeof launch; rounds?: { again: PlayStep[]; n: number } }): Promise<RunResult> {
  const out: RunResult = { index: o.index, run: o.name, seed, scores: [], result: null, waitMs: null, responds: [], shared: false, ...(o.rounds ? { repeat: true } : {}) };
  // 実時間の期限は、ブラウザを開く前から閉じるまでにかける。期限を過ぎたら、ブラウザの後始末は待たずに返す（公開前の流れを止めない。PR #552 の ai-review の指摘）
  const ms = o.realMs ?? RUN_REAL_MS;
  let browser: Browser | null = null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = Date.now();
  const late = new Promise<RunResult>((ok) => { timer = setTimeout(() => { timedOut = true; if (browser) void browser.close().catch(() => undefined); ok({ ...out, error: `時間内に終わらなかった（実時間${Math.round(ms / 1000)}秒）` }); }, ms); });
  const work = (async (): Promise<RunResult> => {
    const b = await (o.launch ?? launch)();
    if (typeof b === "string") return { ...out, error: b, skipped: true };
    browser = b;
    if (timedOut) { void b.close().catch(() => undefined); return out; }
    return playIn(b, html, env, steps, seed, o, out, () => timedOut);
  })();
  let res: RunResult;
  try {
    res = await Promise.race([work, late]);
  } catch (e) {
    clearTimeout(timer);
    if (browser) void (browser as Browser).close().catch(() => undefined);
    throw e;
  }
  clearTimeout(timer);
  const b = browser as Browser | null;
  if (!b) return res;
  if (timedOut) { void b.close().catch(() => undefined); return res; }
  // ふだんは、同じ期限の中でブラウザを閉じ終えるまで待つ（次の回と重ならないように）。閉じ終える前に期限を過ぎたら、待たずに「時間内に終わらなかった」として返す（PR #552 の ai-review の指摘）
  // 閉じ終えた・閉じるのに失敗した・期限を過ぎたを分け、終わりを見張るタイマーは決まったら解除する（PR #554 の ai-review の「あとで直す」）
  const left = ms - (Date.now() - start);
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const closed: "ok" | "fail" | "late" = left > 0
    ? await Promise.race([b.close().then(() => "ok" as const, () => "fail" as const), new Promise<"late">((ok) => { closeTimer = setTimeout(() => ok("late"), left); })])
    : "late";
  clearTimeout(closeTimer);
  // 集めた数は残し、結果にはしない（PR #554 の ai-review の指摘）
  if (closed === "late") { void b.close().catch(() => undefined); return { ...res, result: null, waitMs: null, shared: false, error: `時間内に終わらなかった（実時間${Math.round(ms / 1000)}秒。ブラウザを閉じ終えなかった）` }; }
  // 閉じるのに失敗した回は、待たずにもう一度閉じる（次の回と重ならないように。PR #557 の ai-review の指摘）
  // 今の起動（launch）では、ブラウザの子のプロセスを直接止める手立てがないので、閉じ直すところまで
  if (closed === "fail") {
    void b.close().catch(() => undefined);
    return { ...res, result: null, waitMs: null, shared: false, error: "ブラウザを閉じられなかった（閉じたことを確かめられないので、結果にしない）" };
  }
  return res;
}

async function playIn(browser: Browser, html: string, env: ToolEnv, steps: PlayStep[], seed: number, o: { watchResponse?: boolean; kind?: MeasureKind; rounds?: { again: PlayStep[]; n: number } }, out: RunResult, timedOut: () => boolean): Promise<RunResult> {
  let page: Page | null = null;
  let lastInput = 0;
  // 最後の操作の前に受け取っていた記録の数（同じ時刻に届いた前の操作の数を、結果にしない。PR #552 の ai-review の指摘）
  let lastPos = 0;
  try {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 1, locale: "ja-JP", hasTouch: true });
    // 外への通信は止める。通すのは、登録した素材の URL そのものと、文字の形の読み込み（Google Fonts）の読み取り（GET）だけ。転送（リダイレクト）は通さない
    // WebSocket も止める（公開サイトの枠の決まりと同じく、ツールは外とつながない。PR #552 の ai-review の指摘）
    const assetUrls = new Set([...Object.values(env.images ?? {}), ...Object.values(env.files ?? {})]);
    await ctx.route("**/*", async (route) => {
      const req = route.request();
      const u = req.url();
      if (u.startsWith("data:") || u.startsWith("blob:") || u.startsWith("about:")) return route.continue();
      if (!measureAllowed(u, req.method(), assetUrls)) return route.abort();
      const res = await route.fetch({ maxRedirects: 0 }).catch(() => null);
      if (!res || (res.status() >= 300 && res.status() < 400)) return route.abort();
      return route.fulfill({ response: res });
    });
    await ctx.routeWebSocket(/.*/, (ws) => ws.close());
    // WebRTC は、上の通信の止め方では捕まえられないので、測る間は枠の中から消す（PR #552 の ai-review の指摘）
    await ctx.addInitScript(() => {
      for (const k of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"]) {
        try { Object.defineProperty(window, k, { value: undefined, configurable: false, writable: false }); } catch { /* 消せなければそのまま */ }
      }
    });
    page = await ctx.newPage();
    const pg = page;
    // 受け取った数は、そのつど Node 側にも控える（操作の途中で1回の期限が来ても、それまでの数を残す。測る側のページからの呼び出しだけを受ける。PR #554 の ai-review の「あとで直す」）
    await pg.exposeBinding("__labRec", (src, x: unknown) => {
      if (src.frame !== pg.mainFrame() || out.scores.length >= 200) return;
      const m = x as { k?: string; d?: Record<string, unknown>; at?: number } | null;
      if (m?.k === "score" && m.d && typeof m.at === "number") out.scores.push(scoreOf(m.d, m.at));
    });
    // 時計は止めて、こちらで進める（端末の速さに左右されない・同じ操作なら同じ時間）
    const t0 = Date.parse(`${new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10)}T12:00:00+09:00`);
    await pg.clock.install({ time: t0 });
    await pg.clock.pauseAt(t0 + 1000);
    await pg.setContent(HOST);
    const doc = wrapToolHtml(seededRandomScript(seed) + html, { ...env, libs: await libsForHtml(html) });
    await pg.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, doc);
    await pg.waitForTimeout(300);
    const frame = pg.frames().find((f) => f.parentFrame());
    if (!frame) return { ...out, error: "ツールの枠を開けませんでした" };
    await frame.waitForLoadState("load").catch(() => undefined);
    const tick = (ms: number) => pg.clock.runFor(ms);
    const shot = () => pg.locator("#f").screenshot({ type: "png" });
    // 画面の応えを見るときは、遊び始める前の待ち（900ms）の間に3枚撮り、操作しなくても変わる所（自動で動く所）を控える。
    // 操作の前後の変化から、その所を除いて数える（ゲームの時計を、比べるためだけに進めない。PR #552・#554 の ai-review の指摘）
    const autoShots: Buffer[] = [];
    if (o.watchResponse) {
      await tick(400);
      autoShots.push(await shot());
      for (let k = 0; k < 2; k++) { await tick(250); autoShots.push(await shot()); }
    } else await tick(900);
    let inputStart = 0;
    const now = () => pg.evaluate(() => Date.now());
    const mark = async () => { lastPos = await pg.evaluate(() => (window as unknown as { __m: unknown[] }).__m.length); return now(); };
    // 押す・入れる: 押せるようになるまで（結果のあと少しして出る「もう1本」など）、ゲームの時計を進めながら待つ。
    // 時計を止めたまま実時間で待つと、ツールの setTimeout が進まず、押せる前に失敗としていた（提案箱 #325。#126 の第2版）
    const act = async (el: NonNullable<Awaited<ReturnType<typeof find>>>, s: PlayStep, beforeInput?: () => Promise<unknown>) => {
      // 入れる欄は、見えていて書き込めるかで見る（fill には試すだけの形がなく、試しに入れると入力の出来事が起きるため）
      // 1回の確かめは実時間100msまで（欄がいったん消えると、isEditable は出てくるまで待ち続け、作り直すゲームのタイマーが進まない。PR #612 の ai-review の指摘）
      const ready = s.do === "fill"
        ? () => el.isEditable({ timeout: 100 }).then((ok) => ok && el.isVisible(), () => false)
        : () => el.click({ trial: true, timeout: 100 }).then(() => true, () => false);
      for (let waited = 0; waited < ACT_WAIT_MS && !(await ready()); waited += 100) await tick(100);
      await beforeInput?.();
      // 期限まで押せなかったときは、今までと同じく、押せなかった理由（Playwright の言葉）で止まる
      if (s.do === "fill") await el.fill(s.value ?? "", { timeout: 2000 });
      else await el.click({ timeout: 2000 });
    };
    // 1つの手順を遊ぶ。track: 結果を待つ操作として記録する（もう一回始める手順は記録しない）。対象が見つからなければ理由を返す
    const doStep = async (s: PlayStep, track: boolean): Promise<string | null> => {
      if (s.do === "wait") { await tick(s.ms ?? 800); return null; }
      const el = await find(frame, s, 1500, tick);
      if (!el) return `「${s.target}」が見つかりませんでした`;
      // 画面の応えを見るときは、操作する所を先に画面に入れてから撮る（スクロールだけの変化を応えに数えない。PR #552 の ai-review の指摘）
      let before: Buffer | null = null;
      if (track && o.watchResponse) {
        await el.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => undefined);
        // 押す・入れるときは、押せるようになるのを待ったあとに撮る（待つ間に出たボタンなどを応えに数えない）
        if (s.do === "drag") before = await shot();
      }
      if (!track) {
        if (s.do === "fill" || s.do === "click") await act(el, s);
        else await drag(pg, frame, el, s, tick);
      }
      // 待ち時間の起点は、操作を入れた時刻（画面の変化を見るための待ちは含めない。PR #552 の ai-review の指摘）
      else if (s.do === "fill" || s.do === "click") await act(el, s, async () => { if (o.watchResponse) before = await shot(); lastInput = inputStart = await mark(); });
      else {
        // ドラッグは、押してから離すまでを1つの操作として扱う（なぞっている途中で決まった結果も、結果にする。PR #552 の ai-review の指摘）
        lastPos = await pg.evaluate(() => (window as unknown as { __m: unknown[] }).__m.length);
        inputStart = await now();
        lastInput = await drag(pg, frame, el, s, tick);
      }
      await tick(250);
      if (before) out.responds.push(await diffRatio(pg, before, await shot(), autoShots));
      return null;
    };
    // 最後の操作のあと、結果が来るまで（来たあとは少しだけ）時計を進める
    // 診断は、結果の数のあとに結果の一文が届くまで待つ（台本の終わりの wait の長さで合否が変わらないように。PR #552 の ai-review の指摘）
    const waitResult = async () => {
      for (let waited = (await now()) - lastInput; waited < RESULT_WAIT_MS; waited += 100) {
        await tick(100);
        const st = await pg.evaluate((pos) => { const m = (window as unknown as { __m: { k: string }[] }).__m; const i = m.findIndex((x, j) => j >= pos && x.k === "score"); return { score: i >= 0, share: i >= 0 && m.some((x, j) => j > i && x.k === "share-text") }; }, lastPos);
        if (st.score && (o.kind !== "guess" || st.share)) { await tick(300); break; }
      }
    };
    // くり返しの変化を見る回は、1回目を台本の遊び方で、2回目からは again の手順（次の回を遊んで結果が出るまで）で、同じ画面のまま続けて遊ぶ
    // （2回目からも台本を最初から動かすと、1回目にしかない「はじめる」などで止まるため。PR #556 の ai-review の指摘）
    const results: (Score | null)[] = [];
    const roundsOf = (): Rounds | undefined => (o.rounds ? { results } : undefined);
    const n = o.rounds ? o.rounds.n : 1;
    let last: Pick<RunResult, "scores" | "result" | "waitMs" | "shared"> | null = null;
    for (let k = 0; k < n; k++) {
      for (const s of k === 0 ? steps : o.rounds!.again) {
        const err = await doStep(s, true);
        // 台本を最後まで遊べなかった回は、それまでの数を記録に残すが、結果にはしない（PR #552 の ai-review の指摘）
        if (err) return { ...out, ...(await collect(pg, out, lastInput, lastPos)), result: null, waitMs: null, shared: false, rounds: roundsOf(), error: k === 0 ? err : `${k + 1}回目（again の手順）で、${err}` };
      }
      await waitResult();
      last = await collect(pg, out, lastInput, lastPos, inputStart);
      results.push(last.result);
    }
    return { ...out, ...last!, ...(o.rounds ? { rounds: roundsOf() } : {}) };
  } catch (e) {
    if (timedOut()) return { ...out, error: "時間内に終わらなかった" };
    // 操作の途中で止まった回（押せないボタンなど）も、それまでに受け取った数は記録に残す。結果にはしない（PR #552 の ai-review の指摘）
    const part = page ? await collect(page, out, lastInput, lastPos).catch(() => null) : null;
    return { ...out, scores: part?.scores ?? [...out.scores], result: null, waitMs: null, shared: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

// 測る側のページが受け取った1件を、結果の数の形にする
function scoreOf(d: Record<string, unknown>, at: number): Score {
  return {
    v: typeof d.v === "number" ? d.v : null, fail: d.fail === true, at, ...(typeof d.round === "string" && d.round.trim() ? { round: d.round.trim() } : {}),
    ...(typeof d.item === "string" ? { item: d.item } : {}), ...(typeof d.rare === "number" ? { rare: d.rare } : {}), ...(d.better === "low" ? { better: "low" as const } : {}),
  };
}

async function collect(page: Page, out: RunResult, lastInput: number, lastPos = 0, inputStart = lastInput): Promise<Pick<RunResult, "scores" | "result" | "waitMs" | "shared">> {
  const m = await page.evaluate(() => (window as unknown as { __m: { k: string; d: Record<string, unknown>; at: number }[] }).__m).catch(() => null);
  // ページから回収できなかった（ブラウザが落ちた など）ときは、結果にせず、Node 側に控えた数を返す（0件だったときと分ける。PR #557 の ai-review の指摘）
  if (!m) return { scores: [...out.scores], result: null, waitMs: null, shared: out.shared };
  const idx = new Map<Score, number>();
  const scores: Score[] = m.flatMap((x, i) => (x.k === "score" ? [{ x, i }] : [])).map(({ x, i }) => { const sc = scoreOf(x.d, x.at); idx.set(sc, i); return sc; });
  // その回の結果は、最後の操作から RESULT_WAIT_MS 以内に来た最初の数。待ち時間も同じ数から測る（途中経過の数・遅れて来た数を結果にしない。PR #552 の ai-review の指摘）
  const result = scores.find((s) => idx.get(s)! >= lastPos && s.at >= Math.min(inputStart, lastInput) && s.at - lastInput <= RESULT_WAIT_MS) ?? null;
  // 結果の一文は、採用した結果の数より後に届いた、空でない文だけを数える（受け取った順で見る。始めの画面の紹介文・結果の前の案内文は数えない。PR #552 の ai-review の指摘）
  const after = result ? idx.get(result)! : Infinity;
  // 一文も、結果と同じ期限（最後の操作から RESULT_WAIT_MS）の中に届いたものだけ（台本の終わりの wait の長さで合否が変わらないように。PR #552 の ai-review の指摘）
  const shared = !!result && m.some((x, i) => i > after && x.k === "share-text" && x.at - lastInput <= RESULT_WAIT_MS && typeof x.d.text === "string" && x.d.text.trim().length > 0);
  return { scores, result, waitMs: result ? Math.max(0, result.at - lastInput) : null, shared: out.shared || shared };
}

async function drag(page: Page, frame: Frame, el: Awaited<ReturnType<typeof find>>, s: PlayStep, tick: (ms: number) => Promise<void>): Promise<number> {
  void frame;
  await el!.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => undefined);
  const box = await el!.boundingBox();
  if (!box) throw new Error(`「${s.target}」の位置が分かりませんでした`);
  const [fx, fy] = s.from ?? [0.5, 0.5];
  const sx = box.x + box.width * fx, sy = box.y + box.height * fy;
  const ex = Math.min(Math.max(sx + box.width * (s.dx ?? 0), 1), 374), ey = Math.min(Math.max(sy + box.height * (s.dy ?? 0), 1), 811);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  const n = 18;
  for (let k = 1; k <= n; k++) {
    const t = (1 - Math.cos((Math.PI * k) / n)) / 2;
    await page.mouse.move(sx + (ex - sx) * t, sy + (ey - sy) * t);
    await tick(900 / n);
  }
  const at = await page.evaluate(() => Date.now());
  await page.mouse.up();
  return at;
}

// 2枚の画面の、はっきり色が変わった点の割合（0〜1）。auto を渡すと、その画面どうしで変わっていた所（操作しなくても動く所）は数えない
async function diffRatio(page: Page, a: Buffer, b: Buffer, auto: Buffer[] = []): Promise<number> {
  return page.evaluate(async (srcs) => {
    const imgs = await Promise.all(srcs.map((src) => new Promise<HTMLImageElement>((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ng; i.src = src; })));
    const w = Math.min(...imgs.map((i) => i.width)), h = Math.min(...imgs.map((i) => i.height));
    const ds = imgs.map((img) => { const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d")!; x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h).data; });
    const [da, dbb, ...am] = ds;
    // 名前の付いた関数は、ページの中で動かすときに使えないことがある（変換で補助の関数が付く）ので、ここでは書き下す
    let changed = 0, n = 0;
    for (let i = 0; i < da.length; i += 8) {
      n++;
      if (Math.max(Math.abs(da[i] - dbb[i]), Math.abs(da[i + 1] - dbb[i + 1]), Math.abs(da[i + 2] - dbb[i + 2])) <= 32) continue;
      let moving = false;
      for (let k = 1; k < am.length && !moving; k++) moving = Math.max(Math.abs(am[k - 1][i] - am[k][i]), Math.abs(am[k - 1][i + 1] - am[k][i + 1]), Math.abs(am[k - 1][i + 2] - am[k][i + 2])) > 32;
      if (!moving) changed++;
    }
    return n ? changed / n : 0;
  }, [a, b, ...auto].map((x) => `data:image/png;base64,${x.toString("base64")}`)).catch(() => 0);
}

// ---- どう遊ばせるか（型ごと） ----

export type Plan = { run: number; seed: number; watchResponse: boolean; rounds?: number };
export function measurePlan(s: MeasureScript): Plan[] {
  const watch = s.kind === "chill" || s.mix.includes("chill");
  const all: Plan[] = s.runs.slice(0, runsMax(s.kind)).map((_, i) => ({ run: i, seed: 1, watchResponse: watch }));
  // 同じ遊び方を、乱数の種だけ変えて遊ぶ。遊び方の上限で、乱数を変える回はいつも全部入る（PR #552 の ai-review の指摘）
  // まったりは、乱数を変えた回でも画面の応えを見る（PR #552 の ai-review の指摘）
  // 腕を競う型は、最初の遊び方を、同じ画面のまま続けて遊ぶ回を1つ足す（くり返しの変化。12/26 に運営者が決めた。again がなければ足さず、合否で足りないとする）
  const repeat: Plan[] = s.kind === "skill" && s.again ? [{ run: 0, seed: 1, watchResponse: false, rounds: REPEAT_ROUNDS }] : [];
  return [...all, ...EXTRA_SEEDS[s.kind].map((seed) => ({ run: 0, seed, watchResponse: watch })), ...repeat];
}

// ---- 合否 ----

export type Check = { key: string; label: string; ok: boolean | null; detail: string };
export type MeasureResult = { kind: MeasureKind; mix: MeasureKind[]; checks: Check[]; runs: RunResult[]; issues: string[]; at: string };

const fmt = (s: Score | null) => (s ? (s.item ?? (s.v === null ? "（数なし）" : String(Math.round(s.v * 100) / 100))) + (s.fail ? "（失敗）" : "") : "なし");
// 結果の種類（出た物と数）。出た物も数もない報告は、種類に数えない（PR #552 の ai-review の指摘）
const outcome = (s: Score | null) => {
  const item = (s?.item ?? "").trim(), v = s && s.v !== null ? String(Math.round(s.v * 1000) / 1000) : "";
  return item || v ? `${item}|${v}` : "";
};
// 出た物（item）が書かれていない結果の回（運試し・まったり・診断は、結果が出た全部の回で必須）
const missingItem = (runs: RunResult[]) => runs.some((r) => r.result && !(r.result.item ?? "").trim());
const near = (a: number, b: number) => Math.abs(a - b) <= SAME_TOLERANCE * Math.max(Math.abs(a), Math.abs(b), 1e-9);

export function judgeMeasure(s: MeasureScript, all: RunResult[]): Check[] {
  // 続けて遊ばせた回は、くり返しの変化だけに使う（ほかの項目は、ふつうの回で見る）
  const isRepeat = (r: RunResult) => !!r.repeat || !!r.rounds;
  const repeat = all.find(isRepeat);
  const runs = all.filter((r) => !isRepeat(r));
  const base = runs.filter((r) => r.seed === 1);
  const seeded = runs.filter((r) => r.index === 0);
  const checks: Check[] = [];
  const got = runs.filter((r) => r.result);
  const errors = runs.filter((r) => r.error).map((r) => `${r.run}: ${r.error}`);
  checks.push({ key: "result", label: "結果が出る", ok: got.length === runs.length, detail: got.length === runs.length ? `${runs.length}回とも、結果の数（labScore）が来た` : `${runs.length}回のうち${runs.length - got.length}回、結果の数（labScore）が来なかった${errors.length ? `（${errors.slice(0, 2).join(" / ")}）` : ""}` });
  const waits = runs.map((r) => r.waitMs).filter((w): w is number => w !== null);
  const maxWait = waits.length ? Math.max(...waits) : null;
  if (s.kind === "luck") {
    const minWait = waits.length ? Math.min(...waits) : null;
    checks.push({ key: "wait", label: "引いてから結果までのドキドキ", ok: maxWait === null ? null : maxWait <= LUCK_WAIT_MAX_MS && (minWait ?? 0) >= LUCK_WAIT_MIN_MS, detail: maxWait === null ? "結果が来ず、測れなかった" : `最後の操作から結果まで ${(minWait! / 1000).toFixed(1)}〜${(maxWait / 1000).toFixed(1)}秒（${LUCK_WAIT_MIN_MS / 1000}〜${LUCK_WAIT_MAX_MS / 1000}秒が目安。すぐ出ると期待の時間がなく、長いと待たされる）` });
  } else {
    checks.push({ key: "wait", label: "待たせない", ok: maxWait === null ? null : maxWait <= WAIT_OK_MS, detail: maxWait === null ? "結果が来ず、測れなかった" : `最後の操作から結果まで、長いときで ${(maxWait / 1000).toFixed(1)}秒（${WAIT_OK_MS / 1000}秒まで）` });
  }
  if (s.kind === "skill") {
    const vals = base.map((r) => r.result?.v).filter((v): v is number => typeof v === "number");
    const distinct = new Set(vals.map((v) => Math.round(v * 1000) / 1000)).size;
    const need = Math.min(SKILL_DISTINCT, s.runs.length);
    // 結果は来たのに数がない（labScore(null)）ときは、測れなかったではなく足りないとする（腕を競う型は数が要る。PR #552 の ai-review の指摘）
    const noNumber = base.some((r) => r.result && typeof r.result.v !== "number");
    checks.push({ key: "skill", label: "腕で変わる", ok: noNumber ? false : vals.length < 2 ? null : distinct >= need, detail: `遊び方を変えた${base.length}回の結果: ${base.map((r) => `${r.run} ${fmt(r.result)}`).join("・")}（${need}通り以上に分かれるか）` });
    const [a, b] = [seeded.find((r) => r.seed === 1)?.result?.v, seeded.find((r) => r.seed !== 1)?.result?.v];
    const seededNoNumber = seeded.some((r) => r.result && typeof r.result.v !== "number");
    checks.push({ key: "luck-free", label: "運で決まらない", ok: seededNoNumber ? false : typeof a === "number" && typeof b === "number" ? near(a, b) : null, detail: `同じ遊び方（${s.runs[0].name}）で乱数だけ変えた2回: ${fmt(seeded.find((r) => r.seed === 1)?.result ?? null)} と ${fmt(seeded.find((r) => r.seed !== 1)?.result ?? null)}（ずれ${SAME_TOLERANCE * 100}％まで）` });
    // 失敗の回がなければ、いちばん良い回といちばん悪い回の差が、大きい方の値の半分以上あるか（全回同点・0点・負の数でも、差がなければ○にしない。PR #552 の ai-review の指摘）
    const gap = vals.length >= 2 ? Math.max(...vals) - Math.min(...vals) : 0;
    const fail = base.some((r) => r.result?.fail) || (gap > 0 && gap >= 0.5 * Math.max(Math.abs(Math.max(...vals)), Math.abs(Math.min(...vals))));
    checks.push(repeatCheck(s, repeat));
    checks.push({ key: "fail", label: "失敗が起きる", ok: vals.length < 2 && !base.some((r) => r.result?.fail) ? null : fail, detail: fail ? "失敗の回か、いちばん良い回の半分以下の回があった" : "どの遊び方でも、失敗も大きな差も出なかった（下手に遊んでも結果が良すぎる）" });
  }
  if (s.kind === "luck" || s.kind === "chill") {
    // まったりは、出た物（item）の種類だけで見る（数だけ変わっても、出る物が同じなら変わっていない。PR #552 の ai-review の指摘）
    const key = (r: RunResult) => (s.kind === "chill" ? (r.result?.item ?? "").trim() : outcome(r.result));
    const outs = new Set(seeded.map(key).filter(Boolean));
    // 出た物（item）が空でないことは、結果が出た全部の回で見る（比べるのは同じ遊び方の回だけ。運試しも同じ。PR #552 の ai-review の指摘）
    const noItem = missingItem(runs);
    checks.push({ key: "vary", label: s.kind === "luck" ? "引くたびに結果が変わる" : "何が出るかが変わる", ok: noItem ? false : seeded.filter((r) => r.result).length < 2 ? null : outs.size >= 2, detail: `${noItem ? "出た物（labScore の item）が書かれていない回があった。" : ""}同じ遊び方で乱数を変えた${seeded.length}回: ${seeded.map((r) => fmt(r.result)).join("・")}` });
  }
  if (s.kind === "chill") {
    const rs = runs.flatMap((r) => r.responds);
    const okN = rs.filter((d) => d >= RESPOND_DIFF).length;
    checks.push({ key: "respond", label: "触ると画面が応える", ok: rs.length ? okN / rs.length >= 0.7 : null, detail: rs.length ? `操作${rs.length}回のうち${okN}回で、画面がはっきり変わった（7割以上）` : "操作の前後の画面を撮れなかった" });
  }
  if (s.kind === "guess") {
    const outs = new Set(base.map((r) => outcome(r.result)).filter(Boolean));
    const noItem = missingItem(runs);
    checks.push({ key: "vary", label: "答えで結果が変わる", ok: noItem ? false : base.filter((r) => r.result).length < 2 ? null : outs.size >= 2, detail: `${noItem ? "結果の名前（labScore の item）が書かれていない回があった。" : ""}答え方を変えた${base.length}回の結果: ${base.map((r) => `${r.run} ${fmt(r.result)}`).join("・")}` });
    // 結果が出た回のどれでも、結果のあとに空でない一文（labShare）が出ていること（一部の結果でしか出ないものは足りない）
    const withResult = runs.filter((r) => r.result);
    const sharedN = withResult.filter((r) => r.shared).length;
    checks.push({ key: "share", label: "結果を人に見せられる", ok: withResult.length ? sharedN === withResult.length : null, detail: `結果が出た${withResult.length}回のうち${sharedN}回で、結果のあとに結果の一文（labShare）が出た` });
  }
  return checks;
}

// くり返しの変化: 同じ画面のまま続けて遊んで、回ごとに、その回の条件（labScore の round）が変わるか
function repeatCheck(s: MeasureScript, r: RunResult | undefined): Check {
  const label = "回ごとに変わる";
  if (!s.again) return { key: "repeat", label, ok: false, detail: "lab-measure に again（結果のあと、次の回を遊んで結果が出るまでの手順）がなく、続けて遊んだときに回ごとに変わるものがあるかを測れなかった" };
  if (!r) return { key: "repeat", label, ok: null, detail: "続けて遊ばせる回を遊ばせられなかった" };
  // 途中で止まった（押せない「もう一回」など）回は、続けて遊べなかったとして×（PR #556 の ai-review の指摘）
  if (!r.rounds) return { key: "repeat", label, ok: false, detail: `同じ画面のまま続けて${REPEAT_ROUNDS}回遊べなかった${r.error ? `（${r.error}）` : ""}` };
  const { results } = r.rounds;
  const got = results.filter(Boolean).length;
  if (got < REPEAT_ROUNDS) return { key: "repeat", label, ok: false, detail: `同じ画面のまま続けて${REPEAT_ROUNDS}回遊べなかった（結果が来たのは${got}回${r.error ? `。${r.error}` : ""}）` };
  // 条件（round）での変化は、前の回と今回の両方に条件があって、違うときだけ数える（PR #556 の ai-review の指摘）
  const missing = results.filter((x) => !x?.round).length;
  const changed = results.slice(1).map((x, k) => !!x?.round && !!results[k]?.round && x.round !== results[k]!.round);
  const n = changed.filter(Boolean).length;
  const conds = results.map((x) => x?.round ?? "（なし）");
  return { key: "repeat", label, ok: missing === 0 && n === changed.length, detail: `同じ遊び方（${s.runs[0].name}）で続けて${REPEAT_ROUNDS}回遊んだ。${missing ? `その回の条件（labScore の round）が書かれていない回が${missing}回あった。` : ""}前の回から条件が変わったのは${changed.length}回のうち${n}回（条件: ${conds.join(" → ")}）（2回目からも同じ手順・同じ見た目の繰り返しにしない）` };
}

export function measureIssues(r: Pick<MeasureResult, "kind" | "checks">): string[] {
  return r.checks.filter((c) => c.ok === false).map((c) => `遊びの物差し（${MEASURE_KIND_LABEL[r.kind]}）の「${c.label}」が足りない: ${c.detail}`);
}

// 1つの版を測る。測る用の台本がなければ null（「広がる」のゲームでは、測れなかったことを指摘にする）
export async function measurePlay(html: string, env: ToolEnv, s: MeasureScript, o: { play?: typeof playOnce; realMs?: number } = {}): Promise<MeasureResult> {
  const play = o.play ?? playOnce;
  const runs: RunResult[] = [];
  const deadline = Date.now() + (o.realMs ?? MEASURE_REAL_MS);
  const plan = measurePlan(s);
  const repeatPlan = plan.find((p) => p.rounds);
  // 続けて遊ぶ回は、いちばん初めに遊ばせる（ふつうの回で時間を使い切って、続けて遊ぶ回が遊ばれないことがないように。時間を取っておくやり方では、回の切り替えで削れて足りなくなることがあった。PR #556・#557 の ai-review の指摘）
  const order = repeatPlan ? [repeatPlan, ...plan.filter((p) => p !== repeatPlan)] : plan;
  for (const p of order) {
    // 全体の実時間の上限: 各回には、残り時間と1回の上限の短い方を割り当てる（ブラウザを開く所から閉じるまで。PR #552 の ai-review の指摘）
    const left = deadline - Date.now();
    if (left < RUN_MIN_MS) continue;
    const r = s.runs[p.run];
    runs.push(await play(html, env, r.steps, p.seed, { index: p.run, name: r.name, watchResponse: p.watchResponse, realMs: Math.min(RUN_REAL_MS * (p.rounds ?? 1), left), kind: s.kind, ...(p.rounds && s.again ? { rounds: { again: s.again, n: p.rounds } } : {}) }));
  }
  // ブラウザを開けなかった（テストの環境など）ときは、合否を付けない
  if (runs.every((r) => r.skipped)) return { kind: s.kind, mix: s.mix, checks: [], runs, issues: [], at: new Date().toISOString() };
  const checks = judgeMeasure(s, runs);
  // 時間内に全部を遊ばせられなかったときは、全部○と区別できるよう「測り終えていない」を×で残す
  if (runs.length < plan.length) checks.unshift({ key: "complete", label: "測り終えた", ok: false, detail: `時間内（実時間${Math.round((o.realMs ?? MEASURE_REAL_MS) / 60_000)}分）に、${plan.length}回のうち${runs.length}回しか遊ばせられなかった（重すぎるか、止まりがち）` });
  return { kind: s.kind, mix: s.mix, checks, runs, issues: measureIssues({ kind: s.kind, checks }), at: new Date().toISOString() };
}

// 公開前の流れから呼ぶ: その版のツールを測り、版に残す（lp_versions.measure）。返すのは、ルーティンに返す直しの文
// 測る用の台本がない「広がる」のゲームは、測れなかったことを直しにする（段1: 公開は止めない）。ブラウザが開けないときは何も返さない
export async function measureVersion(projectId: number, version: number, o: { play?: typeof playOnce } = {}): Promise<string[]> {
  const row = db().prepare("SELECT lp FROM lp_versions WHERE project_id = ? AND version = ?").get(projectId, version) as { lp: string } | undefined;
  const tool = row ? (JSON.parse(row.lp) as { tool?: { html: string } & ToolEnv }).tool : undefined;
  if (!tool?.html) return [];
  const save = (v: unknown) => db().prepare("UPDATE lp_versions SET measure = ? WHERE project_id = ? AND version = ?").run(JSON.stringify(v), projectId, version);
  const s = measureScriptOf(projectId, tool.html);
  if (!s) {
    const issue = "遊びの物差しの測る用の台本（lab-measure）がないので、遊びとして成り立っているかを測れなかった。結果が出たら labScore を呼び、lab-measure に型と遊び方を書く";
    save({ missing: true, issues: [issue], at: new Date().toISOString() });
    return [issue];
  }
  const r = await measurePlay(tool.html, { data: tool.data, fonts: tool.fonts, images: tool.images, files: tool.files }, s, o);
  save(r);
  return r.issues;
}
export function versionMeasure(projectId: number, version: number): (MeasureResult & { missing?: undefined }) | { missing: true; issues: string[]; at: string } | null {
  const row = db().prepare("SELECT measure FROM lp_versions WHERE project_id = ? AND version = ?").get(projectId, version) as { measure: string | null } | undefined;
  if (!row?.measure) return null;
  try { return JSON.parse(row.measure); } catch { return null; }
}

// 作る側（ツールのルーティン）への決まり。「広がる」のゲームの依頼文に入れる（loop.ts の devRequestText）
export const MEASURE_RULE = `公開の前に、ダッシュボードが本物のブラウザ（スマホの幅 375×812）でツールを何回も遊ばせ、遊びの型ごとの楽しさが成り立っているかを測ります（遊びの物差し）。足りなければ、見た目の直しと一緒に1回だけ直しを頼みます
- 1回の挑戦の結果が出たら、必ず window.labScore(数, { fail, unit, item, rare, better, round }) を呼ぶ（公開サイトでは何もしない窓口）
  - 数: 腕で変わる結果の数（％・cm・枚数・点）。数のない結果（運試し・まったり・診断）は null でよい
  - fail: その回が失敗なら true / unit: 単位 / item: 出た物・結果の名前（運試し・まったり・診断は必ず）/ rare: 珍しさ（数）/ better: 小さいほど良いなら "low" / round: その回の条件・お題（例: "鉄板: 熱い・注文: 30cm"。回の番号や記録は入れない。${ROUND_MAX}文字までしか比べないので、回ごとに変わる所は前の方に書く。skill は必ず）
- ツールの HTML の最後に、測る用の台本を1つ添える（公開するツールからは除かれる）:
  <script type="application/json" id="lab-measure">{"kind":"skill","mix":[],"runs":[{"name":"上手","steps":[...]},{"name":"雑","steps":[...]},{"name":"失敗","steps":[...]}],"again":[...]}</script>
  - kind: 主な遊びの型。skill（腕を競う）/ luck（運試し）/ chill（まったり・集める）/ guess（診断・当てる）。mix: 混ざっている型（記録だけ）
  - runs: 遊び方（${MEASURE_RUNS_MAX}つまで。luck は${runsMax("luck")}つまで）。steps は動画の台本と同じ書き方（click・fill・wait・drag）で、1つ${MEASURE_STEPS_MAX}手順・${MEASURE_SECONDS_MAX}秒まで。1回の挑戦の結果（labScore）が出るところまで書く
  - again: 結果のあと、同じ画面のまま、次の回を遊んで結果（labScore）が出るまでの手順（「もう一回」を押す → 遊ぶ）。skill は必ず書く（1回目は runs の最初の遊び方、2回目からは again で、続けて${REPEAT_ROUNDS}回遊ばせる）
  - skill と guess は、結果が分かれる違う遊び方を3つ以上（上手・雑・失敗する遊び方 / 違う答え方）。luck と chill は1つ以上でよい（乱数を変えて何回か遊ばせる）
- 測ること（型ごと）:
  - 全部の型: 結果が出る（最後の操作から${RESULT_WAIT_MS / 1000}秒以内に labScore が来る）
  - 腕を競う: 遊び方で数が${SKILL_DISTINCT}通り以上に分かれる・同じ遊び方なら乱数を変えても同じ数（ずれ${SAME_TOLERANCE * 100}％まで）・失敗の回かいちばん良い回の半分以下の回がある・最後の操作から結果まで${WAIT_OK_MS / 1000}秒以内・同じ画面のまま続けて${REPEAT_ROUNDS}回遊ぶと、回ごとにその回の条件（round）が変わる
  - 運試し: 乱数を変えると結果が変わる・最後の操作から結果まで${LUCK_WAIT_MIN_MS / 1000}〜${LUCK_WAIT_MAX_MS / 1000}秒（期待の時間）
  - まったり・集める: 乱数を変えると出る物が変わる・操作するたびに画面がはっきり変わる・結果まで${WAIT_OK_MS / 1000}秒以内
  - 診断・当てる: 答え方で結果が変わる・結果の一文（labShare）が出る・結果まで${WAIT_OK_MS / 1000}秒以内
- 物理や時間で決まるゲームも、時計は止めて進めるので、端末の速さには左右されない。Math.random は種を変えて遊ばせるので、腕を競うゲームでは結果の計算に混ぜない`;
