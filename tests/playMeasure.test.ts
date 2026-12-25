import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { launch } from "../src/lib/freePage";
import { PLAY_CORE_DESIGN, devRequestText } from "../src/lib/loop";
import { MEASURE_RULE, judgeMeasure, measurePlan, measurePlay, measureScriptOf, measureVersion, parseMeasureScript, saveMeasureScript, versionMeasure, type MeasureScript, type RunResult, type Score } from "../src/lib/playMeasure";
import { lookToRoutine } from "../src/lib/toolRoutine";
import { takeMeasureScript } from "../lp-site/src/lp/htmlDom";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";

// 遊びの物差し（12/26 に運営者と決めた。docs/design-play-measure.md）

const click = (target: string) => ({ do: "click", target });
const SKILL: MeasureScript = { kind: "skill", mix: [], runs: [{ name: "上手", steps: [click("強く") as never, click("投げる") as never] }, { name: "雑", steps: [click("弱く") as never, click("投げる") as never] }, { name: "失敗", steps: [click("投げる") as never] }] };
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
});

test("合否（腕を競う）: 遊び方で分かれる・乱数で変わらない・失敗が起きる・待たせない", () => {
  const good = judgeMeasure(SKILL, [run(0, 1, sc(90)), run(1, 1, sc(60)), run(2, 1, sc(10, { fail: true })), run(0, 2, sc(90))]);
  assert.deepEqual(byKey(good), { result: true, wait: true, skill: true, "luck-free": true, fail: true });
  // 乱数で結果が変わる（運で決まる）・全部同じ（腕で変わらない）・失敗が起きない
  const luck = judgeMeasure(SKILL, [run(0, 1, sc(90)), run(1, 1, sc(90)), run(2, 1, sc(89)), run(0, 2, sc(40))]);
  assert.deepEqual([byKey(luck).skill, byKey(luck)["luck-free"], byKey(luck).fail], [false, false, false]);
  // 結果が来ない・遅い
  const none = judgeMeasure(SKILL, [run(0, 1, null, { error: "「投げる」が見つかりませんでした" }), run(1, 1, sc(1), { waitMs: 9000 }), run(2, 1, sc(2)), run(0, 2, null)]);
  assert.equal(byKey(none).result, false);
  assert.match(none[0].detail, /2回、結果の数（labScore）が来なかった（r0: 「投げる」が見つかりませんでした）/);
  assert.equal(byKey(none).wait, false);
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
  const G: MeasureScript = { ...SKILL, kind: "guess" };
  const guess = judgeMeasure(G, [run(0, 1, sc(null, { item: "猫タイプ" }), { shared: true }), run(1, 1, sc(null, { item: "犬タイプ" })), run(2, 1, sc(null, { item: "猫タイプ" })), run(0, 2, sc(null, { item: "猫タイプ" }))]);
  assert.deepEqual(byKey(guess), { result: true, wait: true, vary: true, share: true });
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
  assert.deepEqual(byKey(good.checks), { result: true, wait: true, skill: true, "luck-free": true, fail: true });
  assert.ok(good.runs.every((r) => r.waitMs !== null && r.waitMs >= 500 && r.waitMs <= 1200), "時計を止めて進めるので、待ちは決めた時間どおり");
  assert.deepEqual(good.issues, []);
  const random = await measurePlay(RANDOM_SKILL, { fonts: false }, SKILL);
  assert.equal(byKey(random.checks)["luck-free"], false);
  assert.match(random.issues.join("\n"), /遊びの物差し（腕を競う）の「運で決まらない」が足りない/);
  const luck = await measurePlay(LUCK_TOOL, { fonts: false }, { kind: "luck", mix: [], runs: [{ name: "1回引く", steps: [click("引く") as never] }] });
  assert.equal(byKey(luck.checks).vary, true);
  assert.equal(byKey(luck.checks).wait, true);
  const silent = await measurePlay(`<button>押す</button>`, { fonts: false }, { kind: "luck", mix: [], runs: [{ name: "押す", steps: [click("押す") as never] }] });
  assert.equal(byKey(silent.checks).result, false);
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
  const undo = saveMeasureScript(id, SKILL_TOOL, SKILL);
  assert.deepEqual(measureScriptOf(id, SKILL_TOOL), SKILL);
  assert.equal(measureScriptOf(id, SKILL_TOOL + " "), null, "コードが違えば別の台本");
  const fake = async (_h: string, _e: unknown, _s: unknown, seed: number, o: { index: number; name: string }) => run(o.index, seed, sc(o.index === 2 ? 3 : 30 - o.index * 10, { fail: o.index === 2 }));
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
  assert.match(MEASURE_RULE, /window\.labScore\(数, \{ fail, unit, item, rare, better \}\)/);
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
  } finally {
    names.forEach((n, i) => { if (keep[i] === undefined) delete process.env[n]; else process.env[n] = keep[i]; });
    saveSettings({ toolRoutineFixHeld: s.toolRoutineFixHeld, killSwitch: s.killSwitch });
  }
});
