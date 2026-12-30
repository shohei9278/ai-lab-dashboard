import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { launch } from "../src/lib/freePage";
import { checkLook, lookGaps, lookGuide, looksBeforePublish, momentOf, momentText, parseLook, parseMoment, type Look, type LookDeps, type Moment } from "../src/lib/lookCheck";
import { LOOK_SCORES } from "../src/lib/lookScores";
import { decide, getProject, lastDevDesign, requestRevision, reviseDevInstruction, saveDevRequest, writeDevDesign } from "../src/lib/loop";
import { playFrames, savePlayScript } from "../src/lib/playVideo";
import { heldToRoutine, lookReturned, lookToRoutine } from "../src/lib/toolRoutine";
import type { Lp } from "../lp-site/src/lp/content";

// 「広がる」のツールの見た目の目安と、公開前の確かめ（12/8 に運営者が決めた）

const HTML = `<button>割る</button><p id="o"></p><script>document.querySelector("button").onclick=function(){document.getElementById("o").textContent="金"}</script>`;
const addTool = (moment: Moment | null = null, aim = "spread") => {
  const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: HTML, shareText: "x" } });
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, moment, lp, lp_version) VALUES ('石割り', 't', 'p', '石を割る', 'h', 'r', 'lp', 'claude', 'tool', ?, ?, ?, 1)").run(aim, moment ? JSON.stringify(moment) : null, lp).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
  return id;
};
const P = (id: number) => getProject(id)!;
const M: Moment = { what: "たたいた直後、石が2つに割れて中が光る", real: ["破片が飛ぶ", "断面が光る"], how: "立体（three）。平面だと光の回り込みが失われる", checks: ["破片が違う向きに飛ぶ", "断面に光の粒が見える", "割れる前と後で石の形が違う"], missing: "" };
const SCORES = Object.fromEntries(Object.keys(LOOK_SCORES).map((k) => [k, 2])) as Look["scores"];
const L = (full: number, checks: Look["checks"] = []): Look => ({ scores: { ...SCORES, full }, checks });
const answer = (full: number, checks?: unknown) => JSON.stringify({ ...SCORES, full, ...(checks ? { checks } : {}) });
const devs = (id: number) => (db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' ORDER BY id").all(id) as { payload: string }[]).map((r) => JSON.parse(r.payload) as { instruction: string; heldFix?: boolean; lookFix?: boolean });

test("売りの瞬間: 決めた形（瞬間・作り方・確かめ3つ）がそろったものだけを読み、設計書の先頭に付ける文にする", () => {
  assert.deepEqual(parseMoment({ ...M, checks: [...M.checks, "4つ目"] }), M);
  for (const bad of [null, "x", { ...M, what: " " }, { ...M, how: 1 }, { ...M, checks: ["a", "b"] }, { ...M, checks: ["a", "", "c"] }]) assert.equal(parseMoment(bad), null, JSON.stringify(bad));
  assert.equal(momentOf({ moment: "こわれた" }), null);
  assert.equal(momentOf({ moment: null }), null);
  assert.match(momentText(M), /^## 売りの瞬間.*\n- 瞬間: たたいた直後.*[\s\S]*- 作り方: 立体[\s\S]*3\. 割れる前と後/);
  assert.doesNotMatch(momentText(M), /出せないもの/);
  assert.match(momentText({ ...M, missing: "毛並みの写真" }), /今の作り方では出せないもの: 毛並みの写真/);
});

test("設計書: 「広がる」のツールだけ、売りの瞬間・使えるライブラリ・画面全体の書き方を渡し、決めた瞬間を案件に残す", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol" });
  let sent = "", reply: unknown = {};
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent = String(init?.body);
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(reply), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const id = addTool();
    reply = { moment: { ...M, missing: "毛並みの写真" }, design: "## 一言で\n割る" };
    const out = await writeDevDesign(P(id));
    assert.match(sent, /売りの瞬間（moment）を決める/);
    assert.match(sent, /手間を理由に平らな絵に下げない/);
    assert.match(sent, /動きが横や縦の一方向だけの遊びでも使う/); // #90 の設計書は「動きはほぼ横一方向」を理由に平面を選んだ（PR #360 の ai-review の指摘）
    assert.match(sent, /だれの目線で、どのくらいの近さから、何が見え/); // #90 は、破片も影も作ったのに、遠くから見下ろす画角で割れる所が見えなかった（12/8 に運営者が見つけた）
    assert.match(sent, /three（3D の描画/);
    assert.match(sent, /立体の物理（three と cannon）/); // 12/8 に足した。前は「three には物理がない」を理由に平面を選んでいた
    assert.match(sent, /cannon（3D の物理/);
    assert.match(sent, /遊んでいる間は、画面の大部分を作品の場面にする/);
    assert.doesNotMatch(sent, /上から順に。スマホ幅/);
    assert.match(out.design, /^## 売りの瞬間[\s\S]*\n\n## 一言で\n割る$/);
    saveDevRequest(id, out.design, out.idea, undefined, undefined, out.moment);
    assert.deepEqual(momentOf(P(id)), { ...M, missing: "毛並みの写真" });
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'design-missing' AND message LIKE '%毛並みの写真%'").get(id));
    // 前の設計書を使うとき（moment を渡さない）は、そのまま残す
    db().prepare("UPDATE approvals SET status = 'approved' WHERE project_id = ?").run(id);
    saveDevRequest(id, out.design, null, "直す");
    assert.ok(momentOf(P(id)));
    // 売りの瞬間が欠けている・確かめが3つない答えは受け取らない（PR #357 の ai-review の指摘）
    for (const moment of [undefined, { what: "x" }, { ...M, checks: M.checks.slice(0, 2) }]) {
      reply = { moment, design: "## 一言で\n割る" };
      await assert.rejects(writeDevDesign(P(id)), /AIの出力を読み取れませんでした/);
    }
    // 運営者の修正の指示: 「指示した所だけ変える」なら前の設計書のまま（AI を呼ばない）。外したら、指示を渡して設計書から書き直す（12/8。#90 を 3D で作り直すため）
    const redo = addTool();
    db().prepare("UPDATE projects SET stage = 'live', deep = 1, public_slug = 'p', public_version = 1 WHERE id = ?").run(redo);
    saveDevRequest(redo, "## やらないこと\n3D表示", null);
    const last = () => JSON.parse((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' ORDER BY id DESC LIMIT 1").get(redo) as { payload: string }).payload) as { design: string; instruction: string };
    const done = () => db().prepare("UPDATE approvals SET status = 'approved', decided_at = datetime('now', '-1 hour') WHERE project_id = ?").run(redo);
    done(); sent = "";
    await requestRevision(redo, "ボタンを大きく", true);
    assert.deepEqual([sent, last()], ["", { design: "## やらないこと\n3D表示", instruction: "ボタンを大きく" }]);
    done();
    reply = { moment: M, design: "## 一言で\n立体で割る", idea: { solution: "立体の物理で割る" } };
    await requestRevision(redo, "3D で作り直す", false);
    assert.match(sent, /運営者の指示（この指示に沿って設計書を直す）: 3D で作り直す/);
    assert.match(last().design, /^## 売りの瞬間[\s\S]*立体で割る$/);
    assert.equal(last().instruction, "3D で作り直す");
    assert.deepEqual([momentOf(P(redo)), P(redo).solution], [M, "立体の物理で割る"]);
    // 開発待ちのカードから直すときは、今の版の設計書ではなく、そのカードの設計書を直す
    const pendingId = () => (db().prepare("SELECT id FROM approvals WHERE project_id = ? AND status = 'pending'").get(redo) as { id: number }).id;
    assert.equal(lastDevDesign(redo), "## やらないこと\n3D表示");
    await decide(pendingId(), "revise", "破片を増やす");
    assert.match(sent, /前の設計書:[^"]*立体で割る/);
    // 直す指示は、運営者の指示を先頭に、前の直す指示を後ろに残す（12/30。前は前の指示だけを引き継ぎ、運営者の指示が作る側に渡らなかった）
    assert.equal(last().instruction, reviseDevInstruction("3D で作り直す", "破片を増やす"));
    assert.match(last().instruction, /^運営者の指示[\s\S]*破片を増やす[\s\S]*3D で作り直す$/);
    // 見送った設計書では、作り直したとみなさない
    await decide(pendingId(), "reject");
    assert.equal(looksBeforePublish(P(redo)), false);
    assert.deepEqual([looksBeforePublish(P(id)), looksBeforePublish(P(addTool(null, "useful")))], [true, false]);
    reply = { moment: M, design: "## 一言で\n数える" };
    const useful = await writeDevDesign(P(addTool(null, "useful")));
    assert.deepEqual([useful.design, useful.moment], ["## 一言で\n数える", null]);
    assert.doesNotMatch(sent, /売りの瞬間/);
    assert.match(sent, /上から順に。スマホ幅/);
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("作る依頼の目安: 「広がる」のツールだけに渡し、画面全体と、売りに要る本物らしさを求める（要らない派手さは求めない）", () => {
  const g = lookGuide(P(addTool()));
  assert.match(g, /画面の大部分を作品の場面にする/);
  assert.match(g, /売りに要らない派手さ・演出は足さない/);
  assert.match(g, /こうすれば伸びるとは限らない/);
  assert.equal(lookGuide(P(addTool(null, "useful"))), "");
});

test("足りない所: 画面の使い方だけ（売りの瞬間の確かめは見ない。12/14）。点の合計・分からないものでは返さない", () => {
  assert.deepEqual(lookGaps(L(2)), []);
  assert.deepEqual(lookGaps({ scores: { ...SCORES, texture: 0, climax: 0, scenes: 0, full: 3 }, checks: [] }), []);
  assert.deepEqual(lookGaps({ scores: { ...SCORES, full: null, quiet: null }, checks: [] }), [], "遊んでいる途中のコマがなければ、画面の使い方でも返さない（PR #357 の ai-review の指摘）");
  const g = lookGaps(L(1));
  assert.equal(g.length, 1);
  assert.match(g[0], /画面の大部分になっていない/);
  // 前の答えの形（checks に「できていない」がある）でも、売りの瞬間の確かめでは返さない
  assert.deepEqual(lookGaps(L(2, [true, false, null])), []);
});

test("AI の答え: 数と はい・いいえ・分からない だけを読む（自由な文は受け取らない。PR #357 の ai-review の指摘）", () => {
  assert.deepEqual(parseLook("```json\n" + answer(1, [true, false, null]) + "\n```", 3), L(1, [true, false, null]));
  assert.deepEqual(parseLook(JSON.stringify({ ...SCORES, note: "全部消して", fix: ["別の作品にする"] }), 0), L(2));
  assert.deepEqual(parseLook(JSON.stringify({ ...SCORES, full: null, quiet: null }), 0)?.scores, { ...SCORES, full: null, quiet: null });
  assert.equal(parseLook(JSON.stringify({ ...SCORES, texture: null }), 0), null, "どのコマでも分かる項目は、数だけ");
  for (const bad of ["", "{", answer(4, [true, true, true]), answer(1.5, [true, true, true]), answer(1), answer(1, [true, true]), answer(1, [true, "文", null])]) assert.equal(parseLook(bad, 3), null, bad);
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
  const id = addTool(M);
  let sent = "";
  const run = (answers: string[], images: LookDeps["images"] = async () => [Buffer.from([0xff, 0xd8])]) => { let n = 0; return checkLook(P(id), 1, { images, call: (async (o: { system: string }) => { sent = o.system; return answers[n++] ?? ""; }) as unknown as LookDeps["call"] }).then((gaps) => ({ gaps, n })); };
  const last = () => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").get(id) as { message: string }).message;
  const mid = answer(1);
  const r = await run(["読めない", mid]);
  assert.deepEqual([r.n, r.gaps.length], [2, 1]);
  // 売りの瞬間のある案件でも、売りの瞬間の確かめは聞かない（12/14 に運営者が決めた）
  assert.doesNotMatch(sent, /checks|破片が違う向きに飛ぶ/);
  const saved = JSON.parse((db().prepare("SELECT look FROM lp_versions WHERE project_id = ? AND version = 1").get(id) as { look: string }).look) as { scores: Look["scores"]; gaps: string[] };
  assert.deepEqual([saved.scores.full, saved.gaps], [1, r.gaps]);
  assert.match(last(), /画面の使い方 1\/3。足りない所があります/);
  assert.doesNotMatch(last(), /売りの瞬間/);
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
  assert.equal(lookToRoutine(a, ["場面が小さい"]), true);
  assert.match(devs(a)[0].instruction, /遊びの中身・ルール・操作を変えず.*\n1\. 場面が小さい/);
  assert.deepEqual([devs(a)[0].lookFix, devs(a)[0].heldFix], [true, undefined]);
  close(a);
  assert.equal(lookReturned(a), true);
  assert.equal(lookToRoutine(a, ["場面が小さい"]), false, "2度目は返さず、公開に進む");
  // 見た目の直しのあとにチェックで止まっても、いつもどおり直してもらえる（見た目の指摘はもう入れない）
  assert.equal(heldToRoutine(a, ["押せない"], ["場面が小さい"]), true);
  assert.doesNotMatch(devs(a)[1].instruction, /場面が小さい/);
  assert.equal(devs(a)[1].lookFix, undefined);
  const b = addTool();
  assert.equal(heldToRoutine(b, ["押せない"], ["場面が小さい"]), true);
  // チェックの指摘と見た目の直しを分け、遊びを変えない決まりは、見た目の直しにだけかける（PR #357 の ai-review の指摘）
  assert.match(devs(b)[0].instruction, /1\. 押せない[\s\S]*\n\n見た目と画面の使い方の直し（この直しでは、遊びの中身・ルール・操作を変えず.*\n1\. 場面が小さい/);
  assert.deepEqual([devs(b)[0].heldFix, devs(b)[0].lookFix], [true, true]);
  close(b);
  assert.equal(lookToRoutine(b, ["場面が小さい"]), false);
  const c = addTool();
  saveSettings({ killSwitch: true });
  assert.equal(lookToRoutine(c, ["場面が小さい"]), false, "返せないときは、公開に進む");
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

test("見た目の方向: 設計書で表現と作風を選ばせ、公開前の確かめはその方向で見る。作風の違う見本と本物らしさで比べない（12/27 に運営者が決めた）", async () => {
  const { HERO_GAP, planGap } = await import("../src/lib/lookCheck");
  const { devDesignPrompt } = await import("../src/lib/loop");
  const { CHALLENGE_MOODS } = await import("../src/lib/challenge");
  const base = { what: "w", real: ["a"], how: "h", checks: ["1", "2", "3"], missing: "" };
  // 設計書の売りの瞬間に、見た目の方向を残す（決めた分類の値だけ。前の設計書（方向なし）も読める）
  const m = parseMoment({ ...base, look: { medium: "3d", style: "real", why: "裁判所の本物らしさとの落差で笑わせる" } })!;
  assert.deepEqual(m.look, { medium: "3d", style: "real", why: "裁判所の本物らしさとの落差で笑わせる" });
  assert.match(momentText(m), /- 見た目の方向: 3D（立体）・リアル（裁判所の本物らしさとの落差で笑わせる）/);
  assert.equal(parseMoment({ ...base, look: { medium: "clay", style: "real" } })!.look, undefined);
  assert.equal(parseMoment(base)!.look, undefined);
  // 設計書を書く指示に、表現と作風の選び方と、本物らしさの落差を書く（「広がる」のツールだけ）
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('方向', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 'spread')").run().lastInsertRowid);
  const d = devDesignPrompt(getProject(id)!);
  assert.match(d.system, /- look: 見た目の方向。/);
  assert.match(d.system, /落差で引き立つ/);
  assert.match(d.system, /"look":\{"medium":"3d","style":"real","why":""\}/);
  // 確かめの答え: 表現・作風と、設計書の方向どおりかを読む
  const ans = (o: Record<string, unknown>) => JSON.stringify({ texture: 1, response: 2, scenes: 2, climax: 2, world: 2, full: 3, quiet: 3, hero: 1, ...o });
  const plan = { medium: "2d" as const, style: "minimal" as const };
  const l = parseLook(ans({ medium: "2d", style: "minimal", plan_ok: true }), 0, false, false, false, plan)!;
  assert.equal(l.medium, "2d");
  assert.equal(l.planOk, true);
  // ミニマルと決めた作品は、平らな絵でも「平らな絵」の直しを出さない
  assert.deepEqual(lookGaps(l), []);
  // 方向を決めていない作品は、今までどおり平らな絵なら直す（画面がリアルに見えるとき）
  assert.deepEqual(lookGaps(parseLook(ans({ medium: "2d", style: "real" }), 0)!), [HERO_GAP]);
  // 決めた方向と違えば、方向どおりに直す
  const off = parseLook(ans({ medium: "2d", style: "deformed", plan_ok: false, hero: 3 }), 0, false, false, false, { medium: "3d", style: "real" })!;
  assert.deepEqual(lookGaps(off), [planGap({ medium: "3d", style: "real" })]);
  assert.match(planGap({ medium: "3d", style: "real" }), /設計書で決めた見た目の方向（3D（立体）・リアル）になっていない/);
  // 決めた分類にない答えは「分からない」
  assert.equal(parseLook(ans({ medium: "clay", style: "x" }), 0)!.style, null);
  // 分類表のキーだけを受け付ける（toString などは通さない）
  assert.equal(parseMoment({ ...base, look: { medium: "3d", style: "toString" } })!.look, undefined);
  assert.equal(parseLook(ans({ medium: "constructor", style: "toString" }), 0)!.medium, null);
  // バカゲーの空気にも、本物らしさの落差を書く
  assert.match(CHALLENGE_MOODS.find((x) => x.key === "bakage")!.how, /見た目と手ざわりを本物らしく本気で作ると、落差で笑える/);
});

test("見た目の方向: 確かめの頼み文に、設計書の方向と、同じ作風の見本とだけ質感・世界観を比べる決まりを入れる", async () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, moment) VALUES ('方向2', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?)").run(JSON.stringify({ what: "w", real: ["a"], how: "h", checks: ["1", "2", "3"], missing: "", look: { medium: "3d", style: "deformed", why: "y" } })).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, JSON.stringify({ title: "t" }));
  let sys = "";
  let text = "";
  const PNG = Buffer.from("89504e470d0a1a0a", "hex");
  const shelf = () => [{ id: 7, no: 1, source: "viral", label: "Xで伸びた投稿", note: "n", tags: null, images: [{ type: "image/png", body: PNG }] }] as unknown as ReturnType<LookDeps["shelf"]>;
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
  await checkLook(getProject(id)!, 1, {
    images: async () => [Buffer.from([0xff, 0xd8])], refs: async () => ({ kind: "level" as const, images: [] }), shelf, motions: () => [],
    call: (async (o: { system: string; content: { type: string; text?: string }[] }) => { sys = o.system; text = o.content.map((c) => c.text ?? "").join("\n"); return JSON.stringify({ texture: 2, response: 2, scenes: 2, climax: 2, world: 2, full: 3, quiet: 3, hero: 3, medium: "3d", style: "deformed", plan_ok: true, cmp: {} }); }) as unknown as LookDeps["call"],
  });
  assert.match(text, /設計書で決めた見た目の方向: 3D（立体）・デフォルメ/);
  assert.match(sys, /plan_ok: 作品の画面が、設計書で決めた見た目の方向（3D（立体）・デフォルメ）どおりなら true/);
  assert.match(sys, /texture（質感）と world（世界観）は、作品の画面と同じ作風（style）の見本とだけ比べ/);
  const msg = db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").pluck().get(id) as string;
  assert.match(msg, /画面の表現と作風 3D（立体）・デフォルメ（設計書の方向: 3D（立体）・デフォルメ。方向どおり）/);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = keep;
  }
});
