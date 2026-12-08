import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { launch } from "../src/lib/freePage";
import { checkLook, lookGaps, lookGuide, parseLook, placeOfProject, type Look, type LookDeps } from "../src/lib/lookCheck";
import { getProject } from "../src/lib/loop";
import { playFrames, savePlayScript } from "../src/lib/playVideo";
import { heldToRoutine, lookReturned, lookToRoutine } from "../src/lib/toolRoutine";
import type { Lp } from "../lp-site/src/lp/content";

// 「広がる」のツールの見た目の目安と、公開前の確かめ（12/8 に運営者が決めた）

const HTML = `<button>割る</button><p id="o"></p><script>document.querySelector("button").onclick=function(){document.getElementById("o").textContent="金"}</script>`;
const addTool = (place: string | null = "look", extra: { aim?: string; tags?: string } = {}) => {
  const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: HTML, shareText: "x" } });
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, fun_place, fun_tags, lp, lp_version) VALUES ('石割り', 't', 'p', '石を割る', 'h', 'r', 'lp', 'claude', 'tool', ?, ?, ?, ?, 1)").run(extra.aim ?? "spread", place, extra.tags ?? null, lp).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
  return id;
};
const P = (id: number) => getProject(id)!;
const L = (o: Partial<Look> = {}): Look => ({ polish: "high", staging: true, card: true, result: true, note: "", fix: [], ...o });
const devs = (id: number) => (db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' ORDER BY id").all(id) as { payload: string }[]).map((r) => JSON.parse(r.payload) as { instruction: string; heldFix?: boolean; lookFix?: boolean });

test("置き場: アイデアのときに割り当てたものを先に使い、なければあとで付けた印を使う", () => {
  assert.equal(placeOfProject(P(addTool("content", { tags: '{"fun":"look"}' }))), "content");
  assert.equal(placeOfProject(P(addTool(null, { tags: '{"fun":"words"}' }))), "words");
  assert.equal(placeOfProject(P(addTool(null))), null);
  assert.equal(placeOfProject({ fun_place: null, fun_tags: "こわれた" }), null);
});

test("目安の文: 「広がる」のツールだけに渡し、見た目の求め方は置き場で変える。演出と結果のカードは、どれにも求める", () => {
  const look = lookGuide(P(addTool("look"))), content = lookGuide(P(addTool("content"))), none = lookGuide(P(addTool(null)));
  assert.match(look, /見た目: 質感・陰影・光・動きまで作り込む/);
  assert.match(content, /見た目: 見た目は、整っていて読みやすければ十分/);
  assert.match(none, /見た目・動き・手ざわりそのものなら、質感.*役に立つことなら、見た目は/);
  for (const g of [look, content, none]) { assert.match(g, /結果が出る瞬間に、短い演出/); assert.match(g, /そのまま人に見せられる1枚/); assert.match(g, /入れれば伸びるとは限らない/); }
  assert.equal(lookGuide(P(addTool("look", { aim: "useful" }))), "");
});

test("足りない所: 見る・触るは「高」、ほかは「簡素」でないこと。中身は結果のカード。演出だけでは返さない", () => {
  assert.deepEqual(lookGaps("look", L()), []);
  assert.deepEqual(lookGaps("look", L({ staging: false, card: false })), [], "演出・カードだけでは返さない");
  const mid = lookGaps("look", L({ polish: "mid", staging: false, note: "平らな絵", fix: ["影を付ける"] }));
  assert.equal(mid.length, 3);
  assert.match(mid[0], /作り込みは「ふつう」だった（平らな絵）。.*質感・陰影・光/);
  assert.match(mid[1], /演出が見えなかった/);
  assert.match(mid[2], /直し方の案（合うものだけ使う）: 影を付ける/);
  for (const p of ["content", "words", "useful", null] as const) assert.deepEqual(lookGaps(p, L({ polish: "mid" })), [], String(p));
  assert.match(lookGaps("words", L({ polish: "low" }))[0], /「簡素」だった.*配色・余白・絵を整える/);
  assert.match(lookGaps("content", L({ polish: "mid", card: false }))[0], /1枚のカードになっていない/);
  assert.deepEqual(lookGaps("content", L({ card: false, result: false, staging: false })), [], "結果が映っていなければ、カードは分からない");
});

test("AI の答え: 決めた形だけを読む", () => {
  assert.deepEqual(parseLook('```json\n{"polish":"mid","staging":false,"card":true,"result":true,"note":"n","fix":["a","",1,"b","c","d"]}\n```'), { polish: "mid", staging: false, card: true, result: true, note: "n", fix: ["a", "b", "c"] });
  for (const bad of ["", "{", '{"polish":"unknown","staging":false,"card":true,"result":true}', '{"polish":"mid","staging":"no","card":true,"result":true}']) assert.equal(parseLook(bad), null, bad);
});

const withKeys = async (fn: () => Promise<void> | void) => {
  const names = ["ANTHROPIC_API_KEY", "CLAUDE_TOOL_ROUTINE_FIRE_URL", "CLAUDE_TOOL_ROUTINE_TOKEN", "LAB_TOOL_TOKEN"], keep = names.map((n) => process.env[n]), s = getSettings();
  Object.assign(process.env, { ANTHROPIC_API_KEY: "test", CLAUDE_TOOL_ROUTINE_FIRE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire", CLAUDE_TOOL_ROUTINE_TOKEN: "t", LAB_TOOL_TOKEN: "x".repeat(40) });
  saveSettings({ toolRoutineFixHeld: true, killSwitch: false });
  try { await fn(); } finally {
    names.forEach((n, i) => { if (keep[i] === undefined) delete process.env[n]; else process.env[n] = keep[i]; });
    saveSettings({ toolRoutineFixHeld: s.toolRoutineFixHeld, killSwitch: s.killSwitch });
  }
};

test("確かめ: 足りない所を返して版に残す。答えを読めなければ1回だけ聞き直し、確かめられなければ空を返す（公開を止めない）", () => withKeys(async () => {
  const id = addTool("look");
  const run = (answers: string[], images: LookDeps["images"] = async () => [Buffer.from([0xff, 0xd8])]) => { let n = 0; return checkLook(P(id), 1, { images, call: (async () => answers[n++] ?? "") as unknown as LookDeps["call"] }).then((gaps) => ({ gaps, n })); };
  const last = () => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").get(id) as { message: string }).message;
  const mid = '{"polish":"mid","staging":false,"card":true,"result":true,"note":"平ら","fix":[]}';
  const r = await run(["読めない", mid]);
  assert.deepEqual([r.n, r.gaps.length], [2, 2]);
  const saved = JSON.parse((db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").get(id) as { look: string }).look) as { polish: string; gaps: string[] };
  assert.deepEqual([saved.polish, saved.gaps], ["mid", r.gaps]);
  assert.match(last(), /ふつう・結果の演出は見えない・結果のカードあり（平ら）。目安に足りない所があります/);
  assert.deepEqual(await run(["x", "y", mid]), { gaps: [], n: 2 });
  assert.match(last(), /確かめられませんでした（公開は止めません）/);
  assert.deepEqual(await run([mid], async () => []), { gaps: [], n: 0 }, "画面がない");
  assert.deepEqual(await run([mid], async () => { throw new Error("録画の失敗"); }), { gaps: [], n: 0 });
  delete process.env.ANTHROPIC_API_KEY;
  assert.deepEqual(await run([mid]), { gaps: [], n: 0 });
}));

test("直し: 見た目だけのときは1回だけルーティンに返す。チェックの指摘もあるときは一緒に返し、見た目の直しは2度返さない", () => withKeys(() => {
  const close = (id: number) => db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ?").run(id);
  const a = addTool();
  assert.equal(lookToRoutine(a, []), false, "足りない所がない");
  assert.equal(lookToRoutine(a, ["見た目: 平ら"]), true);
  assert.match(devs(a)[0].instruction, /遊びの中身・ルール・操作は変えず.*\n1\. 見た目: 平ら/);
  assert.deepEqual([devs(a)[0].lookFix, devs(a)[0].heldFix], [true, undefined]);
  close(a);
  assert.equal(lookReturned(a), true);
  assert.equal(lookToRoutine(a, ["見た目: 平ら"]), false, "2度目は返さず、公開に進む");
  // 見た目の直しのあとにチェックで止まっても、いつもどおり直してもらえる（見た目の指摘はもう入れない）
  assert.equal(heldToRoutine(a, ["押せない"], ["見た目: 平ら"]), true);
  assert.doesNotMatch(devs(a)[1].instruction, /見た目: 平ら/);
  assert.equal(devs(a)[1].lookFix, undefined);
  const b = addTool();
  assert.equal(heldToRoutine(b, ["押せない"], ["見た目: 平ら"]), true);
  assert.match(devs(b)[0].instruction, /1\. 押せない\n2\. 見た目: 平ら/);
  assert.deepEqual([devs(b)[0].heldFix, devs(b)[0].lookFix], [true, true]);
  close(b);
  assert.equal(lookToRoutine(b, ["見た目: 平ら"]), false);
  const c = addTool();
  saveSettings({ killSwitch: true });
  assert.equal(lookToRoutine(c, ["見た目: 平ら"]), false, "返せないときは、公開に進む");
}));

test("遊んでいる画面のコマ: 作った人の台本で録画し、1秒に1枚、ツールの枠だけを切り出す。台本がなければ撮らない", async (t) => {
  const id = addTool();
  const lp = JSON.parse(P(id).lp!) as Lp;
  assert.equal(await playFrames(P(id), lp), null);
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  await browser.close();
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がない");
  savePlayScript(id, HTML, { steps: [{ do: "click", target: "割る" }, { do: "wait", ms: 1500 }] });
  const frames = (await playFrames(P(id), lp))!;
  assert.ok(frames.length >= 4 && frames.length <= 16, `${frames.length}枚`);
  const size = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "-f", "image2pipe", "-i", "-"], { input: frames[0], encoding: "utf8" });
  if (size.status === 0) assert.equal(size.stdout.trim(), "360,510");
  savePlayScript(id, HTML, { steps: [{ do: "click", target: "ないボタン" }] });
  // 画面が一度も変わらないと、録画が「画面を撮れませんでした」で失敗することがある。どちらでも、呼ぶ側（lookCheck.ts）は自動テストの写真を使う
  assert.equal(await playFrames(P(id), lp).catch((e: Error) => { assert.match(e.message, /画面を撮れませんでした/); return null; }), null, "1つも操作できなければ使わない");
});
