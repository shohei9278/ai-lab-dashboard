import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { WANT_DESIGN_MAX, approvalWants, hasClearPixels, webpHasAlpha, generateWantedAssets, parseWantImages, queueWants, redoAsset, routineWants, wantPrompt, wantsWaiting, wantViews, type Draw, type WantImage } from "../src/lib/assetImages";
import { devDesignPrompt, devDesignResult, devRequestText, getProject, saveDevRequest } from "../src/lib/loop";
import { autoToolRoutine, startToolRoutine } from "../src/lib/toolRoutine";
import { assetVersionId, saveToolAsset, toolAssets } from "../src/lib/toolAssets";
import { GET, POST } from "../src/app/api/tool-jobs/[id]/route";

// 作る側が要る画像を書き、ダッシュボードが画像AIで作る（段2。12/24 に運営者が決めた。docs/design-tool-assets-2.md）

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const LAB = "x".repeat(40);
const addProject = (deep = 1) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('コップ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', ?, 'spread')",
).run(deep).lastInsertRowid);
const W = (name: string, o: Partial<WantImage> = {}): WantImage => ({ name, kind: "ref", use: null, size: "square", transparent: false, prompt: `a ${name}`, base: null, ...o });
// 前のテストで残った作る前の画像を片付ける（作る処理は、全部の案件の古い順に作るため）
const clearWants = () => db().prepare("UPDATE asset_wants SET status = 'skipped' WHERE status IN ('waiting', 'working')").run();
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
    { name: "weird", kind: "reference", prompt: "x" },
    { name: "nokind", prompt: "x" },
    { name: "hand_wow", kind: "ref", size: "huge", prompt: "surprised hand", base: "hand" },
    "x",
  ]);
  // 種類が asset・ref でないもの（ないものも）は外す（見本のつもりの画像を公開の素材にしない。PR #534 の ai-review の指摘）
  assert.deepEqual(got, [
    { name: "hand", kind: "asset", use: "おじいちゃんの手", size: "portrait", transparent: true, prompt: "an old hand", base: null },
    { name: "hand_wow", kind: "ref", use: null, size: "square", transparent: false, prompt: "surprised hand", base: "hand" },
  ]);
  assert.equal(parseWantImages(Array.from({ length: 20 }, (_, i) => ({ name: `a${i}`, kind: "ref", prompt: "p" }))).length, WANT_DESIGN_MAX);
  assert.deepEqual(parseWantImages(undefined), []);
  // 設計書の答えに images があっても、なくても受け取る
  assert.deepEqual(devDesignResult({ design: "## 一言で\nx", images: [{ name: "bg", kind: "asset", prompt: "room" }] }, false).images.map((w) => w.name), ["bg"]);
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
    assert.equal((await post({ want_images: [{ name: "a", kind: "ref", prompt: "p" }], html: "<p>x</p>" })).status, 400);
    const r = await post({ want_images: Array.from({ length: 10 }, (_, i) => ({ name: `w${i}`, kind: "ref", prompt: "p" })) });
    assert.equal(r.status, 202);
    const got = ((await r.json()) as { wantImages: { id: number; name: string }[] }).wantImages;
    assert.equal(got.length, 8);
    // 頼んだ番号を返し、status の wants にも同じ番号が出る（同じ名前を前に頼んでいても、今回の分を見分けられる）
    assert.ok(got.every((x) => x.id > 0));
    assert.match(((await (await post({ want_images: [{ name: "more", kind: "ref", prompt: "p" }] })).json()) as { error: string }).error, /8枚まで/);
    assert.throws(() => routineWants(id, dev, [{ name: "z", kind: "ref", prompt: "p" }]), /8枚まで/);
    const st = await (await GET(new Request(`http://x/api/tool-jobs/${dev}?file=status`, { headers: { authorization: `Bearer ${LAB}` } }), { params: Promise.resolve({ id: String(dev) }) })).json() as { wants: { name: string; status: string }[] };
    assert.equal(st.wants.length, 8);
    assert.deepEqual((st.wants as unknown as { id: number }[]).map((x) => x.id), got.map((x) => x.id));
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

test("作るとき: 同時に呼んでも1つずつ作り、数の上限を一緒に超えない", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  queueWants(id, null, [W("a"), W("b"), W("c")], "design");
  let n = 0;
  const draw: Draw = async () => { n++; await new Promise((r) => setTimeout(r, 20)); return { bytes: JPG, type: "image/jpeg" }; };
  const [x, y] = await Promise.all([generateWantedAssets({ draw }), generateWantedAssets({ draw })]);
  assert.equal(x + y, 1);
  assert.equal(n, 1);
  assert.deepEqual(wantViews(id).map((w) => w.status), ["skipped", "skipped", "done"]);
}, { assetImagesPerProject: 1 }));

test("作るとき: 元にする画像は、先に頼んだものを作り終えてから使い、読めなければ画像AIを呼ばない", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  const seen: boolean[] = [];
  const draw: Draw = async (o) => { seen.push(!!o.base); return { bytes: JPG, type: "image/jpeg" }; };
  // 後の画像が先に並んでいても（max 1 で1枚ずつ）、元にする画像を待つ
  queueWants(id, null, [W("dome"), W("hand", { base: "dome" })], "design");
  db().prepare("UPDATE asset_wants SET status = 'working', claimed_at = datetime('now') WHERE project_id = ? AND name = 'dome'").run(id);
  assert.equal(await generateWantedAssets({ draw }), 0);
  assert.deepEqual(wantViews(id).map((w) => [w.name, w.status]), [["hand", "waiting"], ["dome", "working"]]);
  db().prepare("UPDATE asset_wants SET status = 'waiting' WHERE project_id = ? AND name = 'dome'").run(id);
  assert.equal(await generateWantedAssets({ draw }), 2);
  assert.deepEqual(seen, [false, true]);
  // 元にする画像がない（読めない）ときは、画像AIを呼ばずに作れなかったにする
  queueWants(id, null, [W("ghost", { base: "nothing" })], "design");
  await generateWantedAssets({ draw });
  assert.equal(seen.length, 2);
  assert.match(wantViews(id)[0].error!, /元にする画像「nothing」を読めませんでした/);
}));

test("作るとき: 開発待ちが終わったら作らず、途中で緊急停止したら残りは待つ。作れたのに入らなくても費用を記録する", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'dev', '直す', 'r', 'rejected')").run(id).lastInsertRowid);
  queueWants(id, dev, [W("late")], "design");
  let n = 0;
  await generateWantedAssets({ draw: async () => { n++; return { bytes: JPG, type: "image/jpeg" }; } });
  assert.equal(n, 0);
  assert.match(wantViews(id)[0].error!, /開発待ちが終わりました/);
  // 1枚目を作っている間に緊急停止 → 2枚目は作らずに待つ
  queueWants(id, null, [W("one"), W("two")], "design");
  await generateWantedAssets({ draw: async () => { saveSettings({ killSwitch: true }); return { bytes: JPG, type: "image/jpeg" }; } });
  assert.deepEqual(wantViews(id).slice(0, 2).map((w) => [w.name, w.status]), [["two", "waiting"], ["one", "done"]]);
  saveSettings({ killSwitch: false });
  // 透明を頼んだのに透明でない画像は、作れなかったにするが、費用は記録する
  const cost = () => (db().prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM ai_calls WHERE project_id = ? AND purpose = 'ツールの画像'").get(id) as { c: number }).c;
  const before = cost();
  db().prepare("DELETE FROM asset_wants WHERE project_id = ? AND name = 'two'").run(id);
  queueWants(id, null, [W("clear", { transparent: true })], "design");
  await generateWantedAssets({ draw: async () => ({ bytes: JPG, type: "image/jpeg" }) });
  assert.match(wantViews(id)[0].error!, /背景が透明になっていません/);
  assert.ok(cost() > before);
}));

test("透明の印: WebP の VP8X・VP8L の透明の印を読む", () => {
  const vp8x = Buffer.alloc(32); vp8x.write("RIFF", 0, "latin1"); vp8x.write("WEBP", 8, "latin1"); vp8x.write("VP8X", 12, "latin1");
  assert.equal(webpHasAlpha(vp8x), false);
  vp8x[20] = 0x10;
  assert.equal(webpHasAlpha(vp8x), true);
  const vp8l = Buffer.alloc(32); vp8l.write("RIFF", 0, "latin1"); vp8l.write("WEBP", 8, "latin1"); vp8l.write("VP8L", 12, "latin1"); vp8l[20] = 0x2f; vp8l[24] = 0x10;
  assert.equal(webpHasAlpha(vp8l), true);
  assert.equal(webpHasAlpha(JPG), false);
});

test("作るとき: 置き場に置いている間に開発待ちが終わったら入れない。1枚分の予算がなければ作らずに待つ", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '直す', 'r')").run(id).lastInsertRowid);
  queueWants(id, dev, [W("late")], "design");
  // 画像AIが返すまでの間に、運営者が見送った
  await generateWantedAssets({ draw: async () => { db().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(dev); return { bytes: JPG, type: "image/jpeg" }; } });
  assert.deepEqual(toolAssets(id), []);
  assert.match(wantViews(id)[0].error!, /作っている間に、開発待ちが終わりました/);
  // 予算: 残りが1枚分（約0.17ドル）に足りなければ、呼ばずに待つ
  const keep = getSettings();
  const spent = (db().prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM ai_calls WHERE at >= date('now', 'start of month')").get() as { c: number }).c;
  saveSettings({ monthlyBudgetJpy: Math.ceil((spent + 0.1) * keep.usdJpy) });
  try {
    queueWants(id, null, [W("pricey")], "design");
    let n = 0;
    // 予算に収まらないものは、作る前に戻して次へ（止めずに、後ろの依頼も見る）
    assert.equal(await generateWantedAssets({ draw: async () => { n++; return { bytes: JPG, type: "image/jpeg" }; } }), 0);
    assert.equal(n, 0);
    assert.equal(wantViews(id)[0].status, "waiting");
  } finally {
    saveSettings({ monthlyBudgetJpy: keep.monthlyBudgetJpy });
    clearWants();
  }
}));

test("透明の確かめ: 透明の印があっても、透明な画素がなければ作れなかったにする", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  const webp = Buffer.alloc(32); webp.write("RIFF", 0, "latin1"); webp.write("WEBP", 8, "latin1"); webp.write("VP8X", 12, "latin1"); webp[20] = 0x10;
  queueWants(id, null, [W("solid", { transparent: true })], "design");
  await generateWantedAssets({ draw: async () => ({ bytes: webp, type: "image/webp" }), alphaCheck: async () => false });
  assert.match(wantViews(id)[0].error!, /背景が透明になっていません/);
}));

test("透明の背景のモデル: 背景が透明の画像は gpt-image-2.5-sunburst で作り、費用もそのモデルで数える。透明でない画像は今までどおり gpt-image-2（12/28 から gpt-image-2 が透明の背景を断るようになった）", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  const webp = Buffer.alloc(32); webp.write("RIFF", 0, "latin1"); webp.write("WEBP", 8, "latin1"); webp.write("VP8X", 12, "latin1"); webp[20] = 0x10;
  queueWants(id, null, [W("clear", { transparent: true }), W("photo")], "design");
  const used: { name: string; model: string }[] = [];
  await generateWantedAssets({ draw: async (o) => { used.push({ name: o.prompt.includes("a clear") ? "clear" : "photo", model: o.model }); return o.transparent ? { bytes: webp, type: "image/webp" } : { bytes: JPG, type: "image/jpeg" }; }, alphaCheck: async () => true });
  assert.deepEqual(used.sort((a, b) => a.name.localeCompare(b.name)), [{ name: "clear", model: "gpt-image-2.5-sunburst" }, { name: "photo", model: "gpt-image-2" }]);
  const rows = db().prepare("SELECT model_id, cost_usd FROM ai_calls WHERE project_id = ? AND purpose = 'ツールの画像' ORDER BY model_id").all(id) as { model_id: string; cost_usd: number }[];
  assert.deepEqual(rows.map((r) => r.model_id), ["gpt-image-2", "gpt-image-2.5-sunburst"]);
  assert.equal(rows[1].cost_usd, 0.1);
}));

test("透明の確かめ: 本物の ffmpeg で、半透明の画像は透明あり・不透明な画像は透明なし", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 }, async () => {
  const make = (color: string) => spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=16x16,format=rgba`, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"]).stdout;
  assert.equal(await hasClearPixels(make("red@0.3")), true);
  assert.equal(await hasClearPixels(make("red@1.0")), false);
  assert.equal(await hasClearPixels(Buffer.from("not an image")), false);
});

test("見本を元に素材は作らない・元の名前が決まりに合わなければ外す・終わった開発待ちには頼めない", () => withKeys(async () => {
  clearWants();
  const id = addProject();
  queueWants(id, null, [W("secret")], "design");
  await generateWantedAssets({ draw: async () => ({ bytes: JPG, type: "image/jpeg" }) });
  let n = 0;
  queueWants(id, null, [W("leak", { kind: "asset", base: "secret" })], "design");
  await generateWantedAssets({ draw: async () => { n++; return { bytes: JPG, type: "image/jpeg" }; } });
  assert.equal(n, 0);
  assert.match(wantViews(id)[0].error!, /見本「secret」を元にして、公開する素材は作れません/);
  // 元にする画像の名前が決まりに合わない（長すぎる・形が違う）ものは外す（切り詰めて別の画像を指さない）
  assert.deepEqual(parseWantImages([{ name: "a", kind: "ref", prompt: "p", base: "x".repeat(30) }, { name: "b", kind: "ref", prompt: "p", base: "Bad" }, { name: "c", kind: "ref", prompt: "p", base: "a" }]).map((w) => [w.name, w.base]), [["c", "a"]]);
  // 終わった開発待ちには、ルーティンから画像を頼めない
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'dev', '直す', 'r', 'approved')").run(id).lastInsertRowid);
  assert.throws(() => routineWants(id, dev, [{ name: "z", kind: "ref", prompt: "p" }]), /開発待ちが終わっています/);
}));

test("残りの直し: 同じ名前の作り直し・文字以外の元・差し替えの途中・できた版の印・画面の件数・予算待ちの先頭", () => withKeys(async () => {
  clearWants();
  // 同じ名前を元にした作り直しは受け付け、文字以外の元は外す
  assert.deepEqual(parseWantImages([{ name: "dome", kind: "ref", prompt: "p", base: "dome" }, { name: "x", kind: "ref", prompt: "p", base: ["dome"] }, { name: "y", kind: "ref", prompt: "p", base: null }]).map((w) => [w.name, w.base]), [["dome", "dome"], ["y", null]]);
  const id = addProject();
  const jpg = async () => ({ bytes: JPG, type: "image/jpeg" });
  // 見本「same」を、先に素材に差し替える依頼がある間は、それを元にした素材を失敗にしない（作り終えてから、今の種類で見る。PR #536 の ai-review の指摘でテストを直した）
  saveToolAsset(id, "same", "", "image/jpeg", 10, { kind: "ref", file: "same-0123456789.jpg" });
  queueWants(id, null, [W("same", { kind: "asset" })], "design");
  db().prepare("UPDATE asset_wants SET status = 'working', claimed_at = datetime('now') WHERE project_id = ? AND name = 'same'").run(id);
  queueWants(id, null, [W("from_same", { kind: "asset", base: "same" })], "design");
  await generateWantedAssets({ draw: jpg });
  assert.equal(wantViews(id).find((w) => w.name === "from_same")!.status, "waiting");
  // 差し替えが終わり、「same」が素材になったら、見本の決まりでは断らない（テストでは素材の置き場がないので、その理由で終わる）
  saveToolAsset(id, "same", "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/same-0123456789.jpg", "image/jpeg", 10, { kind: "asset" });
  db().prepare("UPDATE asset_wants SET status = 'done' WHERE project_id = ? AND name = 'same'").run(id);
  await generateWantedAssets({ draw: jpg });
  const after = wantViews(id).find((w) => w.name === "from_same")!;
  assert.doesNotMatch(after.error ?? "", /見本「same」/);
  assert.match(after.error ?? "", /置く場所（Supabase）/);
  clearWants();
  // できた画像の版の印を残し、ルーティンの様子に出す
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '直す', 'r')").run(id).lastInsertRowid);
  queueWants(id, dev, [W("pic")], "design");
  await generateWantedAssets({ draw: jpg });
  const st = approvalWants(dev)[0];
  assert.equal(st.status, "done");
  assert.equal(st.result, assetVersionId(toolAssets(id).find((a) => a.name === "pic")!));
  // 画面: 作る前・作っているものは、新しい順の10件の外でも出す
  queueWants(id, null, [W("first")], "design");
  db().prepare("UPDATE asset_wants SET status = 'working', claimed_at = datetime('now') WHERE project_id = ? AND name = 'first'").run(id);
  for (let i = 0; i < 12; i++) queueWants(id, null, [W(`d${i}`)], "design");
  db().prepare("UPDATE asset_wants SET status = 'done' WHERE project_id = ? AND name LIKE 'd%'").run(id);
  assert.ok(wantViews(id).some((w) => w.name === "first" && w.status === "working"));
  assert.equal(wantViews(id).filter((w) => w.status === "done").length, 10);
  clearWants();
}));

test("残りの直し: 予算で待つ依頼が先頭に30件以上たまっても、後ろの費用なしで終えられる依頼まで届く", () => withKeys(async () => {
  clearWants();
  const keep = getSettings();
  const spent = (db().prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM ai_calls WHERE at >= date('now', 'start of month')").get() as { c: number }).c;
  saveSettings({ monthlyBudgetJpy: Math.ceil((spent + 0.1) * keep.usdJpy) });
  try {
    const id = addProject();
    for (let i = 0; i < 35; i++) queueWants(id, null, [W(`w${i}`)], "design");
    // 最後の1件は、終わった開発待ちの依頼（費用なしで終えられる）
    const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'dev', '直す', 'r', 'rejected')").run(id).lastInsertRowid);
    queueWants(id, dev, [W("late")], "design");
    let n = 0;
    await generateWantedAssets({ draw: async () => { n++; return { bytes: JPG, type: "image/jpeg" }; } });
    assert.equal(n, 0);
    assert.equal(wantViews(id).find((w) => w.name === "late")!.status, "skipped");
    assert.equal(approvalWants(dev)[0].status, "skipped");
  } finally {
    saveSettings({ monthlyBudgetJpy: keep.monthlyBudgetJpy });
    clearWants();
  }
}));

test("同じ名前の作り直しで、元が3Dモデル・HDR なら画像AIを呼ばない（PR #536 の ai-review の指摘）", () => withKeys(async () => {
  clearWants();
  const glb = Buffer.alloc(40); glb.write("glTF", 0, "latin1");
  const hdr = Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n12345678", "latin1");
  for (const [name, type, ext, body] of [["model", "model/gltf-binary", "glb", glb], ["sky", "image/vnd.radiance", "hdr", hdr]] as const) {
    const id = addProject();
    saveToolAsset(id, name, `https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/${name}-0123456789.${ext}`, type, body.length, { kind: "asset", credit: "自作" });
    queueWants(id, null, [W(name, { kind: "ref", base: name })], "design");
    let n = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(new Uint8Array(body))) as unknown as typeof fetch;
    try {
      await generateWantedAssets({ draw: async () => { n++; return { bytes: JPG, type: "image/jpeg" }; } });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(n, 0, name);
    assert.match(wantViews(id)[0].error!, /画像ではない（3Dモデル・HDR）/, name);
  }
  clearWants();
}));
