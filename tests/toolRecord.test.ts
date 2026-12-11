import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { staticToolIssues, toolRules } from "../src/lib/loop";
import { withToolAi } from "../src/lib/publish";
import { recordAllowed } from "../src/lib/toolAi";
import { NEED_KINDS } from "../src/lib/needs";
import { launch } from "../src/lib/freePage";
import { normalizeLp } from "../lp-site/src/lp/content";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { answerToolRecord, type ToolRecordDeps } from "../lp-site/src/lib/toolRecordServer";
import { TOOL_RECORD_FIELDS_MAX, TOOL_RECORD_LIVE, recordIdFromHash, recordSaveUrl, relayToolRecord, toolRecordOpOf, toolRecordServerAnswerOf, toolRecordValuesOf, usesToolRecord, type ToolRecordAnswer, type ToolRecordOp } from "../lp-site/src/lp/toolRecord";

// URLで呼び出せる記録（提案箱 #134）。Supabase は差し替えて確かめる

const html = '<div></div><script>window.labRecord && window.labRecord.load()</script>';
const recordNeeds = JSON.stringify([{ kind: "record", what: "家の寸法", why: "次の買い物で呼び出すため" }]);
const ID = "AbCdEfGhIjKl_-12";

function addProject(opts: { needs?: string | null; needsDone?: number } = {}): number {
  return Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, needs, needs_done) VALUES ('t', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', ?, ?)")
    .run(opts.needs ?? null, opts.needsDone ?? 0).lastInsertRowid);
}
const row = (id: number) => db().prepare("SELECT id, needs, needs_done FROM projects WHERE id = ?").get(id) as { id: number; needs: string | null; needs_done: number };

test("数の配列の形: 1〜20個の数か null だけ（文・大きすぎる数・無限は受け付けない）", () => {
  assert.deepEqual(toolRecordValuesOf([72.5, null, 0]), [72.5, null, 0]);
  for (const bad of [[], "1", [1, "2"], [Infinity], [1_000_001], Array.from({ length: TOOL_RECORD_FIELDS_MAX + 1 }, () => 1), [{}], [true]]) {
    assert.equal(toolRecordValuesOf(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(toolRecordOpOf({ op: "save", values: [1] }), { op: "save", values: [1] });
  assert.deepEqual(toolRecordOpOf({ op: "load" }), { op: "load" });
  assert.equal(toolRecordOpOf({ op: "save", values: ["幅"] }), null);
  assert.equal(toolRecordOpOf({ op: "delete" }), null);
});

test("URL の番号: #k=16文字だけを読む", () => {
  assert.equal(recordIdFromHash(`#k=${ID}`), ID);
  for (const bad of ["", "#k=short", `#k=${ID}x`, `#x=${ID}`, `#k=${ID.slice(0, 15)}!`]) assert.equal(recordIdFromHash(bad), null, bad);
});

test("保存のあとの URL: 答えを待つ間に # のあとだけ変わったら、ページの URL を書き換えない", () => {
  const a = "AAAAAAAAAAAAAAAA", b = "BBBBBBBBBBBBBBBB", n = "CCCCCCCCCCCCCCCC";
  const page = "https://hitoride.vercel.app/tool?x=1";
  // 何も変わっていなければ書き換える（番号のない URL・前の番号の URL とも、# より前に新しい番号を付ける）
  assert.deepEqual(recordSaveUrl(page, page, n), { url: `${page}#k=${n}`, replace: true });
  assert.deepEqual(recordSaveUrl(`${page}#k=${a}`, `${page}#k=${a}`, n), { url: `${page}#k=${n}`, replace: true });
  // 同じツールの別の #k リンクへ移った・番号を外した: 移った先を上書きしない（呼び出す URL は返す）
  assert.deepEqual(recordSaveUrl(`${page}#k=${a}`, `${page}#k=${b}`, n), { url: `${page}#k=${n}`, replace: false });
  assert.deepEqual(recordSaveUrl(page, `${page}#k=${b}`, n), { url: `${page}#k=${n}`, replace: false });
  assert.deepEqual(recordSaveUrl(`${page}#k=${a}`, page, n), { url: `${page}#k=${n}`, replace: false });
  // 別のページへ移った
  assert.equal(recordSaveUrl(page, "https://hitoride.vercel.app/other", n).replace, false);
});

test("サーバーの答えの形: 決まった形のときだけ受け取り、ほかは failed", () => {
  assert.deepEqual(toolRecordServerAnswerOf({ ok: true, op: "save", id: ID }, "save"), { id: ID });
  assert.deepEqual(toolRecordServerAnswerOf({ ok: true, op: "load", id: ID, values: [1, null] }, "load"), { id: ID, values: [1, null] });
  assert.equal(toolRecordServerAnswerOf({ ok: true, op: "load", id: ID, values: ["x"] }, "load"), "failed");
  assert.equal(toolRecordServerAnswerOf({ ok: true, op: "save", id: "bad" }, "save"), "failed");
  assert.equal(toolRecordServerAnswerOf({ ok: true, op: "load", id: ID, values: [1] }, "save"), "failed");
  assert.equal(toolRecordServerAnswerOf({ ok: false, reason: "none" }, "load"), "none");
  assert.equal(toolRecordServerAnswerOf({ ok: false, reason: "weird" }, "load"), "failed");
  assert.equal(toolRecordServerAnswerOf(null, "load"), "failed");
});

test("ページの中継: 答えは頼みに付いてきた通り道でだけ返し、形が違えば invalid、中継しないときは unavailable", async () => {
  const ask = (op: unknown, askRecord?: (op: ToolRecordOp) => Promise<ToolRecordAnswer>) => {
    const ch = new MessageChannel();
    const got = new Promise<unknown>((ok) => { ch.port1.onmessage = (e) => ok(e.data); });
    relayToolRecord({ data: { __lab: "record", op }, ports: [ch.port2], source: {} }, askRecord, new WeakSet());
    return got.finally(() => ch.port1.close());
  };
  assert.deepEqual(await ask({ op: "load" }), { ok: false, reason: "unavailable" });
  assert.deepEqual(await ask({ op: "save", values: ["x"] }, async () => ({ ok: false, reason: "failed" })), { ok: false, reason: "invalid" });
  assert.deepEqual(await ask({ op: "load" }, async () => ({ ok: true, op: "load", id: ID, values: [1] })), { ok: true, op: "load", id: ID, values: [1] });
  assert.equal(relayToolRecord({ data: { __lab: "shared" }, ports: [], source: {} }, undefined, new WeakSet()), false);
});

test("サーバー: 保存は Cookie の番号があるときだけ、サーバーが作った番号で書く。読み出しは番号の形を見てから読み、断られたら理由を返す", async () => {
  assert.equal(TOOL_RECORD_LIVE, true);
  const saved: unknown[] = [];
  const deps = (over: Partial<ToolRecordDeps> = {}): ToolRecordDeps => ({
    live: true,
    ip: { hash: "h", day: "2026-11-30" },
    newId: () => ID,
    save: async (r) => { saved.push(r); return "ok"; },
    load: async (r) => (r.id === ID ? [80, null] : "none"),
    ...over,
  });
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, op: { op: "save", values: [80, null] } }, "v-1", deps()), { ok: true, op: "save", id: ID });
  assert.deepEqual(saved, [{ slug: "p81", version: 2, id: ID, values: [80, null], visitorId: "v-1", ipHash: "h", ipDay: "2026-11-30" }]);
  // 本文に id を書いても、サーバーが作った番号を使う
  saved.length = 0;
  await answerToolRecord({ slug: "p81", version: 2, id: "ZZZZZZZZZZZZZZZZ", op: { op: "save", values: [1] } }, "v-1", deps());
  assert.equal((saved[0] as { id: string }).id, ID);
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, op: { op: "save", values: [1] } }, null, deps()), { ok: false, reason: "invalid" });
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, op: { op: "save", values: [1] } }, "v-1", deps({ save: async () => "limit" })), { ok: false, reason: "limit" });
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, op: { op: "save", values: [1] } }, "v-1", deps({ live: false })), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, id: ID, op: { op: "load" } }, null, deps()), { ok: true, op: "load", id: ID, values: [80, null] });
  assert.deepEqual(await answerToolRecord({ slug: "p81", version: 2, id: "bad", op: { op: "load" } }, null, deps()), { ok: false, reason: "none" });
  assert.deepEqual(await answerToolRecord({ slug: "P81!", version: 2, id: ID, op: { op: "load" } }, null, deps()), { ok: false, reason: "invalid" });
});

test("使ってよい案件: 記録が要る案件を人が「済み」にしたときだけ。公開の中身には、そのときツールが labRecord を使うときだけ印を入れる", () => {
  assert.equal(NEED_KINDS.record.ready, true);
  const ok = addProject({ needs: recordNeeds, needsDone: 1 });
  const notDone = addProject({ needs: recordNeeds, needsDone: 0 });
  const other = addProject({ needs: JSON.stringify([{ kind: "store", what: "投票", why: "" }]), needsDone: 1 });
  assert.equal(recordAllowed(row(ok)), true);
  assert.equal(recordAllowed(row(notDone)), false);
  assert.equal(recordAllowed(row(other)), false);
  assert.deepEqual(withToolAi(row(ok), { tool: { html } }).tool, { html, record: true });
  assert.deepEqual(withToolAi(row(ok), { tool: { html: "<div></div>" } }).tool, { html: "<div></div>" });
  // AI が書いた中身に紛れた印は外す
  assert.deepEqual(withToolAi(row(notDone), { tool: { html, record: true } }).tool, { html });
});

test("機械のチェックと作るときの決まり: 許していない案件で labRecord を使うと止め、許した案件だけに決まりを渡す。公開サイトは印が true のときだけ読む", () => {
  assert.equal(usesToolRecord(html), true);
  assert.ok(staticToolIssues(html).some((i) => i.includes("window.labRecord")));
  assert.ok(!staticToolIssues(html, false, { record: true }).some((i) => i.includes("window.labRecord")));
  assert.ok(toolRules(null, false, null, false, false, null, true).includes("window.labRecord.save"));
  assert.ok(!toolRules(null).includes("labRecord"));
  const lp = { headline: "h", sub: "s", problem: "p", solution: "s", cta: "c" };
  assert.equal(normalizeLp({ ...lp, tool: { html, shareText: "s", record: true } })?.tool?.record, true);
  assert.equal(normalizeLp({ ...lp, tool: { html, shareText: "s", record: "yes" } })?.tool?.record, undefined);
  assert.ok(wrapToolHtml(html).includes("window.labRecord="));
});

// ページ（ToolFrame）の代わり: 記録の頼みに通り道で答え、ready-ask には ping を返す
const PARENT = `window.got = []; addEventListener("message", function (e) {
  var d = e.data || {}, f = document.getElementById("f").contentWindow;
  if (e.source !== f) return;
  if (d.__lab === "record" && e.ports[0]) { e.ports[0].postMessage({ ok: true, op: "load", id: "${ID}", values: [80, null] }); e.ports[0].close(); }
  if (d.__lab === "ready-ask") f.postMessage({ __lab: "ping" }, "*");
  if (d.__lab === "got") window.got.push(d.a);
});`;
// 読み込みが終わってから呼ぶツール（開いてすぐ呼ぶツールは、tests/toolGates.test.ts で確かめる）
const startLoad = '<script>addEventListener("DOMContentLoaded", function () { window.labRecord.load().then(function (a) { parent.postMessage({ __lab: "got", a: a }, "*"); }); });</script>';

test("起動時の load(): ページが受け取れるようになる前に頼んでも、預かって ping のあとに送るので、値が戻る（PR #269 の ai-review の指摘）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    const want = [{ ok: true, op: "load", id: ID, values: [80, null] }];
    // ① 枠が先に読み込まれて load() を頼み、ページはあとから受け取り口を付けて ping を送る（ToolFrame の useEffect が遅れたとき）
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe>`);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(startLoad));
    await page.waitForTimeout(500);
    await page.evaluate(`${PARENT} document.getElementById("f").contentWindow.postMessage({ __lab: "ping" }, "*");`);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate("window.got"), want);
    // ② ページが先に受け取り口を付け、最初の ping は枠が読み込まれる前で届かなかった（枠の ready-ask にページが ping を返す）
    await page.setContent(`<iframe id="f" sandbox="allow-scripts"></iframe>`);
    await page.evaluate(PARENT);
    await page.locator("#f").evaluate((el, h) => { (el as HTMLIFrameElement).srcdoc = h; }, wrapToolHtml(startLoad));
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate("window.got"), want);
  } finally {
    await browser.close();
  }
});
