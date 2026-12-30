import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { WANT_IMAGES_RULE, generateWantedAssets, parseWantImages, queueWants, routineWants } from "../src/lib/assetImages";
import { MODEL3D_CREDIT, MODEL3D_GIVE_UP_MS, model3dOf, model3dPrompt, tripoDownload } from "../src/lib/model3dAssets";
import { toolAssets, toolCredits, toolFiles } from "../src/lib/toolAssets";
import { devRequestText } from "../src/lib/loop";
import { miniGlb } from "./fixtures/miniAssets";

// 物の3Dモデルを、Tripo（有料の API）で作って素材に入れる（12/26 に運営者が決めた。docs/design-tool-assets-model3d.md）

const DL = "https://openapi-dl.data.tripo3d.com/tcli_x/20261226";
type Call = { url: string; body: Record<string, unknown> | null; auth: string | null };
// Tripo の API と置き場のまね。tasks の様子は、呼ばれるたびに states から1つずつ進む（最後の様子のまま止まる）
const fakeTripo = (o: { gen?: string[]; conv?: string[]; rig?: string[]; glb?: Buffer; modelUrl?: string; createStatus?: number[]; convStatus?: number[]; taskStatus?: number; cutTask?: boolean; onTask?: (id: string, status: string) => void; onDownload?: () => void } = {}) => {
  const calls: Call[] = [];
  const seen: Record<string, number> = {};
  const next = (id: string, states: string[]) => { const i = seen[id] ?? 0; seen[id] = i + 1; return states[Math.min(i, states.length - 1)]; };
  let n = 0;
  const f = (async (u: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url: u, body, auth: new Headers(init?.headers).get("authorization") });
    if (u === "https://openapi.tripo3d.ai/v3/generation/text-to-model" || u === "https://openapi.tripo3d.ai/v3/models/convert" || u === "https://openapi.tripo3d.ai/v3/animations/rig") {
      const st = u.endsWith("convert") ? o.convStatus?.shift() : u.endsWith("rig") ? undefined : o.createStatus?.shift();
      if (st === 429) return new Response("busy", { status: 429 });
      if (st) return Response.json({ code: 2010, message: "not enough balance" }, { status: st });
      n++;
      return Response.json({ code: 0, status: "success", data: { status: "queued", task_id: `${u.endsWith("convert") ? "c" : u.endsWith("rig") ? "r" : "g"}${n}` } });
    }
    const id = u.match(/\/v3\/tasks\/(\w+)$/)?.[1];
    if (id) {
      if (o.taskStatus) return new Response("busy", { status: o.taskStatus });
      // 本文を読んでいる途中で切れる
      if (o.cutTask) return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"code":0,')); c.error(new Error("socket hang up")); } }));
      const status = next(id, id.startsWith("c") ? (o.conv ?? ["success"]) : id.startsWith("r") ? (o.rig ?? ["success"]) : (o.gen ?? ["success"]));
      o.onTask?.(id, status);
      const output = status === "success" ? { model_url: id.startsWith("c") ? (o.modelUrl ?? `${DL}/${id}/tripo_convert_${id}.glb?Policy=x`) : `${DL}/${id}/raw.glb` } : {};
      return Response.json({ code: 0, data: { task_id: id, status, output } });
    }
    if (u.startsWith(DL)) { o.onDownload?.(); return new Response(new Uint8Array(o.glb ?? miniGlb())); }
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls, created: () => calls.filter((c) => c.body).map((c) => c.url.split("/v3/")[1]) };
};
const addProject = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('ハンバーガー', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run().lastInsertRowid);
const clearWants = () => db().prepare("UPDATE asset_wants SET status = 'skipped' WHERE status IN ('waiting', 'working')").run();
const noWait = async () => {};
const PATTY = { name: "patty", kind: "asset", use: "主役の具材", model3d: true, size_cm: 10, prompt: "thick grilled beef burger patty" };
const wantOf = (id: number) => db().prepare("SELECT name, status, error, model3d, result FROM asset_wants WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(id) as { name: string; status: string; error: string | null; model3d: string | null; result: string | null };
const callsOf = (id: number) => db().prepare("SELECT model_id, cost_usd FROM ai_calls WHERE project_id = ? AND purpose = 'ツールの3Dモデル'").all(id) as { model_id: string; cost_usd: number }[];
// Tripo のキー・素材の置き場（Supabase）のまね・設定（テストのあいだだけ）
const withTripo = async (fn: (uploaded: string[]) => Promise<void>, patch: Parameters<typeof saveSettings>[0] = {}, key: string | null = "test-key") => {
  const keep = { url: process.env.SUPABASE_URL, sk: process.env.SUPABASE_SERVICE_ROLE_KEY, tk: process.env.TRIPO_API_KEY, fetch: globalThis.fetch, s: getSettings() };
  process.env.SUPABASE_URL = "https://abc.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  if (key === null) delete process.env.TRIPO_API_KEY; else process.env.TRIPO_API_KEY = key;
  const uploaded: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => {
    const url = String(u instanceof Request ? u.url : u);
    if (!url.startsWith("https://abc.supabase.co/")) throw new Error(`外に出ていく: ${url}`);
    uploaded.push(url);
    return Response.json({ Key: "lp-images/x", Id: "1" });
  }) as typeof fetch;
  // 1日の上限は、ほかの試しで作った分に当たらないよう大きくしておく（上限の試しは、案件の上限で見る）
  saveSettings({ killSwitch: false, assetImagesAuto: true, model3dPerProject: 6, model3dPerDay: 1000, ...patch });
  try { await fn(uploaded); } finally {
    globalThis.fetch = keep.fetch;
    for (const [k, v] of [["SUPABASE_URL", keep.url], ["SUPABASE_SERVICE_ROLE_KEY", keep.sk], ["TRIPO_API_KEY", keep.tk]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saveSettings({ killSwitch: keep.s.killSwitch, assetImagesAuto: keep.s.assetImagesAuto, model3dPerProject: keep.s.model3dPerProject, model3dPerDay: keep.s.model3dPerDay });
  }
};

test("要る画像: model3d: true は、prompt のある素材だけ読む（見本・Poly Haven と一緒・prompt なしは外す）", () => {
  const got = parseWantImages([
    PATTY,
    { name: "bun", model3d: true, size_cm: "10", prompt: "sesame bun" },
    { name: "plate", kind: "ref", model3d: true, prompt: "plate" },
    { name: "cup", model3d: true },
    { name: "rock", model3d: true, stock: "polyhaven", type: "hdri", query: "rock", prompt: "rock" },
    { name: "pan", model3d: "yes", prompt: "pan" },
  ]);
  assert.deepEqual(got.map((w) => [w.name, w.kind, w.model3d, w.prompt]), [
    ["patty", "asset", { sizeCm: 10 }, "thick grilled beef burger patty"],
    ["bun", "asset", { sizeCm: null }, "sesame bun"],
  ]);
  // 作る側への決まり: 主役の物だけ・読み方・向きと大きさをそろえる・代わりの形
  assert.match(WANT_IMAGES_RULE, /"model3d":true/);
  assert.match(WANT_IMAGES_RULE, /GLTFLoader/);
  assert.match(WANT_IMAGES_RULE, /\+X が前/);
  assert.match(WANT_IMAGES_RULE, /代わり/);
  assert.match(devRequestText(addProject(), "## 一言で\nハンバーガー", null, true), /"model3d":true/);
});

test("見回り: Tripo で作り、変換してから素材に入れる。入手先を書き、1体 $0.50 を数える", async () => {
  clearWants();
  const id = addProject();
  const { f, calls, created } = fakeTripo({ gen: ["queued", "running", "success"], conv: ["running", "success"] });
  await withTripo(async (uploaded) => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait, draw: async () => { throw new Error("画像AIは呼ばない"); } }), 1);
    assert.equal(uploaded.length, 1);
  });
  assert.deepEqual(created(), ["generation/text-to-model", "models/convert"]);
  const gen = calls.find((c) => c.url.endsWith("text-to-model"))!;
  assert.equal(gen.auth, "Bearer test-key");
  assert.equal(gen.body!.model, "v3.5-20261108");
  assert.equal(gen.body!.face_limit, 30000);
  assert.equal(gen.body!.compress, undefined);
  assert.match(String(gen.body!.prompt), /^thick grilled beef burger patty\. A single standalone object/);
  assert.deepEqual(calls.find((c) => c.url.endsWith("convert"))!.body, { input: "g1", format: "GLTF", texture_size: 1024, texture_format: "JPEG" });
  const w = wantOf(id);
  assert.equal(w.status, "done");
  assert.ok(w.result);
  const job = model3dOf(w.model3d)!;
  assert.deepEqual(job, { sizeCm: 10, gen: "g1", conv: "c2", call: job.call, at: job.at, convAt: job.convAt });
  assert.ok(job.call && job.at && job.convAt);
  const a = toolAssets(id);
  assert.deepEqual(a.map((x) => [x.name, x.type, x.source, x.credit, x.note]), [["patty", "model/gltf-binary", "model3d", MODEL3D_CREDIT, "主役の具材（実物で約10cm）"]]);
  assert.deepEqual(Object.keys(toolFiles(id) ?? {}), ["patty"]);
  assert.deepEqual(toolCredits(id), [`patty: ${MODEL3D_CREDIT}`]);
  assert.deepEqual(callsOf(id), [{ model_id: "tripo-3d", cost_usd: 0.5 }]);
  const events = (db().prepare("SELECT message FROM events WHERE project_id = ? ORDER BY id").all(id) as { message: string }[]).map((e) => e.message).join("\n");
  assert.match(events, /Tripo で作る物の3Dモデルを頼みました（設計書）: patty/);
  assert.match(events, /Tripo に3Dモデル「patty」を頼みました/);
  assert.match(events, /Tripo で作ったツールの素材「patty」/);
});

test("見回り: 作り終わらなければ番号を残して戻し、次の見回りで続きを見る（二重に頼まない）", async () => {
  clearWants();
  const id = addProject();
  const { f, created } = fakeTripo({ gen: ["running", "running", "success"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait, model3dWaitMs: 0 }), 0);
    const w1 = wantOf(id);
    assert.equal(w1.status, "waiting");
    assert.equal(model3dOf(w1.model3d)!.gen, "g1");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait, model3dWaitMs: 0 }), 0);
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait }), 1);
  });
  assert.deepEqual(created(), ["generation/text-to-model", "models/convert"]);
  assert.equal(wantOf(id).status, "done");
  assert.equal(callsOf(id).length, 1);
});

test("見回り: Tripo 側の失敗は引かれないので 0 にし、上限にも数えない。つながらないときは戻して待つ", async () => {
  clearWants();
  const id = addProject();
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["running", "failed"] }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /生成: failed/);
    assert.deepEqual(callsOf(id), [{ model_id: "tripo-3d", cost_usd: 0 }]);
    // 変換で失敗したら、生成の分だけかかっている
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "bun" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ conv: ["cancelled"] }).f, sleep: noWait });
    assert.match(wantOf(id).error!, /変換: cancelled/);
    assert.deepEqual(callsOf(id).map((c) => c.cost_usd), [0, 0.4]);
    // 様子を見に行って 5xx のときは、番号を残して戻す（次の見回りで見直す）
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "lettuce" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ taskStatus: 503 }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.ok(model3dOf(wantOf(id).model3d)!.gen);
    // 頼んでから長くたっても終わらなければ、できなかったとする
    const later = Date.now() + MODEL3D_GIVE_UP_MS + 60_000;
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["running"] }).f, sleep: noWait, now: () => later });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /作り終わりませんでした/);
    // 生成のまま打ち切ったので、変換の分は数えない
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
    // 頼むのを断られた（残高が足りないなど）ときは、引かれていないので記録しない
    const before = callsOf(id).length;
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "tomato" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ createStatus: [403] }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /Tripo が断りました（403・2010: not enough balance）/);
    assert.equal(callsOf(id).length, before);
  });
});

test("見回り: キーがない・設定で止めた・上限に達した・開発待ちが終わったときは頼まない", async () => {
  clearWants();
  const { f, created } = fakeTripo();
  const id = addProject();
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: f, sleep: noWait });
  }, {}, null);
  assert.equal(wantOf(id).status, "skipped");
  assert.match(wantOf(id).error!, /TRIPO_API_KEY/);
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: f, sleep: noWait });
  }, { assetImagesAuto: false });
  assert.match(wantOf(id).error!, /オフです/);
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: f, sleep: noWait });
  }, { model3dPerProject: 0 });
  assert.match(wantOf(id).error!, /3Dモデルの上限（0体）/);
  assert.deepEqual(created(), []);
  // 頼んだあとに開発待ちが終わったら、変換を頼まずにやめ、生成の分だけ数える
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '作る', 'r')").run(id).lastInsertRowid);
  const t = fakeTripo({ gen: ["running"] });
  await withTripo(async () => {
    queueWants(id, dev, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: t.f, sleep: noWait, model3dWaitMs: 0 });
    assert.equal(wantOf(id).status, "waiting");
    db().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(dev);
    await generateWantedAssets({ fetchImpl: t.f, sleep: noWait });
  });
  assert.equal(wantOf(id).status, "skipped");
  assert.deepEqual(t.created(), ["generation/text-to-model"]);
  assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
});

test("見回り: 頼んだあとに緊急停止に入ったら、番号を残して待ち、解いたら続きから入れる", async () => {
  clearWants();
  const id = addProject();
  const { f, created } = fakeTripo({ gen: ["running", "success"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: f, sleep: async () => { saveSettings({ killSwitch: true }); } });
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait }), 0);
    saveSettings({ killSwitch: false });
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait }), 1);
  });
  assert.deepEqual(created(), ["generation/text-to-model", "models/convert"]);
  assert.deepEqual(toolAssets(id).map((a) => a.name), ["patty"]);
});

test("レビューの指摘（PR #560）: 様子を見ている間の変化・知らない様子・混み合い・大きさの注記", async () => {
  clearWants();
  const id = addProject();
  const dev = () => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '作る', 'r')").run(id).lastInsertRowid);
  await withTripo(async () => {
    // 生成の様子を見ている間に開発待ちが終わったら、変換を頼まない（生成の分だけ数える）
    const d1 = dev();
    const t1 = fakeTripo({ onTask: (tid, st) => { if (tid.startsWith("g") && st === "success") db().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(d1); } });
    queueWants(id, d1, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: t1.f, sleep: noWait });
    assert.equal(wantOf(id).status, "skipped");
    assert.deepEqual(t1.created(), ["generation/text-to-model"]);
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
    // 生成の様子を見ている間に緊急停止に入ったら、変換を頼まずに戻す
    const t2 = fakeTripo({ onTask: (tid, st) => { if (tid.startsWith("g") && st === "success") saveSettings({ killSwitch: true }); } });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "bun" }]), "design");
    await generateWantedAssets({ fetchImpl: t2.f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.deepEqual(t2.created(), ["generation/text-to-model"]);
    saveSettings({ killSwitch: false });
    clearWants();
    // GLB を取っている間に緊急停止に入ったら、終えずに戻し、解いたら入れる
    const t3 = fakeTripo({ onDownload: () => saveSettings({ killSwitch: true }) });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "cheese", use: undefined }]), "design");
    await generateWantedAssets({ fetchImpl: t3.f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    saveSettings({ killSwitch: false });
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: noWait });
    assert.equal(wantOf(id).status, "done");
    // use がなくても、大きさの目安は注記に残す
    assert.equal(toolAssets(id).find((a) => a.name === "cheese")!.note, "実物で約10cm");
    // 知らない様子は、額を残したまま待つ。banned は、その段（生成）は引かれたものとして数えて終える（まだ頼んでいない変換の分は数えない。12/30）
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "onion" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["mystery"] }).f, sleep: noWait, model3dWaitMs: 0 });
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.5);
    clearWants();
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "pickle" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["banned"] }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
    // 頼んだときの混み合い（429）は、次の見回りで頼み直す
    const before = callsOf(id).length;
    const t4 = fakeTripo({ createStatus: [429] });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "sauce" }]), "design");
    await generateWantedAssets({ fetchImpl: t4.f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(model3dOf(wantOf(id).model3d)!.tries, 1);
    assert.equal(callsOf(id).length, before);
    await generateWantedAssets({ fetchImpl: t4.f, sleep: noWait });
    assert.equal(wantOf(id).status, "done");
    assert.equal(model3dOf(wantOf(id).model3d)!.tries, undefined);
    // 混み合いが続いたら諦める
    const t5 = fakeTripo({ createStatus: Array(10).fill(429) });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "salt" }]), "design");
    for (let i = 0; i < 6; i++) await generateWantedAssets({ fetchImpl: t5.f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /429/);
  }, { model3dPerProject: 30, model3dPerDay: 100 });
});

test("レビューの指摘（PR #560 の2回目）: 5xx は頼み直さない・締め切りを分け合う・遅い変換を待つ・設定オフ・変換の頼み直し・途中で切れた本文", async () => {
  clearWants();
  const id = addProject();
  await withTripo(async () => {
    // 頼んだときの 5xx は、受け付けたかが分からないので頼み直さない（費用にも記録しない）
    const t1 = fakeTripo({ createStatus: [502] });
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: t1.f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /502/);
    assert.equal(t1.created().length, 1);
    // 締め切りは見回りで1つ: 先の3Dモデルが使い切ったら、後の3Dモデルは様子を見ずに次の見回りへ回す
    let clock = Date.now();
    const t2 = fakeTripo({ gen: ["running"] });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "bun" }, { ...PATTY, name: "lettuce" }]), "design");
    await generateWantedAssets({ fetchImpl: t2.f, sleep: async (ms) => { clock += ms; }, now: () => clock, model3dWaitMs: 60_000 });
    const polled = (tid: string) => t2.calls.filter((c) => c.url.endsWith(`/tasks/${tid}`)).length;
    assert.ok(polled("g1") >= 10);
    // 締め切りを過ぎたあとは、後ろの3Dモデルを新しく頼まない（次の見回りで頼む。PR #560 の3回目の指摘）
    assert.equal(polled("g2"), 0);
    assert.deepEqual(t2.created(), ["generation/text-to-model"]);
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(model3dOf(wantOf(id).model3d)!.gen, undefined);
    clearWants();
    // 30分を過ぎてから生成ができていて変換を頼んだときは、変換を頼んだときから数えて待つ
    const later = Date.now() + MODEL3D_GIVE_UP_MS + 60_000;
    const t3 = fakeTripo({ gen: ["success"], conv: ["queued", "running", "success"] });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "cheese" }]), "design");
    await generateWantedAssets({ fetchImpl: t3.f, sleep: noWait, model3dWaitMs: 0 });
    assert.equal(wantOf(id).status, "waiting");
    await generateWantedAssets({ fetchImpl: t3.f, sleep: noWait, now: () => later });
    assert.equal(wantOf(id).status, "done");
    // 生成を頼んだあとで設定を切ったら、変換を頼まずにやめる
    const t4 = fakeTripo({ gen: ["running"] });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "onion" }]), "design");
    await generateWantedAssets({ fetchImpl: t4.f, sleep: noWait, model3dWaitMs: 0 });
    saveSettings({ assetImagesAuto: false });
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: noWait });
    saveSettings({ assetImagesAuto: true });
    assert.equal(wantOf(id).status, "skipped");
    assert.match(wantOf(id).error!, /変換を頼まずにやめました/);
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
    // 変換の混み合い（429）も頼み直し、続いたら諦める
    const t5 = fakeTripo({ convStatus: Array(10).fill(429) });
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "pickle" }]), "design");
    await generateWantedAssets({ fetchImpl: t5.f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(model3dOf(wantOf(id).model3d)!.tries, 1);
    for (let i = 0; i < 6; i++) await generateWantedAssets({ fetchImpl: t5.f, sleep: noWait });
    assert.equal(wantOf(id).status, "failed");
    assert.match(wantOf(id).error!, /変換を頼めませんでした.*429/);
    assert.equal(t5.created().filter((x) => x === "models/convert").length, 6);
    // 様子の返事を読んでいる途中で切れたら、番号を残して戻す
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "sauce" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ cutTask: true }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.ok(model3dOf(wantOf(id).model3d)!.gen);
  }, { model3dPerProject: 30, model3dPerDay: 100 });
});

test("予算で待っている間に開発待ちが終わったら、待たせずに終える（PR #560 の3回目の指摘）", async () => {
  clearWants();
  const id = addProject();
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '作る', 'r')").run(id).lastInsertRowid);
  const keep = getSettings().monthlyBudgetJpy;
  await withTripo(async () => {
    queueWants(id, dev, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    db().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(dev);
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: noWait });
    assert.equal(wantOf(id).status, "skipped");
    assert.match(wantOf(id).error!, /開発待ちが終わりました/);
  }, { monthlyBudgetJpy: 0 });
  saveSettings({ monthlyBudgetJpy: keep });
  assert.equal(callsOf(id).length, 0);
});

test("予算待ちの頼みは見回りの枠を使わず、後ろの終わった開発待ちの頼みまで届く（PR #560 の5回目の指摘）", async () => {
  clearWants();
  const id = addProject();
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '作る', 'r')").run(id).lastInsertRowid);
  const keep = getSettings().monthlyBudgetJpy;
  const t = fakeTripo();
  await withTripo(async () => {
    queueWants(id, null, parseWantImages(["a", "b", "c", "d"].map((n) => ({ ...PATTY, name: n }))), "design");
    queueWants(id, dev, parseWantImages([{ ...PATTY, name: "late" }]), "design");
    db().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(dev);
    await generateWantedAssets({ fetchImpl: t.f, sleep: noWait });
  }, { monthlyBudgetJpy: 0 });
  saveSettings({ monthlyBudgetJpy: keep });
  const rows = db().prepare("SELECT name, status FROM asset_wants WHERE project_id = ? ORDER BY id").all(id) as { name: string; status: string }[];
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["a", "waiting"], ["b", "waiting"], ["c", "waiting"], ["d", "waiting"], ["late", "skipped"]]);
  assert.equal(t.calls.length, 0);
});

test("レビューの指摘（PR #560 の4回目）: 変換は残りが足りなければ次へ・知らない様子の打ち切りは額を残す・キーが外れたら作らない", async () => {
  clearWants();
  const id = addProject();
  await withTripo(async () => {
    // 生成ができたとき、締め切りまで30秒もなければ、変換は次の見回りで頼む
    let clock = Date.now();
    const t1 = fakeTripo({ gen: [...Array(8).fill("running"), "success"] });
    queueWants(id, null, parseWantImages([PATTY]), "design");
    await generateWantedAssets({ fetchImpl: t1.f, sleep: async (ms) => { clock += ms; }, now: () => clock, model3dWaitMs: 60_000 });
    assert.equal(wantOf(id).status, "waiting");
    assert.deepEqual(t1.created(), ["generation/text-to-model"]);
    await generateWantedAssets({ fetchImpl: t1.f, sleep: noWait });
    assert.equal(wantOf(id).status, "done");
    assert.deepEqual(t1.created(), ["generation/text-to-model", "models/convert"]);
    // 知らない様子のまま30分たったら、頼んだ段（生成）までの額にして終える（まだ頼んでいない変換の分は数えない。12/30）
    const later = Date.now() + MODEL3D_GIVE_UP_MS + 60_000;
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "bun" }]), "design");
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["mystery"] }).f, sleep: noWait, model3dWaitMs: 0 });
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["mystery"] }).f, sleep: noWait, now: () => later });
    assert.equal(wantOf(id).status, "failed");
    assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
  }, { model3dPerProject: 30, model3dPerDay: 100 });
  // 頼んだあとにキーが外れたら、Tripo を呼ばずに作らなかったとする（変換の前なので、生成の分だけ）
  const t2 = fakeTripo({ gen: ["running"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "cheese" }]), "design");
    await generateWantedAssets({ fetchImpl: t2.f, sleep: noWait, model3dWaitMs: 0 });
  }, { model3dPerProject: 30, model3dPerDay: 100 });
  await withTripo(async () => {
    const calls = t2.calls.length;
    await generateWantedAssets({ fetchImpl: t2.f, sleep: noWait });
    assert.equal(t2.calls.length, calls);
  }, { model3dPerProject: 30, model3dPerDay: 100 }, null);
  assert.equal(wantOf(id).status, "skipped");
  assert.match(wantOf(id).error!, /キー（TRIPO_API_KEY）がなくなりました/);
  assert.equal(callsOf(id).at(-1)!.cost_usd, 0.4);
});

test("あとで直す（PR #560）: 緊急停止で失敗にしない・成功なのに読めない返事は聞き直す・締め切りで頼まないものは枠を使わない", async () => {
  clearWants();
  const id = addProject();
  const setJob = (name: string, gen: string, atMs = Date.now()) =>
    db().prepare("UPDATE asset_wants SET model3d = ? WHERE project_id = ? AND name = ?").run(JSON.stringify({ sizeCm: 10, gen, at: new Date(atMs).toISOString() }), id, name);
  await withTripo(async () => {
    // 様子を見ている間に緊急停止に入り、30分も過ぎていたら、失敗にせず戻す
    const old = Date.now() - MODEL3D_GIVE_UP_MS - 60_000;
    queueWants(id, null, parseWantImages([PATTY]), "design");
    setJob("patty", "g1", old);
    await generateWantedAssets({ fetchImpl: fakeTripo({ gen: ["running"], onTask: () => saveSettings({ killSwitch: true }) }).f, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    saveSettings({ killSwitch: false });
    clearWants();
    // 様子の問い合わせで、成功（200）なのに読めない返事は、番号を残して聞き直す
    queueWants(id, null, parseWantImages([{ ...PATTY, name: "bun" }]), "design");
    setJob("bun", "g2");
    const broken = (async (u: string) => (u.includes("/v3/tasks/") ? new Response("<html>oops</html>", { status: 200 }) : new Response("no", { status: 404 }))) as unknown as typeof fetch;
    await generateWantedAssets({ fetchImpl: broken, sleep: noWait });
    assert.equal(wantOf(id).status, "waiting");
    assert.equal(model3dOf(wantOf(id).model3d)!.gen, "g2");
    // JSON として読めても、Tripo の返事の形でない（{}・[]）ときも、聞き直す（PR #563 の ai-review の指摘）
    for (const odd of ["{}", "[]"]) {
      const f2 = (async (u: string) => (u.includes("/v3/tasks/") ? new Response(odd, { status: 200 }) : new Response("no", { status: 404 }))) as unknown as typeof fetch;
      await generateWantedAssets({ fetchImpl: f2, sleep: noWait });
      assert.equal(wantOf(id).status, "waiting", odd);
    }
    clearWants();
    // 締め切りの残りが足りずに頼まなかった3Dモデルは、枠を使わない（後ろの頼み済みの3Dモデルは、残りで様子を見に行ける）
    queueWants(id, null, parseWantImages(["first", "fresh", "later"].map((n) => ({ ...PATTY, name: n }))), "design");
    setJob("first", "g10");
    setJob("later", "g30");
    let clock = Date.now();
    const t = fakeTripo({ gen: ["running"] });
    await generateWantedAssets({ fetchImpl: t.f, sleep: async () => { clock += 7_000; }, now: () => clock, model3dWaitMs: 60_000, model3dMax: 2 });
    const polled = (gid: string) => t.calls.filter((c) => c.url.endsWith(`/tasks/${gid}`)).length;
    assert.ok(polled("g10") >= 5);
    assert.equal(t.created().length, 0, "残りが30秒ないので、新しく頼まない");
    assert.ok(polled("g30") >= 1, "頼まなかった分は枠を使わないので、後ろの頼み済みの3Dモデルを見に行ける");
  }, { model3dPerProject: 30 });
});

test("ルーティンからも頼める。GLB は Tripo の置き場からだけ取り、GLB でないものは入れない", async () => {
  clearWants();
  const id = addProject();
  const dev = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'dev', '作る', 'r')").run(id).lastInsertRowid);
  const got = routineWants(id, dev, [PATTY]);
  assert.deepEqual(got.map((w) => [w.name, !!w.model3d]), [["patty", true]]);
  const { f } = fakeTripo();
  await assert.rejects(tripoDownload(f, "https://evil.example.com/x.glb"), /決めた置き場/);
  await assert.rejects(tripoDownload(f, "http://openapi-dl.data.tripo3d.com/x.glb"), /決めた置き場/);
  await assert.rejects(tripoDownload(fakeTripo({ glb: Buffer.from("not a glb at all, just text") }).f, `${DL}/c1/x.glb`), /GLB ではありませんでした/);
  await withTripo(async () => {
    await generateWantedAssets({ fetchImpl: fakeTripo({ modelUrl: "https://evil.example.com/x.glb" }).f, sleep: noWait });
  });
  assert.equal(wantOf(id).status, "failed");
  assert.match(wantOf(id).error!, /決めた置き場/);
  assert.equal(toolAssets(id).length, 0);
});

// 人型（rig: true）は、生成 → 骨入れ → 変換（骨入れの番号を渡す）の順に頼み、骨入れの分も数える（12/30。#130 の剣士の体）
const SWORDSMAN = { name: "swordsman", kind: "asset", use: "相手の剣士の体", model3d: true, rig: true, size_cm: 175, prompt: "Japanese samurai swordsman in a kimono and hakama" };

test("要る画像: rig: true の人型は、骨入りの体として読み、決まりに書き方と骨の使い方がある", () => {
  const got = parseWantImages([SWORDSMAN, { ...PATTY, rig: "yes" }]);
  assert.deepEqual(got.map((w) => [w.name, w.model3d]), [["swordsman", { sizeCm: 175, rig: true }], ["patty", { sizeCm: 10 }]]);
  assert.match(WANT_IMAGES_RULE, /"rig":true/);
  assert.match(WANT_IMAGES_RULE, /mixamorigRightHand/);
  assert.match(WANT_IMAGES_RULE, /動きの GLB/);
  assert.match(WANT_IMAGES_RULE, /T ポーズ/);
  assert.doesNotMatch(WANT_IMAGES_RULE, /人・動物・キャラクター（骨と動きの要るもの）は頼まない/);
});

test("見回り: 人型は、生成のあと骨入れを頼み、骨入れの番号を変換に渡して素材に入れる。1体 $0.75 を数える", async () => {
  clearWants();
  const id = addProject();
  const { f, calls, created } = fakeTripo({ gen: ["running", "success"], rig: ["running", "success"], conv: ["success"] });
  await withTripo(async (uploaded) => {
    queueWants(id, null, parseWantImages([SWORDSMAN]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait, draw: async () => { throw new Error("画像AIは呼ばない"); } }), 1);
    assert.equal(uploaded.length, 1);
  });
  assert.deepEqual(created(), ["generation/text-to-model", "animations/rig", "models/convert"]);
  const gen = calls.find((c) => c.url.endsWith("text-to-model"))!;
  assert.match(String(gen.body!.prompt), /^Japanese samurai swordsman in a kimono and hakama\. A single full-body humanoid character standing in a T-pose/);
  assert.match(String(gen.body!.negative_prompt), /weapon/);
  // 決まりの文を足しても、Tripo の上限（1024 文字）に収める
  assert.ok(model3dPrompt("x".repeat(2000), true).length <= 1024);
  assert.ok(model3dPrompt("x".repeat(2000)).length <= 1024);
  assert.equal(model3dPrompt("x".repeat(500), true).slice(0, 501), `${"x".repeat(500)}.`);
  assert.deepEqual(calls.find((c) => c.url.endsWith("animations/rig"))!.body, { input: "g1", model: "v3.0-20260909", rig_type: "biped", spec: "mixamo", out_format: "glb" });
  assert.deepEqual(calls.find((c) => c.url.endsWith("convert"))!.body, { input: "r2", format: "GLTF", texture_size: 1024, texture_format: "JPEG" });
  const w = wantOf(id);
  assert.equal(w.status, "done");
  const job = model3dOf(w.model3d)!;
  assert.deepEqual([job.rig, job.gen, job.rigTask, job.conv, !!job.rigAt], [true, "g1", "r2", "c3", true]);
  assert.deepEqual(callsOf(id).map((c) => c.cost_usd), [0.75]);
  // 物（rig なし）は、今までどおり骨入れを頼まない
  assert.equal(created().filter((x) => x === "animations/rig").length, 1);
});

test("見回り: 人型の骨入れが Tripo で失敗したら、生成の分だけ数えて、作れなかったとする", async () => {
  clearWants();
  const id = addProject();
  const { f, created } = fakeTripo({ gen: ["success"], rig: ["failed"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([SWORDSMAN]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: f, sleep: noWait, draw: async () => { throw new Error("画像AIは呼ばない"); } }), 0);
  });
  assert.deepEqual(created(), ["generation/text-to-model", "animations/rig"]);
  const w = wantOf(id);
  assert.equal(w.status, "failed");
  assert.match(w.error ?? "", /骨入れ: failed/);
  assert.deepEqual(callsOf(id).map((c) => c.cost_usd), [0.4]);
});

test("見回り: 人型の骨入れが banned で終わったら、生成と骨入れの分を数え、頼んでいない変換の分は数えない", async () => {
  clearWants();
  const id = addProject();
  const { f } = fakeTripo({ gen: ["success"], rig: ["banned"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([SWORDSMAN]), "design");
    await generateWantedAssets({ fetchImpl: f, sleep: noWait, draw: async () => { throw new Error("画像AIは呼ばない"); } });
  });
  assert.equal(wantOf(id).status, "failed");
  assert.deepEqual(callsOf(id).map((c) => c.cost_usd), [0.65]);
});

test("見回り: 人型の骨入れが知らない様子のまま30分たったら、生成と骨入れの分だけ数えて打ち切る", async () => {
  clearWants();
  const id = addProject();
  let t = Date.parse("2026-12-30T00:00:00Z");
  const { f } = fakeTripo({ gen: ["success"], rig: ["mystery"] });
  await withTripo(async () => {
    queueWants(id, null, parseWantImages([SWORDSMAN]), "design");
    // 時計は呼ばれるたびに1秒進める（止めたままだと、締め切りまで様子を見続けて終わらない）
    const clock = () => (t += 1_000);
    await generateWantedAssets({ fetchImpl: f, sleep: noWait, model3dWaitMs: 60_000, now: clock });
    assert.equal(wantOf(id).status, "waiting");
    t += MODEL3D_GIVE_UP_MS + 60_000;
    await generateWantedAssets({ fetchImpl: f, sleep: noWait, model3dWaitMs: 60_000, now: clock });
  });
  assert.equal(wantOf(id).status, "failed");
  assert.deepEqual(callsOf(id).map((c) => c.cost_usd), [0.65]);
});
