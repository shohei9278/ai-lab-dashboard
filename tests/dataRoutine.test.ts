import "./setup";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/api/data-jobs/[id]/route";
import { DATA_AUTO_COMMENT, DATA_ROUTINE_PER_DAY, autoDataRoutine, dataAutoOk, dataRequestText, dataRoutineConfigured, dataTokenOk, dataWait, submitRoutineData } from "../src/lib/dataRoutine";
import { db, getSettings, saveSettings, type ApprovalRow } from "../src/lib/db";
import { cleanSources, dataFactsText, type DeepSpec } from "../src/lib/deep";
import { decide, uploadDeepData } from "../src/lib/loop";
import { autoWork, routinesWorking } from "../src/lib/toolRoutine";
import { pendingApprovals, pendingCount } from "../src/lib/views";
import { proxy } from "../src/proxy";

// じっくり案件のデータを、クラウドの Claude Code（ルーティン「案件のデータを作る」）に作ってもらう（12/9 に運営者が決めた）

const LAB = "d".repeat(40);
const KEY = "job-key"; // 頼むときに渡す合い札
const KEY_HASH = crypto.createHash("sha256").update(KEY).digest("hex");
const SPEC: DeepSpec = {
  fields: [{ key: "name", label: "星の名前", kind: "fact" }, { key: "ly", label: "距離（光年）", kind: "fact" }], groups: ["a"], per_group: "", note: "星の一覧",
  sources: [{ name: "星の表", url: "https://example.org/stars", license: "", use: "距離" }], goal: "4〜100年前のどの年にも1件以上",
};
const SRC = { name: "星の表", url: "https://example.org/stars", license: "CC BY-SA 4.0", use: "距離" };
const GOOD = { rows: [{ name: "ベガ", ly: 25 }, { name: "アルタイル", ly: 16.7 }], sources: [SRC], checks: "2件。5年前は抜け", credit: "星のデータ: 星の表（CC BY-SA 4.0）を加工" };

beforeEach(() => {
  process.env.CLAUDE_DATA_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01DATA/fire";
  process.env.CLAUDE_DATA_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = LAB;
  process.env.LAB_TOOL_TOKEN = "t".repeat(40);
  db().prepare("DELETE FROM approvals").run();
  db().prepare("DELETE FROM events").run();
});

function waitingCase(spec: DeepSpec = SPEC, extra: object = {}) {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_need) VALUES ('あの年の光', 't', 'p', '生まれた年の星の光を見る', 'h', 'r', 'idea', 'claude', 'tool', 1, '星の一覧')").run().lastInsertRowid);
  const specId = Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows, status) VALUES (?, ?, '[]', 'spec')").run(pid, JSON.stringify(spec)).lastInsertRowid);
  const id = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'data', 'x', 'r', ?)").run(pid, JSON.stringify({ specId, waiting: "routine", jobKey: KEY_HASH, ...extra })).lastInsertRowid);
  return { pid, specId, id };
}
const specOfId = (id: number) => JSON.parse((db().prepare("SELECT spec FROM deep_data WHERE id = ?").get(id) as { spec: string }).spec) as DeepSpec;
const row = (id: number) => db().prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_DATA" }), { status: 200 }); };
const params = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const post = (id: number, body: unknown, token = LAB, key = KEY) => POST(new Request(`http://x/api/data-jobs/${id}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "x-job-key": key }, body: JSON.stringify(body) }), params(id));
const get = (id: number, key = KEY) => GET(new Request(`http://x/api/data-jobs/${id}`, { headers: { authorization: `Bearer ${LAB}`, "x-job-key": key } }), params(id));
const keyOf = (call: string) => /合い札: ([0-9a-f]{48})/.exec((JSON.parse(call) as { text: string }).text)![1];

test("データのルーティン: 合言葉は32文字以上で、ツール用の合言葉では入れない。同じ値を使い回すと、つながっていない扱いになる", async () => {
  assert.equal(dataRoutineConfigured(), true);
  assert.equal(dataTokenOk(`Bearer ${LAB}`), true);
  assert.equal(dataTokenOk(`Bearer ${process.env.LAB_TOOL_TOKEN}`), false);
  const { id } = waitingCase();
  assert.equal((await post(id, GOOD, process.env.LAB_TOOL_TOKEN)).status, 401);
  process.env.LAB_TOOL_TOKEN = LAB;
  assert.equal(dataRoutineConfigured(), false);
  assert.equal(dataTokenOk(`Bearer ${LAB}`), false);
  process.env.LAB_TOOL_TOKEN = "t".repeat(40);
  process.env.LAB_DATA_TOKEN = "short";
  assert.equal(dataTokenOk("Bearer short"), false);
});

test("データのルーティン: 入口は Bearer の付いた POST だけ通す", async () => {
  process.env.DASHBOARD_PASSWORD = "pw";
  try {
    const call = async (headers: Record<string, string>) => (await proxy(new NextRequest("http://x/api/data-jobs/1", { method: "POST", headers }))).status;
    assert.equal(await call({ authorization: "Bearer a" }), 200);
    assert.equal(await call({}), 403);
  } finally { delete process.env.DASHBOARD_PASSWORD; }
});

test("データのルーティン: 頼んでいる間は、人の判断待ちに数えず、作業中として出る。依頼文に項目・抜けてはいけないもの・表・修正の指示が入る", async () => {
  const { id, pid } = waitingCase(SPEC, { comment: "名前は日本語で" });
  assert.equal(pendingCount(), 0);
  const calls: string[] = [];
  assert.equal(await autoDataRoutine({ fetchImpl: fire(calls) }), 1);
  assert.match(calls[0], new RegExp(`データの番号: ${id}`));
  assert.doesNotMatch(calls[0], new RegExp(LAB));
  assert.equal(await autoDataRoutine({ fetchImpl: fire(calls) }), 0); // 作業中は重ねて頼まない
  assert.ok(routinesWorking().some((r) => r.id === pid && /データ/.test(r.what)));
  const wait = pendingApprovals(pid, true)[0].data!.wait!;
  assert.ok(wait.kind === "routine" && wait.working && wait.url === "https://claude.ai/code/session_DATA");
  const text = await (await get(id, keyOf(calls[0]))).text();
  for (const re of [/ly: 距離（光年）/, /どの年にも1件以上/, /https:\/\/example\.org\/stars/, /名前は日本語で/]) assert.match(text, re);
  assert.equal(text, dataRequestText(row(id)));
});

test("データのルーティン: 入れたデータは、出どころと確かめたことを付けて人の確認に出る。承認するまで使われず、2回は入れられない", async () => {
  const { id, pid } = waitingCase();
  const res = await post(id, GOOD);
  assert.equal(res.status, 202);
  assert.equal((await post(id, GOOD)).status, 404);
  assert.equal(pendingCount(), 1);
  const d = pendingApprovals(pid, true)[0].data!;
  assert.equal(d.count, 2);
  assert.equal(d.from!.sources[0].license, "CC BY-SA 4.0");
  assert.equal(d.from!.credit, GOOD.credit);
  assert.equal(d.wait, undefined);
  const saved = db().prepare("SELECT status, rows FROM deep_data WHERE id = ?").get(dataWait(row(id).payload).dataId!) as { status: string; rows: string };
  assert.notEqual(saved.status, "approved");
  assert.equal((JSON.parse(saved.rows) as { ly: number }[])[0].ly, 25); // 数は数のまま
  // 来訪者には、出どころも中身の例も渡さない
  const g = pendingApprovals(pid, false)[0].data!;
  assert.equal(g.from, undefined);
  assert.equal(g.sample, undefined);
});

test("データのルーティン: 形が合わないもの・出どころや条件のないもの・確かめのないものは、理由を返して受け取らない", async () => {
  const { id } = waitingCase();
  const before = row(id).payload;
  for (const [body, re] of [
    [{ ...GOOD, rows: [] }, /rows/], [{ ...GOOD, rows: [{ name: "ベガ" }] }, /形に合わない行が1件/], [{ ...GOOD, rows: [GOOD.rows[0], GOOD.rows[0]] }, /重なり/],
    [{ ...GOOD, sources: [] }, /出どころ/], [{ ...GOOD, sources: [{ ...SRC, license: "" }] }, /license/], [{ ...GOOD, sources: [{ ...SRC, url: "http://example.org" }] }, /url/],
    [{ ...GOOD, checks: "" }, /checks/], [{ ...GOOD, sources: SRC }, /配列/], [{ failed: "x", sources: SRC }, /配列/], [[], /JSON の形/],
  ] as [unknown, RegExp][]) {
    const res = await post(id, body);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, re);
  }
  assert.equal(row(id).payload, before);
  // 元になる表がないデータ（見立て）は、出どころなしでも入れられる
  const view = waitingCase({ ...SPEC, sources: [] });
  assert.equal((await post(view.id, { ...GOOD, sources: [] })).status, 202);
});

test("データのルーティン: 作れないと返ってきたら、見つけた表のリンクを付けて人に回す。データなしでは承認できない", async () => {
  const { id, pid } = waitingCase();
  const res = await post(id, { failed: "登録が要る", sources: [{ name: "天文台の表", url: "https://example.org/t", license: "", use: "画面から CSV を保存" }] });
  assert.equal(res.status, 202);
  assert.equal(pendingCount(), 1);
  const d = pendingApprovals(pid, true)[0].data!;
  assert.ok(d.wait?.kind === "human" && /登録が要る/.test(d.wait.failed!));
  assert.equal(d.sources![0].name, "天文台の表");
  await assert.rejects(async () => decide(id, "approve"));
  assert.equal(row(id).status, "pending");
  assert.equal((await post(id, GOOD)).status, 404); // 人に回したあとは、ルーティンからは入れられない
});

test("データのルーティン: 2回頼んで入らなければ人に回す。1日に頼む数も守る", async () => {
  const { id } = waitingCase();
  const calls: string[] = [];
  const t = Date.now(), h = 3600_000;
  await autoDataRoutine({ fetchImpl: fire(calls), now: t });
  await autoDataRoutine({ fetchImpl: fire(calls), now: t + 3 * h });
  assert.equal(calls.length, 2);
  await autoDataRoutine({ fetchImpl: fire(calls), now: t + 6 * h });
  assert.equal(calls.length, 2);
  assert.equal(dataWait(row(id).payload).waiting, "human");
  assert.equal(autoWork(row(id)), false);
  waitingCase();
  for (let i = 0; i < DATA_ROUTINE_PER_DAY; i++) db().prepare("INSERT INTO events (actor, kind, message) VALUES ('system', 'data-routine', 'x')").run();
  assert.equal(await autoDataRoutine({ fetchImpl: fire(calls) }), 0);
});

test("データのルーティン: 合い札を持つ作業だけが読み書きできる。まだ頼んでいない依頼・別の依頼・頼み直したあとの前の作業は断る", async () => {
  const waiting = waitingCase(SPEC, { jobKey: undefined });
  assert.deepEqual([(await get(waiting.id)).status, (await post(waiting.id, GOOD)).status, (await post(waiting.id, GOOD, LAB, "")).status], [404, 404, 404]);
  const other = waitingCase(SPEC, { jobKey: undefined });
  const calls: string[] = [];
  const t = Date.now();
  await autoDataRoutine({ fetchImpl: fire(calls), now: t });
  const first = keyOf(calls[0]);
  assert.doesNotMatch(row(waiting.id).payload!, new RegExp(first)); // 合い札そのものは残さない
  assert.deepEqual([(await get(waiting.id, first)).status, (await get(other.id, first)).status], [200, 404]);
  await autoDataRoutine({ fetchImpl: fire(calls), now: t + 3 * 3600_000 });
  const second = keyOf(calls[1]);
  assert.notEqual(first, second);
  assert.deepEqual([(await post(waiting.id, GOOD, LAB, first)).status, (await post(waiting.id, GOOD, LAB, second)).status], [404, 202]);
});

test("データのルーティン: 起動できなければ後ろの依頼を先に頼み、3回続いたら人に回す。設定の間違い（400番台）は、すぐ人に回す", async () => {
  const a = waitingCase(), b = waitingCase();
  const t = Date.now(), wait = 31 * 60_000;
  const bad = (status: number) => async () => new Response("no", { status });
  assert.equal(await autoDataRoutine({ fetchImpl: bad(500), now: t }), 0);
  assert.deepEqual([row(a.id).routine_tries, row(a.id).routine_at, dataWait(row(a.id).payload).jobKey, autoWork(row(a.id))], [0, null, undefined, true]); // 頼んだ数に数えない
  const calls: string[] = [];
  assert.equal(await autoDataRoutine({ fetchImpl: fire(calls), now: t + 60_000 }), 1);
  assert.match(calls[0], new RegExp(`データの番号: ${b.id}`));
  db().prepare("DELETE FROM approvals WHERE id = ?").run(b.id);
  await autoDataRoutine({ fetchImpl: bad(429), now: t + wait });
  assert.equal(dataWait(row(a.id).payload).waiting, "routine");
  await autoDataRoutine({ fetchImpl: async () => { throw new Error("network"); }, now: t + 2 * wait });
  const w = dataWait(row(a.id).payload);
  assert.deepEqual([w.waiting, w.fireErrors, w.fireRetryAt], ["human", undefined, undefined]);
  assert.match(w.failed!, /起動できませんでした（つながらない・3回）/);
  const c = waitingCase();
  await autoDataRoutine({ fetchImpl: bad(401), now: t + 2 * wait });
  assert.match(dataWait(row(c.id).payload).failed!, /応答 401・1回/);
  assert.equal(pendingCount(), 2);
});

test("データのルーティン: 読んでいる間に人が先に入れた依頼は 404 を返し、表の候補も書き換えない。大きすぎる本文は、途中で読むのをやめる", async () => {
  const { id, specId } = waitingCase();
  // 本文を送り終える前に、人がデータを入れる
  const slow = (body: object, then: () => void) => new ReadableStream<Uint8Array>({ pull(c) { then(); c.enqueue(new TextEncoder().encode(JSON.stringify(body))); c.close(); } }, { highWaterMark: 0 });
  const send = (jobId: number, body: ReadableStream<Uint8Array>) => POST(new Request(`http://x/api/data-jobs/${jobId}`, { method: "POST", headers: { authorization: `Bearer ${LAB}`, "x-job-key": KEY }, body, duplex: "half" } as RequestInit), params(jobId));
  const other = { failed: "だめ", sources: [{ ...SRC, name: "別の表" }] };
  assert.equal((await send(id, slow(other, () => { uploadDeepData(id, JSON.stringify([{ name: "ベガ", ly: 25 }])); }))).status, 404);
  assert.equal((JSON.parse((db().prepare("SELECT spec FROM deep_data WHERE id = ?").get(specId) as { spec: string }).spec) as DeepSpec).sources![0].name, "星の表");
  const big = waitingCase();
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(c) { sent++; c.enqueue(new Uint8Array(1_000_000)); } }, { highWaterMark: 0 });
  assert.equal((await send(big.id, endless)).status, 413);
  assert.ok(sent <= 7);
});

test("データのルーティン: 先に人が入れたら、ルーティンのものは受け取らない。人が書いた出典は、設計書と依頼文に渡る", async () => {
  const { id, pid } = waitingCase();
  assert.equal(uploadDeepData(id, JSON.stringify([{ name: "ベガ", ly: 25 }]), "出典: 星の表"), 1);
  assert.equal((await post(id, GOOD)).status, 404);
  const d = pendingApprovals(pid, true)[0].data!;
  assert.equal(d.from!.credit, "出典: 星の表");
  assert.equal(d.goal, SPEC.goal);
  const saved = db().prepare("SELECT spec, rows FROM deep_data WHERE id = ?").get(d.id!) as { spec: string; rows: string };
  const text = dataFactsText({ spec: JSON.parse(saved.spec), rows: JSON.parse(saved.rows) });
  assert.match(text, /1件/);
  assert.match(text, /出典: 星の表/);
});

test("公開の表の候補: https でない URL は消し、名前のないものは捨て、5つまで", () => {
  assert.deepEqual(cleanSources([{ name: "a", url: "javascript:alert(1)" }, { url: "https://x.example" }, "x"]), [{ name: "a", url: "", license: "", use: "" }]);
  assert.equal(cleanSources(Array.from({ length: 9 }, () => SRC)).length, 5);
  assert.deepEqual(cleanSources(null), []);
});

test("データの作り方: つながっていればクラウドに頼み、つながっていなければ、表のあるものは人に入れてもらう。API の AI に中身を書かせるのは、表がないときだけ", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol" });
  let sources: unknown[] = [], calls = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls++;
    const out = /"groups"|グループは/.test(String(init?.body)) ? { ...SPEC, per_group: "主な星", sources, from: { checks: "うそ" }, check: { id: "name", order: "ly", value: "nope" } } : { rows: GOOD.rows };
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(out), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const revise = async (draft = false) => {
    const { id, pid } = waitingCase();
    if (draft) { // 前の版のデータがある確認待ち（ルーティンが入れたもの）
      const dataId = Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows) VALUES (?, ?, ?)").run(pid, JSON.stringify(SPEC), JSON.stringify(GOOD.rows)).lastInsertRowid);
      db().prepare("UPDATE approvals SET payload = ? WHERE id = ?").run(JSON.stringify({ dataId }), id);
    }
    calls = 0;
    await decide(id, "revise", "作り直す");
    return dataWait((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND status = 'pending'").get(pid) as { payload: string }).payload);
  };
  try {
    sources = [];
    const cloud = await revise(); // 表がないデータも、つながっていればクラウドに頼む
    assert.deepEqual([cloud.waiting, cloud.comment, cloud.dataId, cloud.prevDataId, calls], ["routine", "作り直す", undefined, undefined, 1]);
    const again = await revise(true); // 前の版があれば、それを元に直してもらう
    assert.ok(again.prevDataId);
    assert.deepEqual(JSON.parse((db().prepare("SELECT rows FROM deep_data WHERE id = ?").get(again.prevDataId) as { rows: string }).rows), GOOD.rows);
    assert.deepEqual(specOfId(again.specId!).check, { id: "name", order: "ly" }); // 確かめの指定は、項目にある key だけ残す
    const w = waitingCase(SPEC, { prevDataId: again.prevDataId }); // 新しい下書きが届く前に指示し直しても、前の版を引き継ぐ
    await decide(w.id, "revise", "もう一度");
    assert.equal(dataWait((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND status = 'pending'").get(w.pid) as { payload: string }).payload).prevDataId, again.prevDataId);
    delete process.env.CLAUDE_DATA_ROUTINE_FIRE_URL;
    sources = SPEC.sources!;
    const human = await revise(true);
    assert.deepEqual([human.waiting, human.dataId, human.prevDataId, calls], ["human", undefined, undefined, 1]); // 人が入れるときは前の版を渡さない
    sources = [];
    const api = await revise();
    assert.ok(api.dataId && !api.waiting && calls >= 2);
    const spec = JSON.parse((db().prepare("SELECT spec FROM deep_data WHERE id = ?").get(api.dataId) as { spec: string }).spec) as DeepSpec;
    assert.equal(spec.from, undefined); // AI が書いた「確かめたこと」は残さない
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("データのルーティン: 例外の理由がなく・残った抜けを空と書き・作り直しでないデータは、人の確認を待たずに自動で承認する（12/27）", async () => {
  // 条件そのもの
  assert.equal(dataAutoOk({ explained: {}, gaps: [], revising: false }), true);
  assert.equal(dataAutoOk({ explained: {}, gaps: undefined, revising: false }), false); // 残った抜けを書いていない
  assert.equal(dataAutoOk({ explained: {}, gaps: ["5年前の星がない"], revising: false }), false);
  assert.equal(dataAutoOk({ explained: { "跳ね:a:1→2": "理由" }, gaps: [], revising: false }), false);
  assert.equal(dataAutoOk({ explained: {}, gaps: [], revising: true }), false);
  // 依頼文で、残った抜け（gaps）を必ず書くよう伝える
  const { id: rid } = waitingCase();
  assert.match(dataRequestText(row(rid)), /"gaps": \[\]/);
  assert.match(dataRequestText(row(rid)), /1件100文字まで・20件まで/);
  assert.match(dataRequestText(row(rid)), /運営者の確認を待たずに/);
  // 作り直しの依頼では、自動では作り始めないと伝える（実際の動きと食い違わないように）
  const { id: rrid } = waitingCase(SPEC, { comment: "距離を直して" });
  assert.match(dataRequestText(row(rrid)), /作り直しなので、入れたデータは運営者が確かめます/);
  assert.doesNotMatch(dataRequestText(row(rrid)), /運営者の確認を待たずに/);
  // 自動で承認するときは、承認の関数を呼び、人に知らせない
  const { id } = waitingCase();
  const called: [number, string][] = [];
  const r = submitRoutineData(row(id), { ...GOOD, gaps: [] }, { approve: async (aid, comment) => { called.push([aid, comment]); } });
  assert.deepEqual(r, { rows: 2, autoStarted: true });
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual(called, [[id, DATA_AUTO_COMMENT]]);
  assert.ok((db().prepare("SELECT message FROM events WHERE kind = 'deep-data-auto'").all() as { message: string }[]).some((e) => e.message.includes("自動で承認しました")));
  // 承認に失敗したら、人の確認に残す（承認待ちはそのまま）
  const { id: fid } = waitingCase();
  const f = submitRoutineData(row(fid), { ...GOOD, gaps: [] }, { approve: async () => { throw new Error("緊急停止中"); } });
  assert.equal(f.autoStarted, true); // 始めたことを返す（終わりは待たない）
  await new Promise((ok) => setImmediate(ok));
  assert.equal(row(fid).status, "pending");
  assert.ok((db().prepare("SELECT message FROM events WHERE kind = 'deep-data-auto'").all() as { message: string }[]).some((e) => e.message.includes("自動で承認できませんでした（緊急停止中）")));
});

test("データのルーティン: 残った抜けがある・書いていない・作り直しのデータは、人の確認に出し、残った抜けを画面に出す", async () => {
  const never = async () => { throw new Error("呼ばれないはず"); };
  // 残った抜けがある
  const { id, pid } = waitingCase();
  assert.deepEqual(submitRoutineData(row(id), { ...GOOD, gaps: [" 5年前の星が\nない "] }, { approve: never }), { rows: 2, autoStarted: false });
  assert.deepEqual(pendingApprovals(pid, true)[0].data!.from!.gaps, ["5年前の星が ない"]);
  // 空白だけの項目・上限を超えるものは、切ったり消したりせずに理由を返す（[] と同じに見て自動で承認しないように）
  const { id: id5 } = waitingCase();
  assert.throws(() => submitRoutineData(row(id5), { ...GOOD, gaps: [" ", ""] }, { approve: never }), /空の項目/);
  assert.throws(() => submitRoutineData(row(id5), { ...GOOD, gaps: Array.from({ length: 21 }, (_, i) => `抜け${i}`) }, { approve: never }), /20件まで/);
  assert.throws(() => submitRoutineData(row(id5), { ...GOOD, gaps: ["あ".repeat(101)] }, { approve: never }), /100文字まで/);
  assert.equal(row(id5).status, "pending");
  // 書いていない（今までの形）
  const { id: id2 } = waitingCase();
  assert.equal(submitRoutineData(row(id2), GOOD, { approve: never }).autoStarted, false);
  assert.equal(pendingApprovals(row(id2).project_id, true)[0].data!.from!.gaps, undefined);
  // 運営者の修正の指示による作り直し
  const { id: id3 } = waitingCase(SPEC, { comment: "距離を直して" });
  assert.equal(submitRoutineData(row(id3), { ...GOOD, gaps: [] }, { approve: never }).autoStarted, false);
  // 明示した [] は記録に残し、書いていないものと区別できる
  assert.deepEqual(pendingApprovals(row(id3).project_id, true)[0].data!.from!.gaps, []);
  // 形の違う gaps は受け取らない
  const { id: id4 } = waitingCase();
  assert.throws(() => submitRoutineData(row(id4), { ...GOOD, gaps: "なし" }, { approve: never }), /gaps は/);
  assert.throws(() => submitRoutineData(row(id4), { ...GOOD, gaps: [1] }, { approve: never }), /gaps は/);
});
