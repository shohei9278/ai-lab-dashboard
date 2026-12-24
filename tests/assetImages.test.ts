import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { WANT_DESIGN_MAX, generateWantedAssets, parseWantImages, queueWants, redoAsset, routineWants, wantPrompt, wantsWaiting, wantViews, type Draw, type WantImage } from "../src/lib/assetImages";
import { devDesignPrompt, devDesignResult, devRequestText, getProject, saveDevRequest } from "../src/lib/loop";
import { autoToolRoutine, startToolRoutine } from "../src/lib/toolRoutine";
import { saveToolAsset, toolAssets } from "../src/lib/toolAssets";
import { GET, POST } from "../src/app/api/tool-jobs/[id]/route";

// 作る側が要る画像を書き、ダッシュボードが画像AIで作る（段2。12/24 に運営者が決めた。docs/design-tool-assets-2.md）

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const LAB = "x".repeat(40);
const addProject = (deep = 1) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('コップ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', ?, 'spread')",
).run(deep).lastInsertRowid);
const W = (name: string, o: Partial<WantImage> = {}): WantImage => ({ name, kind: "ref", use: null, size: "square", transparent: false, prompt: `a ${name}`, base: null, ...o });
const calls = (projectId: number) => (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ? AND purpose = 'ツールの画像'").get(projectId) as { n: number }).n;
// 画像AIのキーと設定（テストのあいだだけ）
const withKeys = async (fn: () => Promise<void>, patch: Parameters<typeof saveSettings>[0] = {}) => {
  const keep = { key: process.env.OPENAI_API_KEY, s: getSettings() };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ killSwitch: false, assetImagesAuto: true, assetImagesPerProject: 20, assetImagesPerDay: 40, ...patch });
  try { await fn(); } finally {
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
    saveSettings({ killSwitch: keep.s.killSwitch, assetImagesAuto: keep.s.assetImagesAuto, assetImagesPerProject: keep.s.assetImagesPerProject, assetImagesPerDay: keep.s.assetImagesPerDay });
  }
};

test("要る画像: 形の合うものだけを読み、名前の重なり・上限を超えた分を外す", () => {
  const got = parseWantImages([
    { name: "hand", kind: "asset", use: "おじいちゃんの手", size: "portrait", transparent: true, prompt: "an old hand", base: "" },
    { name: "hand", prompt: "dup" },
    { name: "Bad", prompt: "x" },
    { name: "noprompt" },
    { name: "hand_wow", kind: "weird", size: "huge", prompt: "surprised hand", base: "hand" },
    "x",
  ]);
  assert.deepEqual(got, [
    { name: "hand", kind: "asset", use: "おじいちゃんの手", size: "portrait", transparent: true, prompt: "an old hand", base: null },
    { name: "hand_wow", kind: "asset", use: null, size: "square", transparent: false, prompt: "surprised hand", base: "hand" },
  ]);
  assert.equal(parseWantImages(Array.from({ length: 20 }, (_, i) => ({ name: `a${i}`, prompt: "p" }))).length, WANT_DESIGN_MAX);
  assert.deepEqual(parseWantImages(undefined), []);
  // 設計書の答えに images があっても、なくても受け取る
  assert.deepEqual(devDesignResult({ design: "## 一言で\nx", images: [{ name: "bg", prompt: "room" }] }, false).images.map((w) => w.name), ["bg"]);
  assert.deepEqual(devDesignResult({ design: "## 一言で\nx" }, false).images, []);
});

test("設計書の指示: じっくり案件のツールだけ、要る画像の書き方と今ある画像を渡す", () => {
  const id = addProject();
  saveToolAsset(id, "bg", "https://x.supabase.co/a/bg-0123456789.jpg", "image/jpeg", 10, { kind: "asset", note: "背景" });
  const { system } = devDesignPrompt(getProject(id)!);
  assert.match(system, /"images":\[\{"name":"","kind":"asset"/);
  assert.match(system, /画像AIで作る画像を頼める/);
  assert.match(system, /人が用意したもの（今ある画像）: bg（素材・背景）/);
  const plain = addProject(0);
  assert.doesNotMatch(devDesignPrompt(getProject(plain)!).system, /"images"/);
});

test("開発待ち: 要る画像を残し、作り終わるまでツールのルーティンに頼まない", () => withKeys(async () => {
  const keep = { url: process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL, token: process.env.CLAUDE_TOOL_ROUTINE_TOKEN, lab: process.env.LAB_TOOL_TOKEN, s: getSettings() };
  Object.assign(process.env, { CLAUDE_TOOL_ROUTINE_FIRE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire", CLAUDE_TOOL_ROUTINE_TOKEN: "t", LAB_TOOL_TOKEN: LAB });
  saveSettings({ toolRoutineAuto: true, toolRoutineConcurrent: 5, toolRoutinePerDay: 20 });
  try {
    // 前のテストの開発待ちに頼まないよう、ほかの開発待ちは閉じておく
    db().prepare("UPDATE approvals SET status = 'rejected' WHERE kind = 'dev' AND status = 'pending'").run();
    const id = addProject();
    saveDevRequest(id, "## 一言で\nコップ", null, undefined, undefined, undefined, undefined, [W("dome"), W("hand", { base: "dome" }), W("bg", { kind: "asset" })]);
    const dev = (db().prepare("SELECT id FROM approvals WHERE project_id = ? AND kind = 'dev'").get(id) as { id: number }).id;
    assert.equal(wantsWaiting(dev), true);
    await assert.rejects(startToolRoutine(dev), /作り終わってから頼みます/);
    let fired = 0;
    const fake = (async () => { fired++; return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/s" }), { status: 200 }); }) as unknown as typeof fetch;
    assert.equal(await autoToolRoutine({ fetchImpl: fake }), 0);
    // 作る（素材は置き場がないので、テストでは作らずに飛ばす。見本は入る）。元にする画像を添えて頼む
    const seen: { prompt: string; base: boolean }[] = [];
    const draw: Draw = async (o) => { seen.push({ prompt: o.prompt, base: !!o.base }); return { bytes: JPG, type: "image/jpeg" }; };
    assert.equal(await generateWantedAssets({ draw }), 2);
    assert.deepEqual(seen.map((x) => x.base), [false, true]);
    assert.match(seen[1].prompt, /Use the attached image as the base/);
    assert.deepEqual(toolAssets(id).map((a) => [a.name, a.kind, a.source]), [["dome", "ref", "ai"], ["hand", "ref", "ai"]]);
    assert.deepEqual(wantViews(id).map((w) => [w.name, w.status]), [["bg", "skipped"], ["hand", "done"], ["dome", "done"]]);
    assert.match(wantViews(id)[0].error!, /置く場所（Supabase）の設定がありません/);
    assert.equal(calls(id), 2);
    // 作り終わったら（作れなかったものも含めて）頼む
    assert.equal(wantsWaiting(dev), false);
    assert.equal(await autoToolRoutine({ fetchImpl: fake }), 1);
    assert.equal(fired, 1);
  } finally {
    for (const [k, v] of [["CLAUDE_TOOL_ROUTINE_FIRE_URL", keep.url], ["CLAUDE_TOOL_ROUTINE_TOKEN", keep.token], ["LAB_TOOL_TOKEN", keep.lab]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saveSettings({ toolRoutineAuto: keep.s.toolRoutineAuto, toolRoutineConcurrent: keep.s.toolRoutineConcurrent, toolRoutinePerDay: keep.s.toolRoutinePerDay });
  }
}));

test("上限・設定: オフ・案件の上限・1日の上限は作らずに飛ばし、緊急停止の間は待つ", async () => {
  const draw: Draw = async () => ({ bytes: JPG, type: "image/jpeg" });
  await withKeys(async () => {
    const id = addProject();
    queueWants(id, null, [W("a")], "design");
    assert.equal(await generateWantedAssets({ draw }), 0);
    assert.match(wantViews(id)[0].error!, /オフです/);
    assert.equal(calls(id), 0);
  }, { assetImagesAuto: false });
  await withKeys(async () => {
    const id = addProject();
    queueWants(id, null, [W("a"), W("b")], "design");
    assert.equal(await generateWantedAssets({ draw }), 1);
    assert.deepEqual(wantViews(id).map((w) => [w.name, w.status]), [["b", "skipped"], ["a", "done"]]);
    assert.match(wantViews(id)[0].error!, /1つの案件で作る上限（1枚）/);
  }, { assetImagesPerProject: 1 });
  await withKeys(async () => {
    const id = addProject();
    queueWants(id, null, [W("a")], "design");
    assert.equal(await generateWantedAssets({ draw }), 0);
    assert.match(wantViews(id)[0].error!, /1日に作る上限/);
  }, { assetImagesPerDay: 0 });
  await withKeys(async () => {
    const id = addProject();
    queueWants(id, null, [W("a")], "design");
    assert.equal(await generateWantedAssets({ draw }), 0);
    assert.equal(wantViews(id)[0].status, "waiting");
  }, { killSwitch: true });
});

test("作り直し: 画像AIで作った画像だけ、ひとことを足し、今の画像を元にして作る", async () => {
  await withKeys(async () => {
    const id = addProject();
    queueWants(id, null, [W("dome", { size: "portrait" })], "design");
    await generateWantedAssets({ draw: async () => ({ bytes: JPG, type: "image/jpeg" }) });
    saveToolAsset(id, "mine", "", "image/jpeg", 10, { kind: "ref", file: "mine-0123456789.jpg" });
    assert.throws(() => redoAsset(id, "mine", "x"), /画像AIで作った画像だけ/);
    assert.throws(() => redoAsset(id, "dome", " "), /ひとこと/);
    redoAsset(id, "dome", "光をもっと強く");
    assert.throws(() => redoAsset(id, "dome", "また"), /いま作っています/);
    let seen: Parameters<Draw>[0] | null = null;
    await generateWantedAssets({ draw: async (o) => { seen = o; return { bytes: Buffer.from([0xff, 0xd8, 0xff, 9, 9]), type: "image/jpeg" }; } });
    assert.ok(seen);
    const s = seen as Parameters<Draw>[0];
    assert.equal(s.size, "portrait");
    assert.ok(s.base);
    assert.match(s.prompt, /a dome\nRevision requested by the operator \(keep everything else\): 光をもっと強く/);
    assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'asset-want' ORDER BY id DESC").get(id) as { message: string }).message, /運営者の作り直し/);
  });
});

test("ツールのルーティン: 足りない画像を頼め、8枚を超えた分は断り、様子は status で見られる", async () => {
  const keep = process.env.LAB_TOOL_TOKEN;
  process.env.LAB_TOOL_TOKEN = LAB;
  try {
    const id = addProject();
    const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', '直す', 'r', ?)").run(id, JSON.stringify({ design: "## 一言で\nコップ" })).lastInsertRowid);
    const post = (body: unknown) => POST(new Request(`http://x/api/tool-jobs/${dev}`, { method: "POST", headers: { authorization: `Bearer ${LAB}` }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(dev) }) });
    assert.equal((await post({ want_images: [{ name: "Bad" }] })).status, 400);
    assert.equal((await post({ want_images: [{ name: "a", prompt: "p" }], html: "<p>x</p>" })).status, 400);
    const r = await post({ want_images: Array.from({ length: 10 }, (_, i) => ({ name: `w${i}`, prompt: "p" })) });
    assert.equal(r.status, 202);
    assert.equal(((await r.json()) as { wantImages: string[] }).wantImages.length, 8);
    assert.match(((await (await post({ want_images: [{ name: "more", prompt: "p" }] })).json()) as { error: string }).error, /8枚まで/);
    assert.throws(() => routineWants(id, dev, [{ name: "z", prompt: "p" }]), /8枚まで/);
    const st = await (await GET(new Request(`http://x/api/tool-jobs/${dev}?file=status`, { headers: { authorization: `Bearer ${LAB}` } }), { params: Promise.resolve({ id: String(dev) }) })).json() as { wants: { name: string; status: string }[] };
    assert.equal(st.wants.length, 8);
    // 依頼文に、頼み方を書く（画像がまだない案件でも）
    assert.match(devRequestText(id, "## 一言で\nコップ", null, true), /POST \{"want_images": \[\.\.\.\]\}/);
    assert.doesNotMatch(devRequestText(id, "## 一言で\nコップ", null, false), /want_images/);
  } finally {
    if (keep === undefined) delete process.env.LAB_TOOL_TOKEN; else process.env.LAB_TOOL_TOKEN = keep;
  }
});

test("画像AIへの文: 透明・元の画像・描かないものの決まりを足す", () => {
  const t = wantPrompt({ prompt: "an old hand", transparent: true }, true);
  assert.match(t, /^an old hand\n/);
  assert.match(t, /fully transparent background/);
  assert.match(t, /Use the attached image as the base/);
  assert.match(t, /no real people.*no logos.*no text/);
  assert.doesNotMatch(wantPrompt({ prompt: "x", transparent: false }, false), /transparent|attached/);
});
