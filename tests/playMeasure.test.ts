import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { launch } from "../src/lib/freePage";
import { PLAY_CORE_DESIGN, devRequestText } from "../src/lib/loop";
import { MEASURE_PLAYS_MAX, MEASURE_RULE, REPEAT_ROUNDS, judgeMeasure, runsMax, measureAllowed, playOnce, measurePlan, measurePlay, measureScriptOf, measureVersion, parseMeasureScript, saveMeasureScript, versionMeasure, type MeasureScript, type RunResult, type Score } from "../src/lib/playMeasure";
import { lookToRoutine } from "../src/lib/toolRoutine";
import { takeMeasureScript } from "../lp-site/src/lp/htmlDom";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// 遊びの物差し（12/26 に運営者と決めた。docs/design-play-measure.md）

const click = (target: string) => ({ do: "click", target });
const SKILL: MeasureScript = { kind: "skill", mix: [], runs: [{ name: "上手", steps: [click("強く") as never, click("投げる") as never] }, { name: "雑", steps: [click("弱く") as never, click("投げる") as never] }, { name: "失敗", steps: [click("投げる") as never] }] };
const SKILL_AGAIN: MeasureScript = { ...SKILL, again: [click("もう一回") as never] };
const sc = (v: number | null, o: Partial<Score> = {}): Score => ({ v, fail: false, at: 0, ...o });
const run = (index: number, seed: number, result: Score | null, o: Partial<RunResult> = {}): RunResult => ({ index, run: `r${index}`, seed, scores: result ? [result] : [], result, waitMs: result ? 1000 : null, responds: [], shared: false, ...o });
const byKey = (cs: ReturnType<typeof judgeMeasure>) => Object.fromEntries(cs.map((c) => [c.key, c.ok]));

test("測る用の台本: 型と遊び方を読む。腕と診断は違う遊び方を3つ以上。混ざりは主な型を除く", () => {
  const steps = [{ do: "click", target: "投げる" }];
  const ok = parseMeasureScript({ kind: "skill", mix: ["luck", "skill", "x"], runs: [{ name: "a", steps }, { name: "b", steps }, { steps }] });
  assert.ok(typeof ok !== "string");
  assert.deepEqual(ok.mix, ["luck"]);
  assert.equal(ok.runs[2].name, "遊び方3");
  assert.match(parseMeasureScript({ kind: "skill", runs: [{ steps }] }) as string, /3つ以上/);
  assert.ok(typeof parseMeasureScript({ kind: "luck", runs: [{ steps }] }) !== "string", "運試しは1つでよい");
  assert.match(parseMeasureScript({ kind: "fun", runs: [] }) as string, /skill・luck・chill・guess/);
  assert.match(parseMeasureScript({ kind: "chill", runs: [{ steps: [{ do: "wait", ms: 500 }] }] }) as string, /click か drag/);
  // 動画の台本より長く書ける（60手順・60秒）
  const long = parseMeasureScript({ kind: "luck", runs: [{ steps: Array.from({ length: 30 }, () => ({ do: "click", target: "引く" })) }] });
  assert.ok(typeof long !== "string" && long.runs[0].steps.length === 30);
  // 遊ばせ方: 腕は全部の遊び方と、最初の遊び方を乱数だけ変えて1回 / 運試しは乱数を5つ変える
  assert.deepEqual(measurePlan(SKILL).map((p) => [p.run, p.seed]), [[0, 1], [1, 1], [2, 1], [0, 2]]);
  assert.equal(measurePlan({ kind: "luck", mix: [], runs: [SKILL.runs[0]] }).length, 6);
  // 運試しは、乱数を変える5回を先に取るので、遊び方は7つまで。8つ書いても、乱数を変える回は全部入る（PR #552 の ai-review の指摘）
  const eight = parseMeasureScript({ kind: "luck", runs: Array.from({ length: 8 }, (_, i) => ({ name: `r${i}`, steps })) });
  assert.ok(typeof eight !== "string" && eight.runs.length === runsMax("luck") && runsMax("luck") === 7);
  const plan = measurePlan({ kind: "luck", mix: [], runs: Array.from({ length: 8 }, () => SKILL.runs[0]) });
  assert.equal(plan.length, MEASURE_PLAYS_MAX);
  assert.deepEqual(plan.filter((p) => p.seed !== 1).map((p) => p.seed), [2, 3, 4, 5, 6]);
  assert.equal(measurePlan({ ...SKILL, runs: Array.from({ length: 8 }, () => SKILL.runs[0]) }).length, 9);
  assert.match(MEASURE_RULE, /luck は7つまで/);
  // 続けて遊ぶ手順（again）: 腕を競う型で again があれば、最初の遊び方を続けて3回遊ぶ回を1つ足す（12/26 に運営者が決めた）
  const withAgain = parseMeasureScript({ kind: "skill", runs: [{ steps }, { steps }, { steps }], again: [{ do: "click", target: "もう一回" }] });
  assert.ok(typeof withAgain !== "string" && withAgain.again?.length === 1);
  assert.match(parseMeasureScript({ kind: "skill", runs: [{ steps }, { steps }, { steps }], again: [{ do: "wait", ms: 300 }] }) as string, /again（結果のあと、次の回を遊んで結果が出るまでの手順）が読めません/);
  assert.deepEqual(measurePlan(SKILL_AGAIN).at(-1), { run: 0, seed: 1, watchResponse: false, rounds: REPEAT_ROUNDS });
  assert.equal(measurePlan(SKILL).some((p) => p.rounds), false);
  assert.equal(measurePlan({ kind: "luck", mix: [], runs: [SKILL.runs[0]], again: SKILL_AGAIN.again }).some((p) => p.rounds), false, "運試しは続けて遊ばせない（引くたびに変わるかで見る）");
  assert.match(MEASURE_RULE, /round: その回の条件・お題/);
  assert.match(MEASURE_RULE, /skill は必ず書く（1回目は runs の最初の遊び方、2回目からは again で、続けて3回遊ばせる）/);
});

test("合否（腕を競う）: 遊び方で分かれる・乱数で変わらない・失敗が起きる・待たせない", () => {
  const rounds = (conds: (string | undefined)[], got = 3): RunResult => run(0, 1, sc(90), { repeat: true, rounds: { results: [0, 1, 2].map((i) => (i < got ? sc(90, conds[i] ? { round: conds[i] } : {}) : null)) } });
  const good = judgeMeasure(SKILL_AGAIN, [run(0, 1, sc(90)), run(1, 1, sc(60)), run(2, 1, sc(10, { fail: true })), run(0, 2, sc(90)), rounds(["風: 弱い", "風: 強い", "風: 逆"])]);
  assert.deepEqual(byKey(good), { result: true, wait: true, skill: true, "luck-free": true, repeat: true, fail: true });
  // 続けて遊ぶ回は、ほかの項目に混ぜない（乱数を変えた回・遊び方の回に数えない）
  assert.match(good.find((c) => c.key === "luck-free")!.detail, /乱数だけ変えた2回/);
  // くり返しの変化: again がない・条件（round）が変わらない・書いていない回がある・続けて遊べないは×
  const fourOk = [run(0, 1, sc(90)), run(1, 1, sc(60)), run(2, 1, sc(10, { fail: true })), run(0, 2, sc(90))];
  assert.equal(byKey(judgeMeasure(SKILL, fourOk)).repeat, false);
  assert.match(judgeMeasure(SKILL, fourOk).find((c) => c.key === "repeat")!.detail, /again（結果のあと、次の回を遊んで結果が出るまでの手順）がなく/);
  assert.equal(byKey(judgeMeasure(SKILL_AGAIN, [...fourOk, rounds([])])).repeat, false, "条件を書いていない");
  assert.equal(byKey(judgeMeasure(SKILL_AGAIN, [...fourOk, rounds(["風: 弱い", "風: 強い", "風: 強い"])])).repeat, false, "毎回変わる");
  assert.equal(byKey(judgeMeasure(SKILL_AGAIN, [...fourOk, rounds(["風: 弱い", "風: 強い", "風: 逆"], 2)])).repeat, false);
  assert.equal(byKey(judgeMeasure(SKILL_AGAIN, fourOk)).repeat, null, "続けて遊ぶ回がなければ測れなかった");
  // 前の回の条件が書かれていなければ、条件では変化に数えない（無風 → 無風 → 強風 の最初だけ書かない。PR #556 の ai-review の指摘）
  assert.equal(byKey(judgeMeasure(SKILL_AGAIN, [...fourOk, rounds([undefined, "無風", "強風"])])).repeat, false);
  assert.match(judgeMeasure(SKILL_AGAIN, [...fourOk, rounds([undefined, "無風", "強風"])]).find((c) => c.key === "repeat")!.detail, /条件（labScore の round）が書かれていない回が1回あった/);
  // 続けて遊ぶ回が途中で止まって rounds がなくても、ほかの項目に混ぜず、「回ごとに変わる」を×にする（PR #556 の ai-review の指摘）
  const stopped = judgeMeasure(SKILL_AGAIN, [...fourOk, run(0, 1, null, { repeat: true, error: "押せなかった" })]);
  assert.deepEqual([byKey(stopped).result, byKey(stopped).repeat], [true, false]);
  assert.match(stopped.find((c) => c.key === "repeat")!.detail, /続けて3回遊べなかった（押せなかった）/);
  // 乱数で結果が変わる（運で決まる）・全部同じ（腕で変わらない）・失敗が起きない
  const luck = judgeMeasure(SKILL, [run(0, 1, sc(90)), run(1, 1, sc(90)), run(2, 1, sc(89)), run(0, 2, sc(40))]);
  assert.deepEqual([byKey(luck).skill, byKey(luck)["luck-free"], byKey(luck).fail], [false, false, false]);
  // 結果が来ない・遅い
  const none = judgeMeasure(SKILL, [run(0, 1, null, { error: "「投げる」が見つかりませんでした" }), run(1, 1, sc(1), { waitMs: 9000 }), run(2, 1, sc(2)), run(0, 2, null)]);
  assert.equal(byKey(none).result, false);
  assert.match(none[0].detail, /2回、結果の数（labScore）が来なかった（r0: 「投げる」が見つかりませんでした）/);
  assert.equal(byKey(none).wait, false);
  // 数のない結果（labScore(null)）は、腕を競う型では足りない（測れなかったにしない。PR #552 の ai-review の指摘）
  const noNum = judgeMeasure(SKILL, [run(0, 1, sc(null, { item: "x" })), run(1, 1, sc(null)), run(2, 1, sc(null)), run(0, 2, sc(null))]);
  assert.deepEqual([byKey(noNum).skill, byKey(noNum)["luck-free"]], [false, false]);
  // 失敗の回がなく、全回同点（0点・負の数でも）なら「失敗が起きる」は×（PR #552 の ai-review の指摘）
  assert.equal(byKey(judgeMeasure(SKILL, [run(0, 1, sc(0)), run(1, 1, sc(0)), run(2, 1, sc(0)), run(0, 2, sc(0))])).fail, false);
  assert.equal(byKey(judgeMeasure(SKILL, [run(0, 1, sc(-5)), run(1, 1, sc(-5)), run(2, 1, sc(-5)), run(0, 2, sc(-5))])).fail, false);
  assert.equal(byKey(judgeMeasure(SKILL, [run(0, 1, sc(-1)), run(1, 1, sc(-9)), run(2, 1, sc(-4)), run(0, 2, sc(-1))])).fail, true);
});

test("通してよい通信: 登録した素材の URL そのものと Google Fonts の読み取りだけ", () => {
  const assets = new Set(["https://x.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/sky-0123456789.hdr"]);
  assert.equal(measureAllowed([...assets][0], "GET", assets), true);
  assert.equal(measureAllowed([...assets][0], "POST", assets), false);
  assert.equal(measureAllowed("https://x.supabase.co/rest/v1/secret", "GET", assets), false, "同じ置き場の別の場所は通さない");
  assert.equal(measureAllowed("https://fonts.googleapis.com/css2?family=Noto+Sans+JP", "GET", assets), true);
  assert.equal(measureAllowed("https://fonts.gstatic.com/s/x.woff2", "GET", assets), true);
  assert.equal(measureAllowed("https://example.com/", "GET", assets), false);
});

test("全体の時間: 時間内に全部を遊ばせられなければ「測り終えた」を×で残す", async () => {
  const slow = async (_h: string, _e: unknown, _st: unknown, seed: number, o: { index: number; name: string }) => { await new Promise((ok) => setTimeout(ok, 1500)); return run(o.index, seed, sc(o.index === 2 ? 1 : 30 - o.index * 10, { fail: o.index === 2 })); };
  const r = await measurePlay("<p>x</p>", { fonts: false }, SKILL, { play: slow as never, realMs: 6600 });
  assert.equal(r.checks[0].key, "complete");
  assert.equal(r.checks[0].ok, false);
  assert.match(r.checks[0].detail, /4回のうち[1-2]回しか遊ばせられなかった/);
});

test("全体の時間: 続けて遊ぶ回をいちばん初めに遊ばせ、ふつうの回で時間を使い切っても遊ばれる（PR #556・#557 の ai-review の指摘）", async () => {
  const order: string[] = [];
  const slow = async (_h: string, _e: unknown, _st: unknown, seed: number, o: { index: number; name: string; rounds?: unknown }) => {
    order.push(o.rounds ? "repeat" : `${o.index}-${seed}`);
    await new Promise((ok) => setTimeout(ok, 3000));
    return run(o.index, seed, sc(30 - o.index * 10), o.rounds ? { repeat: true, rounds: { results: ["弱", "強", "逆"].map((w) => sc(30, { round: `風: ${w}` })) } } : {});
  };
  const r = await measurePlay("<p>x</p>", { fonts: false }, SKILL_AGAIN, { play: slow as never, realMs: 12_000 });
  assert.equal(order[0], "repeat", "続けて遊ぶ回がいちばん初め");
  assert.equal(r.checks.find((c) => c.key === "repeat")?.ok, true);
  assert.equal(r.checks[0].key, "complete", "遊べなかったふつうの回は「測り終えた」で×");
  assert.equal(r.checks[0].ok, false);
});

test("合否（運試し・まったり・診断）: 型ごとの楽しさで見る。運で変わるのは良いこと", () => {
  const L: MeasureScript = { kind: "luck", mix: [], runs: [SKILL.runs[0]] };
  const items = ["金", "銀", "銀", "銅", "金", "銅"];
  const luck = judgeMeasure(L, items.map((it, i) => run(0, i + 1, sc(null, { item: it }), { waitMs: 1500 })));
  assert.deepEqual(byKey(luck), { result: true, wait: true, vary: true });
  // 引いてすぐ出る（期待の時間がない）・毎回同じ
  const flat = judgeMeasure(L, items.map((_, i) => run(0, i + 1, sc(null, { item: "金" }), { waitMs: 100 })));
  assert.deepEqual([byKey(flat).wait, byKey(flat).vary], [false, false]);
  const C: MeasureScript = { kind: "chill", mix: ["luck"], runs: [SKILL.runs[0]] };
  const chill = judgeMeasure(C, [run(0, 1, sc(null, { item: "ルビー" }), { responds: [0.2, 0.1] }), run(0, 2, sc(null, { item: "真珠" })), run(0, 3, sc(null, { item: "ルビー" }))]);
  assert.deepEqual(byKey(chill), { result: true, wait: true, vary: true, respond: true });
  assert.equal(byKey(judgeMeasure(C, [run(0, 1, sc(null, { item: "a" }), { responds: [0, 0.001, 0.2] })])).respond, false);
  // まったりは出た物の種類で見る。数だけ変わっても、出る物が同じなら×。出た物がなければ×（PR #552 の ai-review の指摘）
  assert.equal(byKey(judgeMeasure(C, [run(0, 1, sc(1, { item: "石" })), run(0, 2, sc(2, { item: "石" })), run(0, 3, sc(3, { item: "石" }))])).vary, false);
  assert.equal(byKey(judgeMeasure(C, [run(0, 1, sc(1)), run(0, 2, sc(2)), run(0, 3, sc(3))])).vary, false);
  // 最初の遊び方以外の回でも、出た物がなければ×（PR #552 の ai-review の指摘）
  const C2: MeasureScript = { ...C, runs: [SKILL.runs[0], SKILL.runs[1]] };
  assert.equal(byKey(judgeMeasure(C2, [run(0, 1, sc(null, { item: "ルビー" })), run(1, 1, sc(null)), run(0, 2, sc(null, { item: "真珠" })), run(0, 3, sc(null, { item: "ルビー" }))])).vary, false);
  const G: MeasureScript = { ...SKILL, kind: "guess" };
  const guess = judgeMeasure(G, [run(0, 1, sc(null, { item: "猫タイプ" }), { shared: true }), run(1, 1, sc(null, { item: "犬タイプ" }), { shared: true }), run(2, 1, sc(null, { item: "猫タイプ" }), { shared: true }), run(0, 2, sc(null, { item: "猫タイプ" }), { shared: true })]);
  assert.deepEqual(byKey(guess), { result: true, wait: true, vary: true, share: true });
  // 乱数を変えた回だけ一文が出ないものも×（結果が出た全部の回で見る。PR #552 の ai-review の指摘）
  assert.equal(byKey(judgeMeasure(G, [run(0, 1, sc(null, { item: "a" }), { shared: true }), run(1, 1, sc(null, { item: "b" }), { shared: true }), run(2, 1, sc(null, { item: "a" }), { shared: true }), run(0, 2, sc(null, { item: "a" }))])).share, false);
  // 運試し・診断も、出た物（item）が書かれていない回があれば×。中身のない報告は結果の種類に数えない（PR #552 の ai-review の指摘）
  const mixedLuck = judgeMeasure(L, [...items.slice(0, 5).map(() => "金"), null].map((it, i) => run(0, i + 1, sc(null, it ? { item: it } : {}), { waitMs: 1500 })));
  assert.equal(byKey(mixedLuck).vary, false);
  assert.match(mixedLuck.find((c) => c.key === "vary")!.detail, /出た物（labScore の item）が書かれていない回があった/);
  assert.equal(byKey(judgeMeasure(G, [run(0, 1, sc(null, { item: "a" }), { shared: true }), run(1, 1, sc(null, { item: "b" }), { shared: true }), run(2, 1, sc(null), { shared: true }), run(0, 2, sc(null, { item: "a" }), { shared: true })])).vary, false);
  // 一部の結果でしか一文が出ないものは×
  assert.equal(byKey(judgeMeasure(G, [run(0, 1, sc(null, { item: "a" }), { shared: true }), run(1, 1, sc(null, { item: "b" })), run(2, 1, sc(null, { item: "a" }), { shared: true })])).share, false);
});

// 本物の Chromium で遊ばせる（試しのツール3つ）
const SKILL_TOOL = `<button>強く</button><button>弱く</button><button>投げる</button><p id="o"></p><script>
var p=0;document.querySelectorAll("button")[0].onclick=function(){p=3};document.querySelectorAll("button")[1].onclick=function(){p=1};
document.querySelectorAll("button")[2].onclick=function(){var v=p*10+3;setTimeout(function(){document.getElementById("o").textContent=v+"m";window.labScore(v,{unit:"m",fail:p===0})},800)};</script>`;
const LUCK_TOOL = `<button>引く</button><p id="o"></p><script>
document.querySelector("button").onclick=function(){setTimeout(function(){var it=["金","銀","銅"][Math.floor(Math.random()*3)];document.getElementById("o").textContent=it;window.labScore(null,{item:it})},1500)};</script>`;
const RANDOM_SKILL = SKILL_TOOL.replace("var v=p*10+3;", "var v=p*10+Math.floor(Math.random()*50);");

test("本物の Chromium: 腕で決まるツールは通り、乱数で決まるツールは「運で決まらない」が×。結果を出さないツールは「結果が出る」が×", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  const good = await measurePlay(SKILL_TOOL, { fonts: false }, SKILL);
  assert.deepEqual(good.runs.map((r) => r.result?.v), [33, 13, 3, 33]);
  assert.deepEqual(byKey(good.checks), { result: true, wait: true, skill: true, "luck-free": true, repeat: false, fail: true });
  assert.ok(good.runs.every((r) => r.waitMs !== null && r.waitMs >= 500 && r.waitMs <= 1200), "時計を止めて進めるので、待ちは決めた時間どおり");
  assert.equal(good.issues.length, 1);
  assert.match(good.issues[0], /「回ごとに変わる」が足りない/);
  const random = await measurePlay(RANDOM_SKILL, { fonts: false }, SKILL);
  assert.equal(byKey(random.checks)["luck-free"], false);
  assert.match(random.issues.join("\n"), /遊びの物差し（腕を競う）の「運で決まらない」が足りない/);
  const luck = await measurePlay(LUCK_TOOL, { fonts: false }, { kind: "luck", mix: [], runs: [{ name: "1回引く", steps: [click("引く") as never] }] });
  assert.equal(byKey(luck.checks).vary, true);
  assert.equal(byKey(luck.checks).wait, true);
  const silent = await measurePlay(`<button>押す</button>`, { fonts: false }, { kind: "luck", mix: [], runs: [{ name: "押す", steps: [click("押す") as never] }] });
  assert.equal(byKey(silent.checks).result, false);
  // ツールは囲い（sandbox）の中で動き、測る側の記録に触れない・外へ通信できない（PR #552 の ai-review の指摘）
  const sneaky = `<button>押す</button><p id="o"></p><script>document.querySelector("button").onclick=function(){var o=document.getElementById("o");
try{parent.__m.push({k:"score",d:{v:999},at:Date.now()});o.textContent+="入れた"}catch(e){o.textContent+="触れない"}
fetch("https://example.com/").then(function(){o.textContent+="通信できた"},function(){o.textContent+="通信できない"})}</script>`;
  const r = await playOnce(sneaky, { fonts: false }, [click("押す") as never], 1, { index: 0, name: "押す" });
  assert.equal(r.result, null, "測る側の記録に偽の数を入れられない");
  // 実時間で打ち切る（止めた時計を待ち続けるツールでも返る）
  // 押したあとのタイマーで固まる（時計を進める呼び出しが返らない）
  const hang = `<button>押す</button><script>document.querySelector("button").onclick=function(){setTimeout(function(){for(;;){}},100)}</script>`;
  const h = await playOnce(hang, { fonts: false }, [click("押す") as never], 1, { index: 0, name: "押す", realMs: 8000 });
  assert.match(h.error ?? "", /時間内に終わらなかった（実時間8秒）/);
  // 操作の途中で1回の期限が来ても、それまでに受け取った数は残す。ツールの枠から測る側の控えを偽っても入らない（PR #554 の ai-review の「あとで直す」）
  const partial = `<button>準備</button><button>本番</button><script>var b=document.querySelectorAll("button");
b[0].onclick=function(){try{window.__labRec&&window.__labRec({k:"score",d:{v:999},at:0})}catch(e){};window.labScore(1)};
b[1].onclick=function(){setTimeout(function(){for(;;){}},100)}</script>`;
  const pt = await playOnce(partial, { fonts: false }, [click("準備") as never, click("本番") as never], 1, { index: 0, name: "途中で固まる", realMs: 8000 });
  assert.match(pt.error ?? "", /時間内に終わらなかった/);
  assert.deepEqual(pt.scores.map((x) => x.v), [1]);
  assert.equal(pt.result, null);
  // 台本を最後まで遊べなかった回は、途中の数を結果にしない（PR #552 の ai-review の指摘）
  const early = `<button>押す</button><script>document.querySelector("button").onclick=function(){window.labScore(5)}</script>`;
  const e = await playOnce(early, { fonts: false }, [click("押す") as never, click("ない") as never], 1, { index: 0, name: "途中まで" });
  assert.equal(e.scores.length, 1);
  assert.equal(e.result, null);
  assert.match(e.error ?? "", /「ない」が見つかりませんでした/);
  // 結果の一文は、結果の数より後に出たものだけを数える（結果の前の案内文は数えない）
  const before = `<button>答える</button><script>document.querySelector("button").onclick=function(){window.labShare("答えてね");window.labScore(null,{item:"猫"})}</script>`;
  const after = before.replace(`window.labShare("答えてね");window.labScore(null,{item:"猫"})`, `window.labScore(null,{item:"猫"});window.labShare("あなたは猫タイプ")`);
  assert.equal((await playOnce(before, { fonts: false }, [click("答える") as never], 1, { index: 0, name: "前" })).shared, false);
  assert.equal((await playOnce(after, { fonts: false }, [click("答える") as never], 1, { index: 0, name: "後" })).shared, true);
  // 診断は、結果のあと少し遅れて出る一文も待つ（台本の終わりに wait がなくても。PR #552 の ai-review の指摘）
  const later = `<button>答える</button><script>document.querySelector("button").onclick=function(){window.labScore(null,{item:"猫"});setTimeout(function(){window.labShare("あなたは猫タイプ")},1200)}</script>`;
  assert.equal((await playOnce(later, { fonts: false }, [click("答える") as never], 1, { index: 0, name: "遅れて", kind: "guess" })).shared, true);
  // 前の操作の数が、最後の操作と同じ時刻に届いても、結果にしない（PR #552 の ai-review の指摘）
  const prev = `<button>準備</button><button>本番</button><script>document.querySelectorAll("button")[0].onclick=function(){setTimeout(function(){window.labScore(1)},250)}</script>`;
  assert.equal((await playOnce(prev, { fonts: false }, [click("準備") as never, click("本番") as never], 1, { index: 0, name: "前の数" })).result, null);
  // WebRTC は測る間は使えない（PR #552 の ai-review の指摘）
  const rtc = `<button>押す</button><script>document.querySelector("button").onclick=function(){window.labScore(null,{item:typeof RTCPeerConnection})}</script>`;
  assert.equal((await playOnce(rtc, { fonts: false }, [click("押す") as never], 1, { index: 0, name: "rtc" })).result?.item, "undefined");
  // なぞっている途中で決まった結果も、結果にする（ドラッグは押してから離すまでで1つの操作。PR #552 の ai-review の指摘）
  const swipe = `<div id="pad" style="width:300px;height:300px;background:#eee;touch-action:none"></div><script>var done=false;var p=document.getElementById("pad");
p.onpointermove=function(e){if(!done&&e.buttons&&e.offsetX>200){done=true;window.labScore(42)}}</script>`;
  const sw = await playOnce(swipe, { fonts: false }, [{ do: "drag", target: "#pad", dx: 0.8, dy: 0, from: [0.1, 0.5] } as never], 1, { index: 0, name: "なぞる" });
  assert.equal(sw.result?.v, 42);
  assert.equal(sw.waitMs, 0);
  // 実時間の期限は、ブラウザを開くところからかかる（ごく短い期限なら、すぐに返る）
  const t0 = Date.now();
  const quick = await playOnce(SKILL_TOOL, { fonts: false }, [click("投げる") as never], 1, { index: 0, name: "短い期限", realMs: 50 });
  assert.match(quick.error ?? "", /時間内に終わらなかった/);
  assert.ok(Date.now() - t0 < 3000);
});

test("本物の Chromium: 画面の応えは、スクロールや自動で動く分を数えない。操作の途中で止まっても数は残す", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  const opt = { index: 0, name: "押す", watchResponse: true };
  // 画面の外の、押しても何も起きないボタン（押すために動かすスクロールだけでは、応えにしない。PR #552 の ai-review の指摘）
  const far = `<div style="height:1600px;background:linear-gradient(#f00,#00f)"></div><button>押す</button>`;
  const f = await playOnce(far, { fonts: false }, [click("押す") as never], 1, opt);
  assert.ok(f.responds.length === 1 && f.responds[0] < 0.004, `スクロールだけ: ${f.responds}`);
  // 自動で点滅する所がある画面で、押しても何も起きないボタン（自動で動く分を引く）と、押すと大きな箱が出るボタン
  const blink = (onclick: string) => `<div id="b" style="width:375px;height:200px;background:#000"></div><div id="x" style="width:300px;height:300px;display:none;background:#e33"></div><button>押す</button>
<script>setInterval(function(){var b=document.getElementById("b");b.style.background=b.style.background==="rgb(255, 255, 255)"?"rgb(0, 0, 0)":"rgb(255, 255, 255)"},50);document.querySelector("button").onclick=function(){${onclick}}</script>`;
  const idle = await playOnce(blink(""), { fonts: false }, [click("押す") as never], 1, opt);
  assert.ok(idle.responds.length === 1 && idle.responds[0] < 0.004, `自動で動く分だけ: ${idle.responds}`);
  const real = await playOnce(blink(`document.getElementById("x").style.display="block"`), { fonts: false }, [click("押す") as never], 1, opt);
  assert.ok(real.responds[0] >= 0.004, `押すと箱が出る: ${real.responds}`);
  // 押せないボタンで止まった回も、それまでに受け取った数は記録に残す（結果にはしない。PR #552 の ai-review の指摘）
  const stuck = `<button>準備</button><button disabled>本番</button><script>document.querySelector("button").onclick=function(){window.labScore(7)}</script>`;
  const st = await playOnce(stuck, { fonts: false }, [click("準備") as never, click("本番") as never], 1, { index: 0, name: "途中" });
  assert.ok(st.error, "止まったことは残る");
  assert.deepEqual(st.scores.map((x) => x.v), [7]);
  assert.equal(st.result, null);
});

test("本物の Chromium: 同じ画面のまま続けて3回遊ばせ、回ごとに条件（round）が変わるかを見る（12/26 に運営者が決めた）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  // 1回目だけ「はじめる」がある・回ごとに風が変わるツール / 毎回同じ風のツール（2回目からは「もう一回」→ 遊ぶ）
  const tool = (vary: boolean) => `<button id="go">はじめる</button><div id="g" style="display:none"><button>強く</button><button>弱く</button><button>投げる</button><button>もう一回</button></div><script>
var p=0,k=0,winds=["弱い","強い","逆"];var b=document.querySelectorAll("#g button");
document.getElementById("go").onclick=function(){this.remove();document.getElementById("g").style.display="block"};
b[0].onclick=function(){p=3};b[1].onclick=function(){p=1};
b[2].onclick=function(){var v=p*10+3;setTimeout(function(){window.labScore(v,{round:"風: "+winds[${vary ? "k%3" : "0"}]})},400)};
b[3].onclick=function(){p=0;k++};</script>`;
  const S: MeasureScript = { kind: "skill", mix: [], runs: [{ name: "上手", steps: [click("はじめる"), click("強く"), click("投げる")] as never }, { name: "雑", steps: [click("はじめる"), click("弱く"), click("投げる")] as never }, { name: "失敗", steps: [click("はじめる"), click("投げる")] as never }], again: [click("もう一回"), click("強く"), click("投げる")] as never };
  const vary = await measurePlay(tool(true), { fonts: false }, S);
  const rr = vary.runs.find((r) => r.repeat)!;
  assert.deepEqual(rr.rounds!.results.map((x) => x?.round), ["風: 弱い", "風: 強い", "風: 逆"], "2回目からは again で遊ぶので、1回目だけの「はじめる」で止まらない");
  assert.equal(byKey(vary.checks).repeat, true);
  assert.deepEqual(vary.runs.filter((r) => !r.repeat).map((r) => r.result?.v), [33, 13, 3, 33], "続けて遊ぶ回は別の画面で遊ぶので、ほかの回に影響しない");
  const mono = await measurePlay(tool(false), { fonts: false }, S);
  assert.equal(byKey(mono.checks).repeat, false);
  assert.match(mono.issues.join("\n"), /「回ごとに変わる」が足りない: 同じ遊び方（上手）で続けて3回遊んだ。前の回から条件が変わったのは2回のうち0回/);
  // 「もう一回」がない・押せない（無効）ツールは、続けて遊べなかったとして×。ほかの項目には混ざらない（PR #556 の ai-review の指摘）
  const noAgain = await measurePlay(tool(true).replace("<button>もう一回</button>", ""), { fonts: false }, S);
  assert.equal(byKey(noAgain.checks).repeat, false);
  assert.match(noAgain.checks.find((c) => c.key === "repeat")!.detail, /続けて3回遊べなかった（結果が来たのは1回。2回目（again の手順）で、「もう一回」が見つかりませんでした）/);
  const disabled = await measurePlay(tool(true).replace("<button>もう一回</button>", "<button disabled>もう一回</button>"), { fonts: false }, S);
  assert.deepEqual([byKey(disabled.checks).result, byKey(disabled.checks).repeat], [true, false]);
});

test("本物の Chromium: 結果の少しあとに押せるようになる「もう1本」も、ゲームの時計を進めながら待って押す（提案箱 #325）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  // 結果を出してから700ms後に「もう1本」を押せるようにするツール（#126 の第2版の作り）。押せる前は無効
  const tool = `<button>強く</button><button>弱く</button><button>投げる</button><button id="again" disabled>もう1本</button><script>
var p=0,k=0,winds=["弱い","強い","逆"];var b=document.querySelectorAll("button");
b[0].onclick=function(){p=3};b[1].onclick=function(){p=1};
b[2].onclick=function(){var v=p*10+3;setTimeout(function(){window.labScore(v,{round:"風: "+winds[k%3]});setTimeout(function(){b[3].disabled=false},700)},400)};
b[3].onclick=function(){this.disabled=true;p=0;k++};</script>`;
  const S: MeasureScript = { kind: "skill", mix: [], runs: [{ name: "上手", steps: [click("強く"), click("投げる")] as never }, { name: "雑", steps: [click("弱く"), click("投げる")] as never }, { name: "失敗", steps: [click("投げる")] as never }], again: [click("もう1本"), click("強く"), click("投げる")] as never };
  const r = await measurePlay(tool, { fonts: false }, S);
  const rr = r.runs.find((x) => x.repeat)!;
  assert.equal(rr.error, undefined);
  assert.deepEqual(rr.rounds!.results.map((x) => x?.round), ["風: 弱い", "風: 強い", "風: 逆"], "続けて3回遊べる");
  assert.equal(byKey(r.checks).repeat, true);
});

test("本物の Chromium: 入れる欄がゲームのタイマーでいったん消えて作り直されても、時計を進めながら待って入れる（PR #612 の ai-review の指摘）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  // 無効な入力欄を、見つけて待ち始めたあと（ゲームの時間で1500ms後）に取り除き、2500ms後に書き込める欄として作り直すツール
  const tool = `<div id="box"><input placeholder="名前" disabled></div><button>送る</button><script>
var box=document.getElementById("box");
setTimeout(function(){box.innerHTML=""},1500);
setTimeout(function(){box.innerHTML='<input placeholder="名前">'},2500);
document.querySelector("button").onclick=function(){window.labScore(null,{item:box.querySelector("input").value})};</script>`;
  const t0 = Date.now();
  const r = await playOnce(tool, { fonts: false }, [{ do: "fill", target: "名前", value: "ねこ" } as never, click("送る") as never], 1, { index: 0, name: "作り直し", realMs: 20_000 });
  assert.equal(r.error, undefined);
  assert.equal(r.result?.item, "ねこ");
  assert.ok(Date.now() - t0 < 15_000, "1回ごとの確かめで実時間を待ち続けない");
});

test("ブラウザを閉じ終えるのが期限を過ぎたら、その回は「時間内に終わらなかった」。集めた数は残す（PR #552・#554 の ai-review の指摘）", async (t) => {
  const fake = { newContext: async () => { throw new Error("試しの失敗"); }, close: () => new Promise(() => undefined) };
  const t0 = Date.now();
  const r = await playOnce("<p>x</p>", { fonts: false }, [click("押す") as never], 1, { index: 0, name: "閉じない", realMs: 400, launch: (async () => fake) as never });
  assert.match(r.error ?? "", /時間内に終わらなかった（実時間0秒。ブラウザを閉じ終えなかった）/);
  assert.ok(Date.now() - t0 < 2000);
  // 本物のブラウザで遊び終えて数を集めたあと、閉じるのだけが遅い
  const probe = await launch();
  if (typeof probe === "string") return t.skip(probe);
  await probe.close();
  const slowClose = async () => {
    const b = await launch();
    if (typeof b === "string") return b;
    const real = b.close.bind(b);
    b.close = () => { setTimeout(() => void real().catch(() => undefined), 3000); return new Promise<void>(() => undefined); };
    return b;
  };
  const tool = `<button>押す</button><script>document.querySelector("button").onclick=function(){window.labScore(5)}</script>`;
  const late = await playOnce(tool, { fonts: false }, [click("押す") as never], 1, { index: 0, name: "閉じが遅い", realMs: 15_000, launch: slowClose as never });
  assert.match(late.error ?? "", /ブラウザを閉じ終えなかった/);
  assert.deepEqual(late.scores.map((x) => x.v), [5]);
  assert.equal(late.result, null);
  // 閉じるのに失敗した回も、閉じたことを確かめられないので結果にしない（数は残す。PR #554 の ai-review の「あとで直す」）
  // 1回目の close は閉じずに失敗する。実装が閉じ直す（2回目の close）ことも確かめる（PR #557 の ai-review の指摘）
  let closeCalls = 0;
  const failClose = async () => {
    const b = await launch();
    if (typeof b === "string") return b;
    const real = b.close.bind(b);
    b.close = () => { closeCalls++; return closeCalls === 1 ? Promise.reject(new Error("閉じられない")) : real(); };
    return b;
  };
  const failed = await playOnce(tool, { fonts: false }, [click("押す") as never], 1, { index: 0, name: "閉じられない", realMs: 15_000, launch: failClose as never });
  assert.match(failed.error ?? "", /ブラウザを閉じられなかった/);
  assert.ok(closeCalls >= 2, `閉じ直している: ${closeCalls}`);
  assert.deepEqual(failed.scores.map((x) => x.v), [5]);
  assert.equal(failed.result, null);
});

const addSpread = (html: string) => {
  const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html, shareText: "x" } });
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version) VALUES ('投げ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, 1)").run(lp).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
  return id;
};

test("版を測って残す: 測る用の台本がない「広がる」のゲームは、測れなかったことを直しにする。台本はツールのコードごとに持つ", async () => {
  const id = addSpread(SKILL_TOOL);
  const missing = await measureVersion(id, 1);
  assert.match(missing[0], /測る用の台本（lab-measure）がない/);
  assert.equal((versionMeasure(id, 1) as { missing?: boolean }).missing, true);
  const undo = saveMeasureScript(id, SKILL_TOOL, SKILL_AGAIN);
  assert.deepEqual(measureScriptOf(id, SKILL_TOOL), SKILL_AGAIN);
  assert.equal(measureScriptOf(id, SKILL_TOOL + " "), null, "コードが違えば別の台本");
  const fake = async (_h: string, _e: unknown, _s: unknown, seed: number, o: { index: number; name: string; rounds?: unknown }) => run(o.index, seed, sc(o.index === 2 ? 3 : 30 - o.index * 10, { fail: o.index === 2 }), o.rounds ? { repeat: true, rounds: { results: ["弱", "強", "逆"].map((w) => sc(30, { round: `風: ${w}` })) } } : {});
  assert.deepEqual(await measureVersion(id, 1, { play: fake as never }), []);
  const saved = versionMeasure(id, 1)!;
  assert.ok(!saved.missing && saved.checks.every((c) => c.ok));
  undo();
  assert.equal(measureScriptOf(id, SKILL_TOOL), null);
  // 取り込み: lab-measure は取り出して、公開するツールからは除く
  const tag = takeMeasureScript(`${SKILL_TOOL}<script type="application/json" id="lab-measure">${JSON.stringify({ kind: "skill", runs: SKILL.runs })}</script>`);
  assert.equal(tag.html.trim(), SKILL_TOOL);
  assert.ok(typeof parseMeasureScript(JSON.parse(tag.json!)) !== "string");
});

test("作る側への決まりと遊びの芯: 「広がる」のツールの依頼文に物差しを渡し、遊びの芯は型ごとに書き分ける。ツールの枠には labScore がある", () => {
  const id = addSpread(SKILL_TOOL);
  const text = devRequestText(id, "## 一言で\n投げる", null, true);
  assert.ok(text.includes(`## 遊びの物差し（「広がる」のゲームは必ず添える）\n${MEASURE_RULE}`));
  assert.match(MEASURE_RULE, /window\.labScore\(数, \{ fail, unit, item, rare, better, round \}\)/);
  assert.match(MEASURE_RULE, /id="lab-measure"/);
  assert.match(PLAY_CORE_DESIGN, /遊びの型: 主な型（混ざっている型）/);
  assert.match(PLAY_CORE_DESIGN, /運試し: 運を試すのが楽しさ/);
  assert.match(PLAY_CORE_DESIGN, /診断・当てる: 答えで結果が変わる/);
  assert.match(PLAY_CORE_DESIGN, /混ざっているから面白いものもある/);
  assert.match(wrapToolHtml("<p>x</p>"), /window\.labScore=function/);
});

test("直し: 物差しで足りない所は、見た目の直しと一緒に1回だけルーティンに返す（遊びの中身を直してよい）", async () => {
  const names = ["CLAUDE_TOOL_ROUTINE_FIRE_URL", "CLAUDE_TOOL_ROUTINE_TOKEN", "LAB_TOOL_TOKEN"], keep = names.map((n) => process.env[n]), s = getSettings();
  Object.assign(process.env, { CLAUDE_TOOL_ROUTINE_FIRE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire", CLAUDE_TOOL_ROUTINE_TOKEN: "t", LAB_TOOL_TOKEN: "x".repeat(40) });
  saveSettings({ toolRoutineFixHeld: true, killSwitch: false });
  try {
    const id = addSpread(SKILL_TOOL);
    assert.equal(lookToRoutine(id, [], ["遊びの物差し（腕を競う）の「運で決まらない」が足りない: …"]), true);
    const row = db().prepare("SELECT proposal, payload FROM approvals WHERE project_id = ? AND kind = 'dev'").get(id) as { proposal: string; payload: string };
    assert.match(row.proposal, /ツールの遊びを、公開の前によくする/);
    const ins = (JSON.parse(row.payload) as { instruction: string }).instruction;
    assert.match(ins, /遊びの物差しの直し（.*遊びの中身・ルール・結果の出し方を直してよい/);
    assert.doesNotMatch(ins, /遊びの中身・ルール・操作を変えず/);
    // 見た目と遊びの両方を返すときは、物差しの直しに要る変更だけを例外として認めると書く（PR #552 の ai-review の指摘）
    const id2 = addSpread(SKILL_TOOL);
    assert.equal(lookToRoutine(id2, ["場面が小さい"], ["遊びの物差し（腕を競う）の「失敗が起きる」が足りない: …"]), true);
    const ins2 = (JSON.parse((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev'").get(id2) as { payload: string }).payload) as { instruction: string }).instruction;
    assert.match(ins2, /1\. 場面が小さい[\s\S]*遊びの物差しの直し[\s\S]*遊びの物差しの直しに要る変更だけは、遊びの中身・ルールを変えてかまいません/);
  } finally {
    names.forEach((n, i) => { if (keep[i] === undefined) delete process.env[n]; else process.env[n] = keep[i]; });
    saveSettings({ toolRoutineFixHeld: s.toolRoutineFixHeld, killSwitch: s.killSwitch });
  }
});
