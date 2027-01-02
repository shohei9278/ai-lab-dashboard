import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { WANT_IMAGES_RULE, generateWantedAssets, parseWantImages, queueWants } from "../src/lib/assetImages";
import { copyFromShelf, motionRoute, putOnShelf, removeFromShelf, rigTaskFresh, shelfAsset, shelfListText } from "../src/lib/assetShelf";
import { MODEL3D_CREATE_TRIES, MODEL3D_CREDIT, MOTION_PURPOSE, model3dOf, motionCredit, tripoDownload } from "../src/lib/model3dAssets";
import { assetVersionId, panelAssets, saveToolAsset, toolAssets, toolCredits } from "../src/lib/toolAssets";
import { TRIPO_MOTIONS } from "../src/lib/tripoMotions";
import { devRequestText } from "../src/lib/loop";
import { miniGlb } from "./fixtures/miniAssets";

// 案件をまたいで使える素材の棚（1/2 に運営者が決めた。docs/design-asset-shelf.md）

const DL = "https://openapi-dl.data.tripo3d.com/tcli_x/20270102";
type Call = { url: string; body: Record<string, unknown> | null };
// Tripo の API と置き場のまね（動きを当てる・文から3D・骨入れ・変換・様子・取る）
const fakeTripo = () => {
  const calls: Call[] = [];
  let n = 0;
  const f = (async (u: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url: u, body });
    const made = u.match(/\/v3\/(animations\/retarget|generation\/text-to-model|animations\/rig|models\/convert)$/)?.[1];
    if (made) {
      n++;
      const head = made === "animations/retarget" ? "m" : made === "animations/rig" ? "r" : made === "models/convert" ? "c" : "g";
      return Response.json({ code: 0, data: { task_id: `${head}${n}` } });
    }
    const id = u.match(/\/v3\/tasks\/(\w+)$/)?.[1];
    if (id) return Response.json({ code: 0, data: { task_id: id, status: "success", output: { model_url: `${DL}/${id}/out.glb` } } });
    if (u.startsWith(DL)) return new Response(new Uint8Array(miniGlb()));
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls, created: () => calls.filter((c) => c.body).map((c) => c.url.split("/v3/")[1]) };
};
let seq = 0;
const addProject = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES (?, 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run(`棚の試し${++seq}`).lastInsertRowid);
const clearWants = () => db().prepare("UPDATE asset_wants SET status = 'skipped' WHERE status IN ('waiting', 'working')").run();
const clearShelf = () => db().prepare("DELETE FROM shelf_assets").run();
const wantOf = (id: number) => db().prepare("SELECT name, status, error, model3d FROM asset_wants WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(id) as { name: string; status: string; error: string | null; model3d: string | null };
// 置き場（Supabase）・Tripo のキー・設定のまね（テストのあいだだけ）
const withEnv = async (fn: (uploaded: string[]) => Promise<void>) => {
  const keep = { url: process.env.SUPABASE_URL, sk: process.env.SUPABASE_SERVICE_ROLE_KEY, tk: process.env.TRIPO_API_KEY, fetch: globalThis.fetch, s: getSettings() };
  process.env.SUPABASE_URL = "https://abc.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
  process.env.TRIPO_API_KEY = "test-key";
  const uploaded: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => {
    const url = String(u instanceof Request ? u.url : u);
    if (!url.startsWith("https://abc.supabase.co/")) throw new Error(`外に出ていく: ${url}`);
    uploaded.push(url);
    return Response.json({ Key: "lp-images/x", Id: "1" });
  }) as typeof fetch;
  saveSettings({ killSwitch: false, assetImagesAuto: true, model3dPerProject: 6, model3dPerDay: 1000 });
  try { await fn(uploaded); } finally {
    globalThis.fetch = keep.fetch;
    for (const [k, v] of [["SUPABASE_URL", keep.url], ["SUPABASE_SERVICE_ROLE_KEY", keep.sk], ["TRIPO_API_KEY", keep.tk]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saveSettings({ killSwitch: keep.s.killSwitch, assetImagesAuto: keep.s.assetImagesAuto, model3dPerProject: keep.s.model3dPerProject, model3dPerDay: keep.s.model3dPerDay });
  }
};
// Tripo で骨入れした体を、案件の素材に入れた形にする（骨入れの番号と日時を、頼んだ記録に残す）
const addRiggedBody = (pid: number, name: string, rigAt: string, rigTask = "r9") => {
  const url = `https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p${pid}/${name}-0123456789.glb`;
  saveToolAsset(pid, name, url, "model/gltf-binary", 2000, { kind: "asset", note: "体", credit: MODEL3D_CREDIT, source: "model3d" });
  const version = assetVersionId(toolAssets(pid).find((x) => x.name === name)!);
  db().prepare("INSERT INTO asset_wants (project_id, approval_id, source, name, kind, size, prompt, status, model3d, result) VALUES (?, NULL, 'design', ?, 'asset', 'square', 'mannequin', 'done', ?, ?)")
    .run(pid, name, JSON.stringify({ sizeCm: 175, rig: true, rigTask, rigAt, gen: "g1", conv: "c1" }), version);
  return url;
};
const addSound = (pid: number, name: string, credit: string | null = "OpenGameArt・CC0") => {
  const url = `https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p${pid}/${name}-abcdefabcd.mp3`;
  saveToolAsset(pid, name, url, "audio/mpeg", 3000, { kind: "asset", note: "刀の音", credit, source: "human" });
  return url;
};

test("棚に置く: 3Dモデル・HDR・音だけ。入手先のない素材・画像は断る。同じ中身は1件のまま、同じ名前の別の中身は断る", () => {
  clearShelf();
  const a = addProject();
  const url = addSound(a, "clash");
  saveToolAsset(a, "bg", "https://abc.supabase.co/x/bg-0000000000.jpg", "image/jpeg", 100, { kind: "asset", credit: "自作" });
  assert.throws(() => putOnShelf(a, "bg"), /棚に置けるのは/);
  assert.throws(() => putOnShelf(a, "none"), /見つかりません/);
  const s = putOnShelf(a, "clash");
  assert.equal(s.url, url);
  assert.equal(s.credit, "OpenGameArt・CC0");
  assert.equal(s.from_project, a);
  assert.equal(s.spec, null);
  // 同じ中身をもう一度置いても、1件のまま
  assert.equal(putOnShelf(a, "clash").name, "clash");
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM shelf_assets").get() as { n: number }).n, 1);
  // 別の案件の、同じ名前の別の中身は、案件の番号を付けた名前で置く（名前を決めて置くときは断る）
  const b = addProject();
  saveToolAsset(b, "clash", "https://abc.supabase.co/x/clash-1111111111.mp3", "audio/mpeg", 10, { kind: "asset", credit: "自作" });
  assert.throws(() => putOnShelf(b, "clash", { shelfName: "clash" }), /同じ名前/);
  assert.equal(putOnShelf(b, "clash").name, `clash_p${b}`);
  // 同じ案件で別の中身に差し替えて置き直しても、空いている名前で置く
  saveToolAsset(b, "clash", "https://abc.supabase.co/x/clash-3333333333.mp3", "audio/mpeg", 10, { kind: "asset", credit: "自作" });
  assert.equal(putOnShelf(b, "clash").name, `clash_p${b}_2`);
  assert.equal(shelfAsset("clash")?.url, url);
  // 入手先のない素材は置けない（使い回す先の紹介ページに、権利を出せないため）
  saveToolAsset(b, "swing", "https://abc.supabase.co/x/swing-2222222222.mp3", "audio/mpeg", 10, { kind: "asset", credit: null });
  assert.throws(() => putOnShelf(b, "swing"), /入手先と権利/);
  // 画面: 棚にある素材には棚の名前が付く
  assert.equal(panelAssets(a).find((x) => x.name === "clash")?.shelf, "clash");
  assert.equal(panelAssets(b).find((x) => x.name === "clash")?.shelf, `clash_p${b}_2`);
  removeFromShelf("clash");
  assert.equal(shelfAsset("clash"), null);
  // 棚から外しても、元の案件の素材は残る
  assert.ok(toolAssets(a).some((x) => x.name === "clash"));
});

test("骨入りの人型を棚に置くと、骨入れの番号と日時も残す（棚から写した体にも、7日まで Tripo の動きを当てられる）", () => {
  clearShelf();
  const a = addProject();
  const at = new Date().toISOString();
  addRiggedBody(a, "mannequin", at, "r42");
  const s = putOnShelf(a, "mannequin");
  assert.deepEqual(s.spec, { rig: "mixamo", rigTask: "r42", rigAt: at });
  // 別の案件に写すと、同じ URL を指し、骨入れの番号は棚から引ける
  const b = addProject();
  copyFromShelf(b, "mannequin", "body");
  const body = toolAssets(b).find((x) => x.name === "body")!;
  assert.equal(body.url, s.url);
  assert.equal(body.source, "shelf");
  const route = motionRoute(b, { body: "body", tripo: "fall" });
  assert.deepEqual(route, { via: "tripo", preset: "preset:fall", rigTask: "r42" });
});

test("要る画像: shelf は、棚から写す素材として読む（ほかの作り方と一緒・見本は外す）", () => {
  const got = parseWantImages([
    { name: "body", kind: "asset", use: "転ぶ人", shelf: "mannequin" },
    { name: "x1", shelf: "mannequin", model3d: true, prompt: "p" },
    { name: "x2", kind: "ref", shelf: "mannequin" },
    { name: "x3", shelf: "Bad Name" },
  ]);
  assert.deepEqual(got.map((w) => [w.name, w.shelf]), [["body", "mannequin"]]);
});

test("棚から写す: 費用なし・置き場に置き直さない。入手先も写り、紹介ページの権利に出る", async () => {
  clearShelf();
  clearWants();
  const a = addProject();
  const url = addSound(a, "clash");
  putOnShelf(a, "clash");
  const b = addProject();
  await withEnv(async (uploaded) => {
    queueWants(b, null, parseWantImages([{ name: "hit", kind: "asset", use: "当たった音", shelf: "clash" }, { name: "none", kind: "asset", shelf: "nothing" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: fakeTripo().f }), 1);
    assert.deepEqual(uploaded, []);
  });
  const hit = toolAssets(b).find((x) => x.name === "hit")!;
  assert.equal(hit.url, url);
  assert.equal(hit.note, "当たった音");
  assert.equal(hit.credit, "OpenGameArt・CC0");
  assert.deepEqual(toolCredits(b), ["hit: OpenGameArt・CC0"]);
  const none = db().prepare("SELECT status, error FROM asset_wants WHERE project_id = ? AND name = 'none'").get(b) as { status: string; error: string };
  assert.equal(none.status, "failed");
  assert.match(none.error, /棚に「nothing」がありません/);
});

test("人の動き: body と prompt が要る。tripo は用意された動きの名前だけ（ほかは、合う動きなしとして読む）", () => {
  const got = parseWantImages([
    { name: "fall_back", kind: "asset", motion: true, body: "mannequin", tripo: "fall", prompt: "fall backward" },
    { name: "stumble", kind: "asset", motion: true, body: "mannequin", tripo: "stumble", prompt: "stumble" },
    { name: "nobody", kind: "asset", motion: true, prompt: "walk" },
    { name: "noprompt", kind: "asset", motion: true, body: "mannequin" },
    { name: "mannequin", kind: "asset", motion: true, body: "mannequin", prompt: "self" },
  ]);
  assert.deepEqual(got.map((w) => [w.name, w.motion]), [["fall_back", { body: "mannequin", tripo: "fall" }], ["stumble", { body: "mannequin", tripo: null }]]);
});

test("人の動き（Tripo）: 体の骨入れの番号に、用意された動きを形なしの GLB で当て、素材と棚に入れる（1本 0.10ドル・3Dモデルの上限とは別に数える）", async () => {
  clearShelf();
  clearWants();
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date().toISOString(), "r77");
  const t = fakeTripo();
  await withEnv(async () => {
    queueWants(a, null, parseWantImages([{ name: "fall_back", kind: "asset", use: "後ろに倒れる", motion: true, body: "mannequin", tripo: "fall", prompt: "fall backward" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: t.f, sleep: async () => {} }), 1);
  });
  assert.deepEqual(t.created(), ["animations/retarget"]);
  assert.deepEqual(t.calls.find((c) => c.body)!.body, { input: "r77", animation: "preset:fall", out_format: "glb", export_with_geometry: false });
  const m = toolAssets(a).find((x) => x.name === "fall_back")!;
  assert.equal(m.type, "model/gltf-binary");
  assert.equal(m.credit, motionCredit("preset:fall"));
  assert.equal(wantOf(a).status, "done");
  assert.deepEqual(model3dOf(wantOf(a).model3d)?.motion, { preset: "preset:fall", rigTask: "r77" });
  const calls = db().prepare("SELECT purpose, cost_usd FROM ai_calls WHERE project_id = ?").all(a) as { purpose: string; cost_usd: number }[];
  assert.deepEqual(calls, [{ purpose: MOTION_PURPOSE, cost_usd: 0.1 }]);
  // 作った動きは棚にも置く（どの動きかと、骨の形を残す）
  assert.deepEqual(shelfAsset("fall_back")?.spec, { rig: "mixamo", motion: "preset:fall" });
  // 棚から外して置き直しても、どの動きかは残る
  removeFromShelf("fall_back");
  assert.deepEqual(putOnShelf(a, "fall_back").spec, { rig: "mixamo", motion: "preset:fall" });
});

test("人の動き（Mixamo）: 合う用意された動きがない・骨入れから7日を過ぎた体は、Tripo を呼ばずに運営者に頼む（ツールづくりは待たせない）", async () => {
  clearShelf();
  clearWants();
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date(Date.now() - 8 * 86400_000).toISOString());
  const b = addProject();
  addRiggedBody(b, "mannequin", new Date().toISOString());
  const t = fakeTripo();
  await withEnv(async () => {
    queueWants(a, null, parseWantImages([{ name: "fall_back", kind: "asset", motion: true, body: "mannequin", tripo: "fall", prompt: "fall backward" }]), "design");
    queueWants(b, null, parseWantImages([{ name: "sock_hop", kind: "asset", motion: true, body: "mannequin", prompt: "hop on one leg putting on a sock" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: t.f, sleep: async () => {} }), 0);
  });
  assert.deepEqual(t.created(), []);
  for (const [pid, name, why] of [[a, "fall_back", /期限（骨入れから7日）を過ぎた/], [b, "sock_hop", /合うものがない/]] as const) {
    const w = wantOf(pid);
    assert.equal(w.name, name);
    assert.equal(w.status, "skipped");
    assert.match(w.error!, why);
    assert.match(w.error!, /Mixamo/);
    const p = db().prepare("SELECT title, how, target FROM plan_requests WHERE project_id = ? ORDER BY id DESC LIMIT 1").get(pid) as { title: string; how: string; target: string };
    assert.match(p.title, new RegExp(`^#${pid} の動き「${name}」を Mixamo から入れる（`));
    assert.ok(p.title.length <= 80);
    assert.equal(p.target, "human");
    assert.match(p.how, /fbx-to-glb/);
    assert.match(p.how, /棚にも置く/);
  }
});

test("人の動き: 当てる体を同じ案件でまだ作っていれば、体ができるまで待つ。体がなければ作れない", async () => {
  clearWants();
  const a = addProject();
  db().prepare("INSERT INTO asset_wants (project_id, approval_id, source, name, kind, size, prompt, status, model3d) VALUES (?, NULL, 'design', 'mannequin', 'asset', 'square', 'm', 'working', ?)").run(a, JSON.stringify({ sizeCm: 175, rig: true, gen: "g1" }));
  db().prepare("UPDATE asset_wants SET claimed_at = datetime('now') WHERE project_id = ?").run(a);
  queueWants(a, null, parseWantImages([{ name: "walk1", kind: "asset", motion: true, body: "mannequin", tripo: "walk", prompt: "walk" }]), "design");
  await withEnv(async () => { await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {} }); });
  assert.equal(wantOf(a).status, "waiting");
  db().prepare("UPDATE asset_wants SET status = 'failed' WHERE project_id = ? AND name = 'mannequin'").run(a);
  await withEnv(async () => { await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {} }); });
  assert.equal(wantOf(a).status, "failed");
  assert.match(wantOf(a).error!, /当てる体「mannequin」が/);
});

test("骨入りの人型を Tripo で作ったら、棚にも置く（骨入れの番号つき）", async () => {
  clearShelf();
  clearWants();
  const a = addProject();
  const t = fakeTripo();
  await withEnv(async () => {
    queueWants(a, null, parseWantImages([{ name: "mannequin", kind: "asset", use: "木の人形", model3d: true, rig: true, size_cm: 175, prompt: "wooden artist mannequin" }]), "design");
    assert.equal(await generateWantedAssets({ fetchImpl: t.f, sleep: async () => {} }), 1);
  });
  assert.deepEqual(t.created(), ["generation/text-to-model", "animations/rig", "models/convert"]);
  const s = shelfAsset("mannequin")!;
  assert.equal(s.from_project, a);
  assert.equal(s.spec?.rig, "mixamo");
  assert.match(s.spec?.rigTask ?? "", /^r\d+$/);
  assert.ok(rigTaskFresh(s.spec!.rigAt!));
  assert.ok(!rigTaskFresh(new Date(Date.now() - 7 * 86400_000).toISOString()));
});

test("作る側への決まり: 棚の一覧と、棚から写す・人の動きの頼み方を渡す", () => {
  clearShelf();
  const a = addProject();
  addSound(a, "clash");
  putOnShelf(a, "clash");
  assert.match(shelfListText(), /- clash: 音・3KB・刀の音（入手先: OpenGameArt・CC0）/);
  assert.match(WANT_IMAGES_RULE, /shelf: "棚の名前"/);
  assert.match(WANT_IMAGES_RULE, /motion: true・body/);
  for (const m of TRIPO_MOTIONS) assert.ok(WANT_IMAGES_RULE.includes(m));
  clearShelf();
  assert.match(shelfListText(), /まだ何もない/);
  assert.equal(typeof devRequestText, "function");
});

test("人の動き: 同じ名前で別の体に差し替えたら、前の体の骨入れの番号は使わない（Mixamo に回す）", () => {
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date().toISOString(), "r5");
  assert.equal(motionRoute(a, { body: "mannequin", tripo: "walk" }).via, "tripo");
  saveToolAsset(a, "mannequin", `https://abc.supabase.co/x/p${a}/mannequin-9999999999.glb`, "model/gltf-binary", 2000, { kind: "asset", credit: "自作", source: "human" });
  const r = motionRoute(a, { body: "mannequin", tripo: "walk" });
  assert.equal(r.via, "mixamo");
  assert.match((r as { why: string }).why, /Tripo で骨入れした体でない/);
});

test("人の動き: 同じ設計書で体を動きより後に書いても、体ができるまで待つ", async () => {
  clearWants();
  const a = addProject();
  queueWants(a, null, parseWantImages([
    { name: "walk1", kind: "asset", motion: true, body: "mannequin", tripo: "walk", prompt: "walk" },
    { name: "mannequin", kind: "asset", model3d: true, rig: true, size_cm: 175, prompt: "wooden artist mannequin" },
  ]), "design");
  // 体は Tripo の枠が空かないので作る前に戻る（model3dMax: 0）。動きは、体を待って作る前に戻る
  await withEnv(async () => { await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {}, model3dMax: 0 }); });
  const rows = db().prepare("SELECT name, status FROM asset_wants WHERE project_id = ? ORDER BY id").all(a) as { name: string; status: string }[];
  assert.deepEqual(rows, [{ name: "walk1", status: "waiting" }, { name: "mannequin", status: "waiting" }]);
});

test("人の動き: 予算待ちで戻したあとは、頼む前にもう一度、体の骨入れの番号を見直す", async () => {
  clearWants();
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date().toISOString(), "r8");
  queueWants(a, null, parseWantImages([{ name: "walk1", kind: "asset", motion: true, body: "mannequin", tripo: "walk", prompt: "walk" }]), "design");
  const keep = getSettings().monthlyBudgetJpy;
  await withEnv(async () => {
    saveSettings({ monthlyBudgetJpy: 0 });
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {} });
  });
  saveSettings({ monthlyBudgetJpy: keep });
  assert.equal(wantOf(a).status, "waiting");
  assert.deepEqual(model3dOf(wantOf(a).model3d)?.motion, { preset: "preset:walk", rigTask: "r8" });
  // 待っている間に、体を別のものに差し替えた
  saveToolAsset(a, "mannequin", `https://abc.supabase.co/x/p${a}/mannequin-8888888888.glb`, "model/gltf-binary", 2000, { kind: "asset", credit: "自作", source: "human" });
  const t = fakeTripo();
  await withEnv(async () => { await generateWantedAssets({ fetchImpl: t.f, sleep: async () => {} }); });
  assert.deepEqual(t.created(), []);
  assert.equal(wantOf(a).status, "skipped");
  assert.match(wantOf(a).error!, /Mixamo/);
});

test("人の動き: Tripo が混み合い（429）を返し続けたら、頼み直しの上限で終える（見直しても回数は消えない）", async () => {
  clearWants();
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date().toISOString(), "r3");
  queueWants(a, null, parseWantImages([{ name: "run1", kind: "asset", motion: true, body: "mannequin", tripo: "run", prompt: "run" }]), "design");
  const busy = (async (u: string) => (String(u).endsWith("/animations/retarget") ? new Response("busy", { status: 429 }) : new Response("no", { status: 404 }))) as unknown as typeof fetch;
  let rounds = 0;
  await withEnv(async () => {
    for (; rounds < 10 && wantOf(a).status === "waiting"; rounds++) await generateWantedAssets({ fetchImpl: busy, sleep: async () => {} });
  });
  assert.equal(wantOf(a).status, "failed");
  assert.equal(rounds, MODEL3D_CREATE_TRIES);
});

test("Tripo の置き場: 文書の例の cdn.tripo3d.ai からも取れる。ほかの場所・http は取らない", async () => {
  const f = (async () => new Response(new Uint8Array(miniGlb()))) as unknown as typeof fetch;
  assert.ok((await tripoDownload(f, "https://cdn.tripo3d.ai/output/animated.glb")).length > 0);
  await assert.rejects(tripoDownload(f, "https://example.com/animated.glb"), /決めた置き場/);
  await assert.rejects(tripoDownload(f, "http://cdn.tripo3d.ai/output/animated.glb"), /決めた置き場/);
});

test("人の動き: 予算待ちで戻したあとに開発待ちが終わったら、Mixamo を頼まずに終える", async () => {
  clearWants();
  const a = addProject();
  addRiggedBody(a, "mannequin", new Date().toISOString(), "r6");
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason) VALUES (?, 'dev', 'pending', 'x', 'y')").run(a).lastInsertRowid);
  queueWants(a, ap, parseWantImages([{ name: "walk1", kind: "asset", motion: true, body: "mannequin", tripo: "walk", prompt: "walk" }]), "design");
  const keep = getSettings().monthlyBudgetJpy;
  await withEnv(async () => {
    saveSettings({ monthlyBudgetJpy: 0 });
    await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {} });
  });
  saveSettings({ monthlyBudgetJpy: keep });
  assert.equal(wantOf(a).status, "waiting");
  // 待っている間に体を差し替え（Mixamo に回る形）、開発待ちも終わった
  saveToolAsset(a, "mannequin", `https://abc.supabase.co/x/p${a}/mannequin-7777777777.glb`, "model/gltf-binary", 2000, { kind: "asset", credit: "自作", source: "human" });
  db().prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(ap);
  await withEnv(async () => { await generateWantedAssets({ fetchImpl: fakeTripo().f, sleep: async () => {} }); });
  assert.equal(wantOf(a).status, "skipped");
  assert.match(wantOf(a).error!, /開発待ちが終わりました/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE project_id = ?").get(a) as { n: number }).n, 0);
});
