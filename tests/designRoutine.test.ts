import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/api/design-jobs/[id]/route";
import { DESIGN_ROUTINE_PER_DAY, autoDesignRoutine, designJob, designRoutineExtra, designRoutineOn, dropDesignJobs, type DesignJob } from "../src/lib/designRoutine";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { decide, prepareLp } from "../src/lib/loop";
import { routinesWorking } from "../src/lib/toolRoutine";
import { pendingApprovals } from "../src/lib/views";
import { proxy } from "../src/proxy";

// ツールの設計書を、クラウドの Claude Code（ルーティン「案件の設計書を書く」）に書いてもらう（12/13 に運営者が決めた）

const LAB = "d".repeat(40);

beforeEach(() => {
  process.env.CLAUDE_DESIGN_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01DESIGN/fire";
  process.env.CLAUDE_DESIGN_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = LAB;
  process.env.LAB_TOOL_TOKEN = "t".repeat(40);
  saveSettings({ toolRoutineAuto: true, killSwitch: false });
  db().prepare("DELETE FROM design_jobs").run();
  db().prepare("DELETE FROM approvals").run();
  db().prepare("DELETE FROM events").run();
});

// 開発待ちのカードがある、ふつうのねらいのツールの案件（売りの瞬間が要らない）
function devCase() {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep) VALUES ('宝くじ開封機', 't', 'p', '100万円分を開ける', 'h', 'r', 'idea', 'claude', 'tool', 1)").run().lastInsertRowid);
  const card = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\n前の設計書", instruction: null })).lastInsertRowid);
  return { pid, card };
}
const jobOf = (pid: number) => db().prepare("SELECT * FROM design_jobs WHERE project_id = ? ORDER BY id DESC").get(pid) as DesignJob;
const devCards = (pid: number) => db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' AND status = 'pending'").all(pid) as { payload: string }[];
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const headers = (key: string) => ({ authorization: `Bearer ${LAB}`, "x-job-key": key });
const post = (id: number, key: string, body: unknown) => POST(new Request(`http://x/api/design-jobs/${id}`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }), params(id));
const get = (id: number, key: string) => GET(new Request(`http://x/api/design-jobs/${id}`, { headers: headers(key) }), params(id));
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_DESIGN" }), { status: 200 }); };
const keyOf = (call: string) => /合い札: ([0-9a-f]{48})/.exec((JSON.parse(call) as { text: string }).text)![1];

test("設計書のルーティン: 設計を直す指示は、API で書かずに依頼を残し、起動して、依頼文に書き方と足すことを渡す。入った設計書は開発待ちになる", async () => {
  const keep = globalThis.fetch;
  let apiCalls = 0;
  globalThis.fetch = (async () => { apiCalls++; throw new Error("API を呼んではいけない"); }) as typeof fetch;
  try {
    assert.equal(designRoutineOn(), true);
    const { pid, card } = devCase();
    await decide(card, "revise", "押しっぱなしで開け続ける作りにする");
    const j = jobOf(pid);
    assert.deepEqual([j.status, j.comment, j.prev, apiCalls, devCards(pid).length], ["waiting", "押しっぱなしで開け続ける作りにする", "## 一言で\n前の設計書", 0, 0]);

    const calls: string[] = [];
    assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 1);
    assert.match(calls[0], new RegExp(`設計書の番号: ${j.id}`));
    assert.doesNotMatch(calls[0], new RegExp(LAB));
    assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 0); // 書いている間は重ねて頼まない
    assert.ok(routinesWorking().some((r) => r.id === pid && /設計書/.test(r.what)));

    const key = keyOf(calls[0]);
    const text = await (await get(j.id, key)).text();
    assert.match(text, /## 書き方（API の設計担当に渡しているものと同じ指示）/);
    assert.match(text, /宝くじ開封機/);
    assert.match(text, /前の設計書/);
    assert.match(text, /押しっぱなしで開け続ける作りにする/);
    assert.ok(text.includes(designRoutineExtra()));
    assert.equal((await get(j.id, "wrong-key")).status, 404);

    assert.equal((await post(j.id, key, { design: "" })).status, 400); // 空の設計書は受け取らない
    assert.equal((await post(j.id, key, { design: "## 一言で\n新しい設計書" })).status, 400); // 指示で直すときは idea（null か {}）が要る
    const ok = await post(j.id, key, { design: "## 一言で\n新しい設計書\n## 書く前に確かめたこと\n1万箱を計算した", idea: null });
    assert.equal(ok.status, 202);
    assert.equal(designJob(j.id)!.status, "done");
    const cards = devCards(pid);
    assert.equal(cards.length, 1);
    assert.match((JSON.parse(cards[0].payload) as { design: string }).design, /1万箱を計算した/);
    assert.equal((await post(j.id, key, { design: "もう一度", idea: null })).status, 404); // 2回は入れられない
    assert.equal(apiCalls, 0);
  } finally {
    globalThis.fetch = keep;
  }
});

// #130（12/30）: チェックの直し（遊びを変えない縛り付き）の開発待ちに、運営者が設計書から書き直す指示を出したら、
// 運営者の指示は設計書の書き直しにだけ使われ、ツールを作る側には前のチェックの直しの指示だけが渡っていた
test("設計書のルーティン: 直す指示の付いた開発待ちを、運営者が指示で書き直すと、次の開発待ちの直す指示は運営者の指示が先頭で、前の指示は縛りを外して残す", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep) VALUES ('パリィ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1)").run().lastInsertRowid);
  const held = "公開の前のチェックで、次の問題が残りました。\n1. 押せるボタンが見つからない\n\n見た目と画面の使い方の直し（この直しでは、遊びの中身・ルール・操作を変えず、今の動きを壊さない）:\n1. 結果の瞬間の演出が弱い";
  const card = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\n前の設計書", instruction: held, heldFix: true })).lastInsertRowid);
  await decide(card, "revise", "相手を影絵にして、死んで覚える難しさにする");
  const j = jobOf(pid);
  assert.equal(j.comment, "相手を影絵にして、死んで覚える難しさにする");
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls) });
  assert.equal((await post(j.id, keyOf(calls[0]), { design: "## 一言で\n新しい設計書", idea: null })).status, 202);
  const cards = devCards(pid);
  assert.equal(cards.length, 1);
  const { instruction } = JSON.parse(cards[0].payload) as { instruction: string };
  assert.match(instruction, /^運営者の指示で、設計書を書き直しました。[\s\S]*\n相手を影絵にして、死んで覚える難しさにする\n/);
  assert.match(instruction, /縛りは外す/);
  assert.ok(instruction.endsWith(held)); // 前の指示（押せるボタンの直しなど）も、後ろに残す
  // 前の開発待ちに直す指示がなければ、運営者の指示だけを渡す
  const card2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\n前", instruction: null })).lastInsertRowid);
  db().prepare("UPDATE approvals SET status = 'revised' WHERE project_id = ? AND id <> ?").run(pid, card2);
  await decide(card2, "revise", "音を作り込む");
  assert.equal(jobOf(pid).instruction, "運営者の指示で、設計書を書き直しました。新しい設計書どおりに作り、次の運営者の指示を必ず満たしてください（今のツールがあれば、その動きや遊びの中身を変えてよい）:\n音を作り込む");
});

test("設計書のルーティン: 同じ案件で指示し直すと、前の依頼は置き換わり、前の合い札では入れられない", async () => {
  const { pid, card } = devCase();
  await decide(card, "revise", "1回目");
  const first = jobOf(pid);
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls) });
  const card2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "前", instruction: null })).lastInsertRowid);
  await decide(card2, "revise", "2回目");
  assert.equal(designJob(first.id)!.status, "gone");
  assert.equal(jobOf(pid).comment, "2回目");
  assert.equal((await post(first.id, keyOf(calls[0]), { design: "古い", idea: null })).status, 404);
});

test("設計書のルーティン: 2回頼んでも入らない・使わない設定になったときは、API の AI で書いて開発待ちにする", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol" });
  globalThis.fetch = (async () => new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ design: "## 一言で\nAPI の設計書", idea: null }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const { pid, card } = devCase();
    await decide(card, "revise", "直す");
    const j = jobOf(pid);
    const calls: string[] = [];
    const t0 = Date.now();
    await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 });
    await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 + 2 * 60 * 60 * 1000 }); // 時間がたっても入らないので頼み直す
    assert.equal(calls.length, 2);
    assert.equal(devCards(pid).length, 0);
    await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 + 4 * 60 * 60 * 1000 }); // 2回頼んでも入らない
    assert.equal(designJob(j.id)!.status, "done");
    assert.match((JSON.parse(devCards(pid)[0].payload) as { design: string }).design, /API の設計書/);
    assert.ok((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'design-routine-api'").get(pid) as { message: string }).message.includes("2回頼みましたが"));

    const b = devCase();
    await decide(b.card, "revise", "直す");
    saveSettings({ toolRoutineAuto: false });
    await autoDesignRoutine({ fetchImpl: fire(calls) });
    assert.equal(jobOf(b.pid).status, "done");
    assert.equal(calls.length, 2); // 使わない設定では起動しない
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: つながっていない（変数がない）間は、ルーティンに頼まず API で書く。書けなければ（AI を呼べないときも）これまでどおり元の開発待ちに戻す。見回りの依頼は、呼べるようになってから書く", async () => {
  delete process.env.CLAUDE_DESIGN_ROUTINE_FIRE_URL;
  assert.equal(designRoutineOn(), false);
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  saveSettings({ loopModel: "gpt-6.2-sol" });
  delete process.env.OPENAI_API_KEY; // 鍵がない = AI を呼べない（予算の上限と同じ扱い）
  try {
    const z = devCase();
    await assert.rejects(decide(z.card, "revise", "直す"));
    assert.deepEqual([jobOf(z.pid).status, jobOf(z.pid).routine_at, devCards(z.pid).length], ["failed", null, 1]);
    // 見回りの依頼（ルーティンで書けず API に回したもの）は、呼べない間は待ち、呼べるようになったら書く（開発待ちは1つだけ）
    const a = devCase();
    db().prepare("UPDATE approvals SET status = 'revised' WHERE id = ?").run(a.card);
    db().prepare("INSERT INTO design_jobs (project_id, status, comment, prev) VALUES (?, 'api', '直す', '前')").run(a.pid);
    await autoDesignRoutine();
    assert.deepEqual([jobOf(a.pid).status, jobOf(a.pid).api_at], ["api", 0]);
    process.env.OPENAI_API_KEY = "test";
    const api = slowApi("## 一言で\nあとで書いた設計書");
    api.release();
    globalThis.fetch = api.f;
    await autoDesignRoutine();
    assert.equal(jobOf(a.pid).status, "done");
    assert.equal(devCards(a.pid).length, 1);

    // 呼べたのに答えが壊れているなど、ほかの失敗は、これまでどおり投げ返して元の開発待ちに戻す
    globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
    const b = devCase();
    await assert.rejects(decide(b.card, "revise", "直す"));
    assert.equal(jobOf(b.pid).status, "failed");
    assert.equal(devCards(b.pid).length, 1);
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: 前の設計書を使う指示でも、書いている途中の古い依頼は置き換える。その場で書き終えたときに緊急停止なら保存せず、元の開発待ちに戻す", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol", toolRoutineAuto: false });
  const api = slowApi("## 一言で\n停止中に返った答え");
  globalThis.fetch = api.f;
  try {
    const { pid, card } = devCase();
    const running = decide(card, "revise", "直す"); // API で直接書き始める
    await new Promise((r) => setTimeout(r, 20));
    saveSettings({ killSwitch: true });
    api.release();
    await assert.rejects(running);
    saveSettings({ killSwitch: false });
    assert.deepEqual([jobOf(pid).status, devCards(pid).length], ["failed", 1]); // 保存せず、元の開発待ちに戻す

    // 前の設計書を使う改善の指示（設計を直さない）でも、書いている途中の古い依頼は置き換える
    const b = devCase();
    const old = Number(db().prepare("INSERT INTO design_jobs (project_id, status, comment) VALUES (?, 'waiting', '古い')").run(b.pid).lastInsertRowid);
    await prepareLp(b.pid, "ボタンを大きくする");
    assert.equal(designJob(old)!.status, "gone");
    assert.equal(devCards(b.pid).length, 2); // 前からある開発待ちと、改善の開発待ち
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model, toolRoutineAuto: true, killSwitch: false });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: 入口は Bearer の付いた POST だけ通し、合言葉が違えば断る", async () => {
  process.env.DASHBOARD_PASSWORD = "pw";
  try {
    const call = async (h: Record<string, string>) => (await proxy(new NextRequest("http://x/api/design-jobs/1", { method: "POST", headers: h }))).status;
    assert.equal(await call({ authorization: "Bearer a" }), 200);
    assert.equal(await call({}), 403);
  } finally { delete process.env.DASHBOARD_PASSWORD; }
  const { pid, card } = devCase();
  await decide(card, "revise", "直す");
  const j = jobOf(pid);
  assert.equal((await POST(new Request(`http://x/api/design-jobs/${j.id}`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" }), params(j.id))).status, 401);
});

// API の AI の答え（OpenAI の形）。release を呼ぶまで返さない
function slowApi(text: string) {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const f = (async () => { await gate; return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ design: text, idea: null }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } }); }) as typeof fetch;
  return { f, release: () => release() };
}

test("設計書のルーティン: API で書いている途中に新しい指示が来たら、古い答えは保存せず、書いている間は作業中に出す", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol", toolRoutineAuto: false });
  const api = slowApi("## 一言で\n古い答え");
  globalThis.fetch = api.f;
  try {
    const { pid, card } = devCase();
    saveSettings({ toolRoutineAuto: true });
    await decide(card, "revise", "古い指示");
    saveSettings({ toolRoutineAuto: false }); // 使わない設定にすると、API で書く
    const running = autoDesignRoutine();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(routinesWorking().some((r) => r.id === pid && /AI が設計書を書いています/.test(r.what)));
    dropDesignJobs(pid); // 新しい指示（API で直接書く道）が来た
    api.release();
    await running;
    assert.equal(devCards(pid).length, 0); // 古い答えは開発待ちにしない
    assert.equal(jobOf(pid).status, "gone");
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model, toolRoutineAuto: true });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: 緊急停止の間は何も変えない。API で書く依頼はルーティンに戻さず、止まったまま残ったものは拾い直す", async () => {
  const { pid, card } = devCase();
  await decide(card, "revise", "直す");
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls) });
  const before = jobOf(pid);
  saveSettings({ killSwitch: true });
  try {
    await autoDesignRoutine({ fetchImpl: fire(calls), now: Date.now() + 5 * 60 * 60 * 1000 });
    assert.deepEqual(jobOf(pid), before); // 合い札も状態もそのまま
  } finally { saveSettings({ killSwitch: false }); }

  // API で書く依頼（予算などで書けず、書き始めを取り消したもの）は、ルーティンを起動しない
  db().prepare("UPDATE design_jobs SET status = 'api', job_key = NULL, api_at = 0, routine_at = NULL, routine_tries = 0 WHERE id = ?").run(before.id);
  const keep = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("つながらない"); }) as typeof fetch;
  try {
    const n = calls.length;
    await autoDesignRoutine({ fetchImpl: fire(calls) });
    assert.equal(calls.length, n);
    assert.notEqual(jobOf(pid).status, "waiting");
  } finally { globalThis.fetch = keep; }
});

test("設計書のルーティン: API で書き始めたまま止まった依頼は、15分たてば拾い直して書く。止まっていない依頼は拾わない", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol" });
  let apiCalls = 0;
  const api = slowApi("## 一言で\n拾い直した設計書");
  api.release();
  globalThis.fetch = (async (...a: Parameters<typeof fetch>) => { apiCalls++; return api.f(...a); }) as typeof fetch;
  try {
    const { pid } = devCase();
    const t0 = 1_800_000_000_000;
    db().prepare("INSERT INTO design_jobs (project_id, status, comment, prev, api_at) VALUES (?, 'api', '直す', '前', ?)").run(pid, t0);
    await autoDesignRoutine({ now: t0 + 10 * 60 * 1000 }); // まだ書いている途中とみなす
    assert.equal(apiCalls, 0);
    await autoDesignRoutine({ now: t0 + 16 * 60 * 1000 });
    assert.equal(apiCalls, 1);
    assert.equal(jobOf(pid).status, "done");
    assert.match((JSON.parse(devCards(pid).at(-1)!.payload) as { design: string }).design, /拾い直した設計書/); // 前からある開発待ちのあとに足される
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: 緊急停止の間に入れようとしても、依頼と合い札を変えずに 503 で断る。止めたのを解けば入れられる", async () => {
  const { pid, card } = devCase();
  await decide(card, "revise", "直す");
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls) });
  const j = jobOf(pid);
  saveSettings({ killSwitch: true });
  try {
    assert.equal((await post(j.id, keyOf(calls[0]), { design: "## 一言で\n新しい", idea: null })).status, 503);
    assert.deepEqual(jobOf(pid), j);
    assert.equal(devCards(pid).length, 0);
  } finally { saveSettings({ killSwitch: false }); }
  assert.equal((await post(j.id, keyOf(calls[0]), { design: "## 一言で\n新しい", idea: null })).status, 202);
});

test("設計書のルーティン: API で直接書いている途中に新しい指示が来たら、古い答えは保存しない。API に回した依頼をクラウドが書いている間は、次を起動しない", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY, model: getSettings().loopModel };
  process.env.OPENAI_API_KEY = "test";
  saveSettings({ loopModel: "gpt-6.2-sol", toolRoutineAuto: false });
  const api = slowApi("## 一言で\n古い答え");
  globalThis.fetch = api.f;
  try {
    const { pid, card } = devCase();
    const old = decide(card, "revise", "古い指示"); // ルーティンを使わない設定なので、API で直接書き始める
    await new Promise((r) => setTimeout(r, 20));
    saveSettings({ toolRoutineAuto: true });
    const card2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "前", instruction: null })).lastInsertRowid);
    await decide(card2, "revise", "新しい指示"); // ルーティンに頼む依頼になる
    api.release();
    await old;
    assert.equal(devCards(pid).length, 0); // 古い答えは開発待ちにしない
    assert.equal(jobOf(pid).comment, "新しい指示");

    // クラウドが書いている途中で API に回しても、作業中の枠は空けない
    const calls: string[] = [];
    const t0 = Date.now();
    await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 });
    db().prepare("UPDATE design_jobs SET status = 'gone' WHERE project_id = ?").run(pid);
    const b = devCase();
    const card3 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(b.pid, JSON.stringify({ design: "前", instruction: null })).lastInsertRowid);
    await decide(card3, "revise", "別の案件");
    assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 + 60_000 }), 0);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = keep.fetch;
    saveSettings({ loopModel: keep.model, toolRoutineAuto: true });
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("設計書のルーティン: 置き換えた古い依頼をクラウドが書いている間は、次を起動しない。起動できたら、続けて起動できなかった数を0に戻す", async () => {
  const { pid, card } = devCase();
  await decide(card, "revise", "1回目");
  db().prepare("UPDATE design_jobs SET fire_errors = 2 WHERE project_id = ?").run(pid);
  const calls: string[] = [];
  const t0 = Date.now();
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 }), 1);
  assert.equal(jobOf(pid).fire_errors, 0);
  const card2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "前", instruction: null })).lastInsertRowid);
  await decide(card2, "revise", "2回目");
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 + 60_000 }), 0); // 古い依頼のクラウドの作業が終わるまで待つ
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls), now: t0 + 2 * 60 * 60 * 1000 }), 1);
  assert.equal(calls.length, 2);
});

// 書く前の下調べで、アイデアを直す・作らない方がよいと止める（12/13 に運営者が決めた）
// 最初の設計書の依頼（設計書がまだない案件）を作って、ルーティンに頼む
async function newDesignCase(title = "ビニール傘の一生スロット") {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep) VALUES (?, 't', 'p', 'リールを回す', 'h', 'r', 'idea', 'claude', 'tool', 1)").run(title).lastInsertRowid);
  await prepareLp(pid);
  const j = jobOf(pid);
  const calls: string[] = [];
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 1);
  return { pid, j, key: keyOf(calls[0]) };
}
const ideaCards = (pid: number) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = 'idea' ORDER BY id").all(pid) as { id: number; status: string; reason: string; payload: string | null }[];

test("設計書のルーティン: 最初の設計書では、下調べに合わせてアイデアを直して入れられる（指示がなくても）。形の違う idea は受け取らない", async () => {
  const { pid, j, key } = await newDesignCase();
  const text = await (await get(j.id, key)).text();
  assert.ok(text.includes(designRoutineExtra(true, true)));
  assert.match(text, /"idea": \{"title"/);
  assert.match(text, /\{"stop":"作らない方がよい理由"\}/);
  assert.equal((await post(j.id, key, { design: "## 一言で\nx", idea: { name: "違う項目名" } })).status, 400);
  const ok = await post(j.id, key, { design: "## 一言で\n止める場所を選ぶスロット\n## 書く前に確かめたこと\n押せば止まるだけだったので、止める間合いを選ばせる", idea: { solution: "3つのリールを、自分の間合いで1つずつ止める" } });
  assert.equal(ok.status, 202);
  assert.equal((db().prepare("SELECT solution FROM projects WHERE id = ?").get(pid) as { solution: string }).solution, "3つのリールを、自分の間合いで1つずつ止める");
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'idea-revise'").get(pid) as { message: string }).message, /下調べで分かったことに合わせて/);
  assert.equal(devCards(pid).length, 1);
  assert.equal(ideaCards(pid).length, 0);
});

test("設計書のルーティン: 下調べで止めると、運営者の判断待ちに出る。このまま作ると決めたら、次の依頼ではもう止められない", async () => {
  const { pid, j, key } = await newDesignCase();
  assert.equal((await post(j.id, key, { stop: "" })).status, 400);
  assert.equal((await post(j.id, key, { stop: "x", design: "## 一言で\nx" })).status, 400);
  assert.equal((await post(j.id, key, { stop: "x", idea: { solution: "y" } })).status, 400); // stop だけを送る
  assert.equal((await post(j.id, key, { stop: "あ".repeat(1501) })).status, 400);
  const res = await post(j.id, key, { stop: "リールを止める操作がなく、押せば結果が出るだけ。止める間合いを選ばせても、出目は乱数なので差が付かない" });
  assert.equal(res.status, 202);
  assert.equal(((await res.json()) as { stopped?: boolean }).stopped, true);
  assert.equal(designJob(j.id)!.status, "done");
  assert.equal(devCards(pid).length, 0);
  const cards = ideaCards(pid);
  assert.equal(cards.length, 1);
  assert.match(cards[0].reason, /押せば結果が出るだけ/);
  const view = pendingApprovals(pid, true).find((a) => a.id === cards[0].id)!;
  assert.equal(view.stop, true);
  assert.ok(!routinesWorking().some((r) => r.id === pid)); // 作業中の枠も空く

  await decide(cards[0].id, "approve");
  const next = jobOf(pid);
  assert.notEqual(next.id, j.id);
  assert.equal(next.comment, null);
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls), now: Date.now() });
  const key2 = keyOf(calls[0]);
  const text = await (await get(next.id, key2)).text();
  assert.doesNotMatch(text, /\{"stop":"作らない方がよい理由"\}/);
  assert.equal((await post(next.id, key2, { stop: "やはり止めたい" })).status, 400);
  assert.equal((await post(next.id, key2, { design: "## 一言で\nこのまま作る" })).status, 202);
  assert.equal(devCards(pid).length, 1);
});

test("設計書のルーティン: 止めた案への修正の指示は、指示つきの設計書の依頼になる（止められない）。却下すると見送り。指示で直す依頼では止められない", async () => {
  // 止めて依頼を終えると、作業中の枠が空き、次の依頼を頼める
  const b = await newDesignCase("別の案");
  await post(b.j.id, b.key, { stop: "本物のデータが手に入らない" });
  await decide(ideaCards(b.pid)[0].id, "reject");
  assert.equal((db().prepare("SELECT stage FROM projects WHERE id = ?").get(b.pid) as { stage: string }).stage, "rejected");

  const a = await newDesignCase();
  await post(a.j.id, a.key, { stop: "差が付かない" });
  await decide(ideaCards(a.pid)[0].id, "revise", "止める間合いで出目が変わる作りにする");
  const next = jobOf(a.pid);
  assert.equal(next.comment, "止める間合いで出目が変わる作りにする");
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls), now: Date.now() });
  const key = keyOf(calls[0]);
  assert.equal((await post(next.id, key, { stop: "やはり差が付かない" })).status, 400);
  assert.equal((await post(next.id, key, { design: "## 一言で\n間合いで出目が変わる", idea: { solution: "止める間合いで出目が変わる" } })).status, 202);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'idea-revise'").get(a.pid) as { message: string }).message, /設計を直す指示に合わせて/);
});

test("設計書のルーティン: 24時間に頼むのは12件まで。11件目までは頼み、12件頼んだあとは頼まない（1/3 に 8 から上げた）", async () => {
  assert.equal(DESIGN_ROUTINE_PER_DAY, 12);
  const keep = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("この試しでは API は失敗する"); }) as typeof fetch;
  try {
    const { pid, card } = devCase();
    const past = (n: number) => { for (let i = 0; i < n; i++) db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'design-routine', 'x', datetime('now', '-1 hour'))").run(pid); };
    past(11);
    await decide(card, "revise", "直す1");
    const calls: string[] = [];
    assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 1, "11件までなら頼む");
    assert.equal(calls.length, 1);
    // 頼んだ分を入れて12件。1件目は書き終えたことにして（作業中の印も外す）、次の依頼を出す
    db().prepare("UPDATE design_jobs SET status = 'done', routine_at = NULL WHERE project_id = ?").run(pid);
    const { pid: pid2, card: card2 } = devCase();
    await decide(card2, "revise", "直す2");
    await autoDesignRoutine({ fetchImpl: fire(calls) }).catch((e: Error) => assert.match(e.message, /API|失敗/));
    assert.equal(calls.length, 1, "12件に達したら頼まない");
    // 上限に達したので API で書く側へ回した（この試しでは API が失敗する）
    assert.match(jobOf(pid2).error ?? "", /24時間で12件に達しました/);
  } finally {
    globalThis.fetch = keep;
  }
});
