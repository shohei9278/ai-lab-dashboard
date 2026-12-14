import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { GET as designGET, POST as designPOST } from "../src/app/api/design-jobs/[id]/route";
import { GET as toolGET, POST as toolPOST } from "../src/app/api/tool-jobs/[id]/route";
import { autoDesignRoutine, finishReviews, reviewToDesignRoutine, type DesignJob } from "../src/lib/designRoutine";
import { db, saveSettings } from "../src/lib/db";
import { devRequestText, isStuck, getProject, prepareLp, reviewableCheck } from "../src/lib/loop";

// 3つのルーティン（案を選ぶ・設計書を書く・ツールを作る）をつなぐ（12/13 に運営者が決めた）
// 試作の引き継ぎ・ツールを作る途中で見つけた設計書の穴を戻す・作ったツールを設計書を書いた側が見直す

const LAB = "d".repeat(40);
const TOOL = "t".repeat(40);
beforeEach(() => {
  process.env.CLAUDE_DESIGN_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01DESIGN/fire";
  process.env.CLAUDE_DESIGN_ROUTINE_TOKEN = "routine-secret";
  process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01TOOLS/fire";
  process.env.CLAUDE_TOOL_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = LAB;
  process.env.LAB_TOOL_TOKEN = TOOL;
  saveSettings({ toolRoutineAuto: true, toolRoutineFixHeld: true, killSwitch: false });
  for (const t of ["design_jobs", "approvals", "events"]) db().prepare(`DELETE FROM ${t}`).run();
});

const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_X" }), { status: 200 }); };
const keyOf = (call: string) => /合い札: ([0-9a-f]{48})/.exec((JSON.parse(call) as { text: string }).text)![1];
const dHeaders = (key: string) => ({ authorization: `Bearer ${LAB}`, "x-job-key": key });
const dPost = (id: number, key: string, body: unknown) => designPOST(new Request(`http://x/api/design-jobs/${id}`, { method: "POST", headers: dHeaders(key), body: JSON.stringify(body) }), params(id));
const dGet = (id: number, key: string, file = "") => designGET(new Request(`http://x/api/design-jobs/${id}${file ? `?file=${file}` : ""}`, { headers: dHeaders(key) }), params(id));
const tGet = (id: number, file: string) => toolGET(new Request(`http://x/api/tool-jobs/${id}?file=${file}`, { headers: { authorization: `Bearer ${TOOL}` } }), params(id));
const tPost = (id: number, body: unknown) => toolPOST(new Request(`http://x/api/tool-jobs/${id}`, { method: "POST", headers: { authorization: `Bearer ${TOOL}`, "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
const jobOf = (pid: number) => db().prepare("SELECT * FROM design_jobs WHERE project_id = ? ORDER BY id DESC").get(pid) as DesignJob;
const devCards = (pid: number) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = 'dev' ORDER BY id").all(pid) as { id: number; status: string; payload: string }[];
const newTool = (title: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep) VALUES (?, 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 1)").run(title).lastInsertRowid);
async function fired(): Promise<string> {
  const calls: string[] = [];
  assert.equal(await autoDesignRoutine({ fetchImpl: fire(calls) }), 1);
  return keyOf(calls[0]);
}

test("つなぐ: 設計書と一緒に入れた試作を、ツールを作るルーティンが ?file=prototype で読め、依頼文で案内する。長すぎる試作は断る", async () => {
  const pid = newTool("シャボン玉ひと息");
  await prepareLp(pid);
  const j = jobOf(pid);
  const key = await fired();
  assert.equal((await dPost(j.id, key, { design: "## 一言で\nx", prototype: "x".repeat(60_001) })).status, 400);
  const proto = "<canvas id=c></canvas><script>/* 膜の厚さから干渉の色を出す式 */</script>";
  assert.equal((await dPost(j.id, key, { design: "## 一言で\nシャボン玉をふくらませる", prototype: proto })).status, 202);
  const card = devCards(pid).at(-1)!;
  assert.equal((JSON.parse(card.payload) as { prototype?: string }).prototype, proto);
  assert.equal(await (await tGet(card.id, "prototype")).text(), proto);
  assert.match(devRequestText(pid, "## 一言で\nx", null), /## 試作/);
  const plain = newTool("試作なし");
  assert.doesNotMatch(devRequestText(plain, "## 一言で\nx", null), /## 試作/);
});

test("つなぐ: ツールを作るルーティンが設計書の穴を戻すと、設計書のルーティンに直しを頼む（1つの案件で1回だけ）", async () => {
  const pid = newTool("傘の一生スロット");
  const card = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\n一生が文で進む", instruction: null })).lastInsertRowid);
  assert.equal((await tPost(card, { design_issue: "" })).status, 400);
  assert.equal((await tPost(card, { design_issue: "x", html: "<div></div>" })).status, 400);
  const res = await tPost(card, { design_issue: "スロットと名乗るが、リールを止める操作が設計書にない。押すと文が1つ出るだけになる" });
  assert.equal(res.status, 202);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(card) as { status: string }).status, "revised");
  const j = jobOf(pid);
  assert.equal(j.status, "waiting");
  assert.match(j.comment!, /リールを止める操作が設計書にない/);
  assert.equal(j.prev, "## 一言で\n一生が文で進む");
  // 直った設計書の開発待ちから、もう一度戻そうとしても断る
  const card2 = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\nリールを止める", instruction: null })).lastInsertRowid);
  const again = await tPost(card2, { design_issue: "まだ足りない" });
  assert.equal(again.status, 400);
  assert.match(((await again.json()) as { error: string }).error, /もう1回設計書に戻しました/);
});

// 作り終えて、チェックを通った版がある案件（公開の判断の前）
function builtTool(title: string): { pid: number; version: number } {
  const pid = newTool(title);
  const lp = { headline: "h", tool: { html: "<div id=game>遊ぶ</div><script>document.getElementById('game').textContent='遊べる'</script>" } };
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'x', 'r', ?, 'approved', datetime('now', '-1 hour'))").run(pid, JSON.stringify({ design: "## 一言で\n色で止める", instruction: null }));
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, note, review) VALUES (?, 1, ?, 'n', ?)").run(pid, JSON.stringify(lp), JSON.stringify({ ok: true, issues: [] }));
  db().prepare("UPDATE projects SET lp = ?, lp_version = 1, stage = 'lp' WHERE id = ?").run(JSON.stringify(lp), pid);
  return { pid, version: 1 };
}
const publishCards = (pid: number) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = 'publish' AND status = 'pending'").all(pid);

test("つなぐ: 作ったツールは、公開の判断の前に設計書を書いた側が見直す。直す所がなければ公開の判断待ちに進み、待っている間は止まった案件に出さない", async () => {
  const { pid, version } = builtTool("見直して通る");
  assert.equal(reviewToDesignRoutine(pid, version, false, null), true);
  assert.equal(reviewToDesignRoutine(pid, version, false, null), false); // 1つの案件で1回だけ
  assert.equal(isStuck(getProject(pid)!), false);
  const j = jobOf(pid);
  const key = await fired();
  const text = await (await dGet(j.id, key)).text();
  assert.match(text, /作ったツール（第1版）を見直してください/);
  assert.match(text, /色で止める/);
  // 速さで遊ぶツールは、人の速さで遊んで見直す（#101 は、公開したあとに運営者が遊んで、送球がタップだけで通りそうと気づいた。12/14）
  assert.match(text, /人の速さで遊ぶ（Playwright で。突然出る合図に応じて押すときは、合図が画面に出てから0\.25〜0\.4秒待って/);
  assert.match(text, /画面に見えている動きだけから押す時刻を決め/);
  assert.match(text, /実際に押された時刻の差をページの中で記録し、範囲から外れた回は判定に使わずにやり直す/);
  // 作る側の手順と同じく、設計書の難しさの目安と意図を優先する（PR #422 の ai-review の指摘）
  assert.match(text, /序盤は設計書の難しさの目安どおりに取れるか/);
  assert.match(text, /設計書の意図どおりかを見る/);
  assert.match(text, /ねらわずに押す（すぐ押す・連打・決まった時刻）だけで済まないか/);
  const page = await dGet(j.id, key, "page");
  assert.match(page.headers.get("content-type")!, /^text\/plain/); // ダッシュボードの上で動かないよう、文字の添付で返す
  assert.match(page.headers.get("content-disposition")!, /attachment/);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(await page.text(), /遊ぶ/);
  assert.equal((await dPost(j.id, key, { ok: false, summary: "x" })).status, 400); // 直してほしいときは fixes が要る
  assert.equal((await dPost(j.id, key, { ok: true, summary: "3回遊んで、色が変わって止められた" })).status, 202);
  await finishReviews();
  assert.equal(jobOf(pid).status, "done");
  assert.equal(publishCards(pid).length, 1);
});

test("つなぐ: 見直しで直してほしい所が出たら、ツールを作るルーティンに1回だけ直しを頼み、公開の判断には進まない", async () => {
  const { pid, version } = builtTool("見直して直す");
  reviewToDesignRoutine(pid, version, false, null);
  const j = jobOf(pid);
  const key = await fired();
  assert.equal((await dPost(j.id, key, { ok: false, summary: "売りの瞬間が見えない", fixes: ["膜の色が変わる前に割れてしまい、銀色の合図が見えない"] })).status, 202);
  await finishReviews();
  const fix = devCards(pid).at(-1)!;
  assert.equal(fix.status, "pending");
  const payload = JSON.parse(fix.payload) as { instruction: string; reviewFix?: boolean };
  assert.equal(payload.reviewFix, true);
  assert.match(payload.instruction, /銀色の合図が見えない/);
  assert.equal(publishCards(pid).length, 0);
});

test("つなぐ: 設計書のルーティンを使わない設定のときは、見直しを頼まず、頼んでいたものは見直さずに公開の判断に進む", async () => {
  const { pid, version } = builtTool("見直さずに進む");
  reviewToDesignRoutine(pid, version, false, null);
  saveSettings({ toolRoutineAuto: false });
  await autoDesignRoutine();
  assert.equal(jobOf(pid).status, "done");
  assert.equal(publishCards(pid).length, 1);
  assert.ok((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'design-review-skip'").get(pid) as { message: string }).message.includes("見直しはせずに"));
  const other = builtTool("設定がオフ");
  assert.equal(reviewToDesignRoutine(other.pid, other.version, false, null), false);
});

test("つなぐ: 見直している間に新しい版が入ったら、古い版の答えは受け取らず（404）、直しも頼まない。見直しのページは、見直す版のもの", async () => {
  const { pid, version } = builtTool("見直し中に新しい版");
  reviewToDesignRoutine(pid, version, false, null, ["題字が小さい"]);
  const j = jobOf(pid);
  const key = await fired();
  assert.match(await (await dGet(j.id, key, "tool")).text(), /遊ぶ/);
  // 人が第2版を入れた
  const lp2 = { headline: "h", tool: { html: "<div>第2版</div>" } };
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, note, review) VALUES (?, 2, ?, 'n', ?)").run(pid, JSON.stringify(lp2), JSON.stringify({ ok: true, issues: [] }));
  db().prepare("UPDATE projects SET lp = ?, lp_version = 2 WHERE id = ?").run(JSON.stringify(lp2), pid);
  assert.match(await (await dGet(j.id, key, "tool")).text(), /遊ぶ/); // 見直す版（第1版）のまま
  assert.equal((await dPost(j.id, key, { ok: false, summary: "x", fixes: ["直して"] })).status, 404);
  assert.equal(jobOf(pid).status, "gone");
  assert.equal(devCards(pid).filter((c) => c.status === "pending").length, 0);
});

test("つなぐ: 設計書を書く依頼の合い札では、ツールのページを読めない。試作は文字として返す。見直しのあとの公開の判断に、見た目の指摘を引き継ぐ", async () => {
  const pid = newTool("合い札の範囲");
  await prepareLp(pid);
  const j = jobOf(pid);
  const key = await fired();
  assert.equal((await dGet(j.id, key, "page")).status, 404);
  assert.equal((await dPost(j.id, key, { design: "## 一言で\nx", prototype: "<script>alert(1)</script>" })).status, 202);
  const proto = await tGet(devCards(pid).at(-1)!.id, "prototype");
  assert.match(proto.headers.get("content-type")!, /^text\/plain/);
  assert.equal(proto.headers.get("x-content-type-options"), "nosniff");

  const b = builtTool("見た目の指摘つき");
  reviewToDesignRoutine(b.pid, b.version, false, null, ["題字が小さい"]);
  assert.equal(JSON.parse(jobOf(b.pid).look!)[0], "題字が小さい");
  // 見直す間に設計書が書き直されても、依頼文は作った版の設計書で照らす
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'x', 'r', ?)").run(b.pid, JSON.stringify({ design: "## 一言で\n書き直した設計書", instruction: null }));
  const rj = jobOf(b.pid);
  const calls: string[] = [];
  await autoDesignRoutine({ fetchImpl: fire(calls) });
  const text = await (await dGet(rj.id, keyOf(calls[0]))).text();
  assert.match(text, /色で止める/);
  assert.doesNotMatch(text, /書き直した設計書/);
});

test("つなぐ: 作ったツールの見直しは、チェックが通ったときと、残った指摘が紹介ページの文だけのときに頼む（ツールの指摘が残れば頼まない）", () => {
  assert.equal(reviewableCheck({ ok: true, issues: [] }), true);
  assert.equal(reviewableCheck({ ok: false, issues: ["紹介ページ: 「桐箱」がツールの画面に出てこない"] }), true);
  assert.equal(reviewableCheck({ ok: false, issues: ["デザイン: 題字が小さい", "紹介ページ: 呼び方がずれている"] }), true);
  assert.equal(reviewableCheck({ ok: false, issues: ["紹介ページ: 呼び方がずれている", "結果が出るまで進めない"] }), false);
  assert.equal(reviewableCheck({ ok: false, issues: [] }), false);
});
