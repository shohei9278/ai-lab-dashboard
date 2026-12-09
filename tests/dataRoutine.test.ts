import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/api/data-jobs/[id]/route";
import { DATA_ROUTINE_PER_DAY, autoDataRoutine, dataRequestText, dataRoutineConfigured, dataTokenOk, dataWait } from "../src/lib/dataRoutine";
import { db, getSettings, saveSettings, type ApprovalRow } from "../src/lib/db";
import { cleanSources, dataFactsText, type DeepSpec } from "../src/lib/deep";
import { decide, uploadDeepData } from "../src/lib/loop";
import { autoWork, routinesWorking } from "../src/lib/toolRoutine";
import { pendingApprovals, pendingCount } from "../src/lib/views";
import { proxy } from "../src/proxy";

// じっくり案件のデータを、クラウドの Claude Code（ルーティン「案件のデータを作る」）に作ってもらう（12/9 に運営者が決めた）

const LAB = "d".repeat(40);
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
  const id = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'data', 'x', 'r', ?)").run(pid, JSON.stringify({ specId, waiting: "routine", ...extra })).lastInsertRowid);
  return { pid, specId, id };
}
const row = (id: number) => db().prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_DATA" }), { status: 200 }); };
const params = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const post = (id: number, body: unknown, token = LAB) => POST(new Request(`http://x/api/data-jobs/${id}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), params(id));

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
  const text = await (await GET(new Request(`http://x/api/data-jobs/${id}`, { headers: { authorization: `Bearer ${LAB}` } }), params(id))).text();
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
    [{ ...GOOD, checks: "" }, /checks/], [[], /JSON の形/],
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
  // 起動に失敗した回は、頼んだ数に数えない
  db().prepare("DELETE FROM events").run();
  assert.equal(await autoDataRoutine({ fetchImpl: async () => new Response("no", { status: 500 }) }), 0);
  assert.ok((db().prepare("SELECT MAX(id) AS id FROM approvals").get() as { id: number }).id > id);
  assert.equal((db().prepare("SELECT routine_tries FROM approvals ORDER BY id DESC LIMIT 1").get() as { routine_tries: number }).routine_tries, 0);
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
    const out = /"groups"|グループは/.test(String(init?.body)) ? { ...SPEC, per_group: "主な星", sources, from: { checks: "うそ" } } : { rows: GOOD.rows };
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(out), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const revise = async () => {
    const { id, pid } = waitingCase();
    calls = 0;
    await decide(id, "revise", "作り直す");
    return dataWait((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND status = 'pending'").get(pid) as { payload: string }).payload);
  };
  try {
    sources = [];
    const cloud = await revise(); // 表がないデータも、つながっていればクラウドに頼む
    assert.deepEqual([cloud.waiting, cloud.comment, cloud.dataId, calls], ["routine", "作り直す", undefined, 1]);
    delete process.env.CLAUDE_DATA_ROUTINE_FIRE_URL;
    sources = SPEC.sources!;
    const human = await revise();
    assert.deepEqual([human.waiting, human.dataId, calls], ["human", undefined, 1]);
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
