import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { GET as designGet, POST as designPost } from "../src/app/api/design-jobs/[id]/route";
import { autoDesignRoutine, designJob, designRequestText, designRoutineExtra, writeDesignNow, type DesignJob } from "../src/lib/designRoutine";
import { db, saveSettings } from "../src/lib/db";
import { decide, devWaiting, prepareLp } from "../src/lib/loop";
import { MOCK_REDO_MAX, mockTarget, pendingMockHtml, saveMockRequest } from "../src/lib/mockStage";
import { pendingApprovals } from "../src/lib/views";

// 作り込む前のモック（docs/design-mock-stage.md。12/28 に運営者が決めた）

const LAB = "d".repeat(40);
const MOMENT = { what: "柄をトンとたたいて卵を返す", real: ["卵が奥の縁で折り返る", "半熟がこぼれる"], how: "2D の物理", checks: ["返る", "こぼれる", "値段が出る"], missing: "" };
const MOCK = { checks: ["操作が単調でないか", "卵を足すかで迷うか"], similar: "「オムレツ ゲーム」「omelette flip game」で調べた。見つからなかった", look_driven: null };
const HTML = "<!doctype html><html><body><canvas></canvas><script>/* モック */</script></body></html>";

beforeEach(() => {
  process.env.CLAUDE_DESIGN_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01DESIGN/fire";
  process.env.CLAUDE_DESIGN_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = LAB;
  process.env.LAB_TOOL_TOKEN = "t".repeat(40);
  saveSettings({ toolRoutineAuto: true, killSwitch: false, mockStage: true });
  db().prepare("DELETE FROM design_jobs").run();
  db().prepare("DELETE FROM approvals").run();
  db().prepare("DELETE FROM events").run();
});

const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const headers = (key: string) => ({ authorization: `Bearer ${LAB}`, "x-job-key": key });
const post = (id: number, key: string, body: unknown) => designPost(new Request(`http://x/api/design-jobs/${id}`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }), params(id));
const get = (id: number, key: string) => designGet(new Request(`http://x/api/design-jobs/${id}`, { headers: headers(key) }), params(id));
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_DESIGN" }), { status: 200 }); };
const keyOf = (call: string) => /合い札: ([0-9a-f]{48})/.exec((JSON.parse(call) as { text: string }).text)![1];
const jobOf = (pid: number) => db().prepare("SELECT * FROM design_jobs WHERE project_id = ? ORDER BY id DESC").get(pid) as DesignJob;
const cards = (pid: number, kind: string) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = ? ORDER BY id").all(pid, kind) as { id: number; status: string; payload: string }[];

// 最初の設計書の依頼を作る（aim: ねらい）。newCase は、ルーティンにも頼む
async function queued(aim = "spread") {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('ホテルのオムレツ', 't', 'p', '柄をトントンして返す', 'h', 'r', 'idea', 'claude', 'tool', 1, ?)").run(aim).lastInsertRowid);
  await prepareLp(pid);
  return { pid, j: jobOf(pid) };
}
async function newCase(aim = "spread") {
  const { pid } = await queued(aim);
  return { pid, ...(await fireJob(pid)) };
}
async function fireJob(pid: number) {
  const j = jobOf(pid);
  const calls: string[] = [];
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 1);
  return { j, key: keyOf(calls[0]) };
}

test("モック: 新作の「広がる」のゲームは、頼む前に対象と決めて残し、依頼文でモックと似たゲームの調べを求める。ほかのねらい・設定がオフなら求めない", async () => {
  const { j, key } = await newCase();
  assert.equal(j.mock, 1);
  const text = await (await get(j.id, key)).text();
  assert.ok(text.includes(designRoutineExtra(true, true, true)));
  assert.match(text, /作り込む前のモック/);
  // 依頼文の例の項目名は、受け取り側（mockExtraOf）が読む名前と同じ
  assert.match(text, /"mock": \{"checks": \[[^\]]*\], "similar": "[^"]*", "look_driven": "[^"]*"\}/);
  assert.match(text, /遊び方（操作・ルール・結果の形）まで同じゲームが見つかったら/);

  const other = await queued("useful");
  assert.equal(other.j.mock, 0);
  assert.doesNotMatch(designRequestText(other.j), /作り込む前のモック/);

  saveSettings({ mockStage: false });
  const off = await queued();
  assert.equal(off.j.mock, 0);
});

test("モック: 対象の依頼は、モックと mock（確かめてほしいこと・似たゲーム）がそろわないと受け取らない。そろえば開発待ちではなく、モックの判断待ちになる", async () => {
  const { pid, j, key } = await newCase();
  const base = { design: "## 一言で\nオムレツを返す", moment: MOMENT };
  assert.equal((await post(j.id, key, base)).status, 400); // モックがない
  assert.equal((await post(j.id, key, { ...base, prototype: HTML })).status, 400); // mock がない
  assert.equal((await post(j.id, key, { ...base, prototype: HTML, mock: { ...MOCK, similar: "" } })).status, 400); // 似たゲームが空
  assert.equal((await post(j.id, key, { ...base, prototype: HTML, mock: { ...MOCK, checks: [] } })).status, 400);
  assert.equal((await post(j.id, key, { ...base, prototype: HTML, mock: { ...MOCK, checks: ["a", "b", "c", "d"] } })).status, 400);
  assert.equal((await post(j.id, key, { ...base, prototype: HTML, mock: { ...MOCK, look_driven: 3 } })).status, 400);
  const ok = await post(j.id, key, { ...base, prototype: HTML, mock: { ...MOCK, look_driven: "半熟がこぼれる質感が売り" } });
  assert.equal(ok.status, 202);
  assert.equal(designJob(j.id)!.status, "done");
  assert.equal(cards(pid, "dev").length, 0);
  const m = cards(pid, "mock");
  assert.equal(m.length, 1);
  assert.equal(m[0].status, "pending");
  // 運営者の判断待ちに出る（AIの作業待ちではない）。設計書は運営者にだけ入る
  const view = pendingApprovals(pid, true, "human").find((a) => a.id === m[0].id)!;
  assert.deepEqual([view.kind, view.mock!.checks, view.mock!.look, view.mock!.hasMock, view.mock!.rounds], ["mock", MOCK.checks, "半熟がこぼれる質感が売り", true, 0]);
  assert.match(view.mock!.design!, /オムレツを返す/);
  assert.equal(pendingApprovals(pid, false, "human").find((a) => a.id === m[0].id)!.mock!.design, null);
  // モックの判断待ちも、開発待ちの数に入る
  assert.equal(devWaiting(true), 1);
});

test("モック: モックの HTML は、判断待ちの間だけ返す（決めたあと・置き換えたあとは返さない）", async () => {
  const { pid, j, key } = await newCase();
  assert.equal((await post(j.id, key, { design: "## 一言で\nx", moment: MOMENT, prototype: HTML, mock: MOCK })).status, 202);
  const id = cards(pid, "mock")[0].id;
  assert.equal(pendingMockHtml(id), HTML);
  saveMockRequest(pid, { design: "## 一言で\n新しい", idea: null, prototype: "<p>新しい</p>", images: [], extra: { checks: ["x"], similar: "見つからなかった", look: null } });
  assert.equal(pendingMockHtml(id), null);
  const next = cards(pid, "mock").at(-1)!.id;
  assert.equal(pendingMockHtml(next), "<p>新しい</p>");
  await decide(next, "reject");
  assert.equal(pendingMockHtml(next), null);
});

test("モック: 作り込むと、開発待ちになり、モックを確かめ済みの部品として渡す。作り込むと決めたあとは、もうモックの対象にしない", async () => {
  const { pid, j, key } = await newCase();
  assert.equal((await post(j.id, key, { design: "## 一言で\n作る設計書", moment: MOMENT, prototype: HTML, mock: MOCK })).status, 202);
  await decide(cards(pid, "mock")[0].id, "approve");
  const dev = cards(pid, "dev");
  assert.equal(dev.length, 1);
  const payload = JSON.parse(dev[0].payload) as { design: string; prototype?: string };
  assert.match(payload.design, /作る設計書/);
  assert.equal(payload.prototype, HTML);
  assert.equal(mockTarget(pid), false);
});

test("モック: 直してもう一度は、設計書のルーティンに頼み直し、対象を引き継ぐ（設定をオフにしても）。書き直したものは、またモックの判断待ちに戻る。直しは3回まで", async () => {
  const { pid, j, key } = await newCase();
  assert.equal((await post(j.id, key, { design: "## 一言で\n1回目", moment: MOMENT, prototype: HTML, mock: MOCK })).status, 202);
  saveSettings({ mockStage: false });
  for (let round = 1; round <= MOCK_REDO_MAX; round++) {
    const card = cards(pid, "mock").at(-1)!;
    await decide(card.id, "revise", `傾ける操作を足す（${round}回目）`);
    const next = await fireJob(pid);
    assert.equal(next.j.mock, 1);
    assert.equal(next.j.prev?.includes(round === 1 ? "1回目" : `${round}回目の直し`), true);
    assert.match(await (await get(next.j.id, next.key)).text(), /作り込む前のモック/);
    assert.equal((await post(next.j.id, next.key, { design: `## 一言で\n${round + 1}回目の直し`, moment: MOMENT, idea: null, prototype: HTML, mock: MOCK })).status, 202);
    assert.equal(cards(pid, "mock").filter((c) => c.status === "pending").length, 1);
  }
  const last = cards(pid, "mock").at(-1)!;
  await assert.rejects(decide(last.id, "revise", "もう一度"), /3回まで/);
  assert.equal(pendingApprovals(pid, true).find((a) => a.id === last.id)!.mock!.rounds, MOCK_REDO_MAX);
  assert.equal(cards(pid, "dev").length, 0);
});

test("モック: 新しいモックが入ると、古いモックの判断待ちは置き換わり、古いカードのボタンは効かない", async () => {
  const { pid, j, key } = await newCase();
  assert.equal((await post(j.id, key, { design: "## 一言で\n古い", moment: MOMENT, prototype: HTML, mock: MOCK })).status, 202);
  const old = cards(pid, "mock")[0].id;
  await decide(old, "revise", "直す");
  const next = await fireJob(pid);
  assert.equal((await post(next.j.id, next.key, { design: "## 一言で\n新しい", moment: MOMENT, idea: null, prototype: HTML, mock: MOCK })).status, 202);
  await assert.rejects(decide(old, "approve"), /処理済み/);
  // 判断待ちのまま、ほかの画面で新しいモックが入ったときも、古いものは置き換わる
  const current = cards(pid, "mock").at(-1)!.id;
  saveMockRequest(pid, { design: "## 一言で\nさらに新しい", idea: null, prototype: HTML, images: [], extra: { checks: ["x"], similar: "見つからなかった", look: null } });
  await assert.rejects(decide(current, "approve"), /処理済み/);
  assert.equal(cards(pid, "dev").length, 0);
});

test("モック: 見送ると案件を見送る", async () => {
  const { pid, j, key } = await newCase();
  assert.equal((await post(j.id, key, { design: "## 一言で\nx", moment: MOMENT, prototype: HTML, mock: MOCK })).status, 202);
  await decide(cards(pid, "mock")[0].id, "reject", "同じ題材のゲームがある");
  assert.equal((db().prepare("SELECT stage FROM projects WHERE id = ?").get(pid) as { stage: string }).stage, "rejected");
  assert.equal(cards(pid, "dev").length, 0);
});

test("モック: 対象でない依頼は、今までどおりモックなしで開発待ちになる", async () => {
  const { pid, j, key } = await newCase("useful");
  assert.equal((await post(j.id, key, { design: "## 一言で\nふつう" })).status, 202);
  assert.equal(cards(pid, "mock").length, 0);
  assert.equal(cards(pid, "dev").length, 1);
});

test("モック: API の AI で書いたとき（ルーティンで書けないとき）は、モックなしでモックの判断待ちにし、作り込みには進めない", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 1, 'spread')").run().lastInsertRowid);
  await writeDesignNow(pid, { mock: true }, async () => ({ design: "## 一言で\nAPI の設計書", idea: null, moment: null, images: [] }));
  assert.equal(cards(pid, "dev").length, 0);
  const m = cards(pid, "mock");
  assert.equal(m.length, 1);
  const view = pendingApprovals(pid, true).find((a) => a.id === m[0].id)!;
  assert.deepEqual([view.mock!.hasMock, view.mock!.checks.length], [false, 0]);
  assert.match(view.reason, /モックを書けず/);
});
