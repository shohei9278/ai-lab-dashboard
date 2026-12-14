import "./setup";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { GET, POST } from "../src/app/api/select-jobs/[id]/route";
import { db, saveSettings } from "../src/lib/db";
import { decide, getProject, makeIdeaProjects, slotCounts, type Candidate, type Idea } from "../src/lib/loop";
import { autoSelectRoutine, finishSelectJobs, holdBatch, holdSelectJob, holdableBatch, queueSelectJob, releaseHeld, selectJob, selectRoutineOn, type SelectJob } from "../src/lib/selectRoutine";
import { pendingApprovals } from "../src/lib/views";
import { proxy } from "../src/proxy";
import { liveSnapshot } from "../src/lib/live";
import { GET as activityGET } from "../src/app/api/activity/route";
import { NextRequest } from "next/server";

// アイデア会議の案を、クラウドの Claude Code（ルーティン「案を選ぶ」）に調べて選んでもらう（12/13 に運営者が決めた）

const LAB = "s".repeat(40);
beforeEach(() => {
  process.env.CLAUDE_SELECT_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01SELECT/fire";
  process.env.CLAUDE_SELECT_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = LAB;
  saveSettings({ toolRoutineAuto: true, killSwitch: false, approvalMode: "manual", maxLive: 100 });
  for (const t of ["select_jobs", "approvals", "events"]) db().prepare(`DELETE FROM ${t}`).run();
});

const base = { aim: "useful", genre: "計算", target: "学生", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool" };
const cand = (label: string, title: string): Candidate => ({ id: 0, label, author: "gpt-6.2-sol", idea: { ...base, title } as unknown as Idea, explore: false, avg: 7, peerAvg: 7, top: 8 });
const ctx = () => ({ origin: "manual" as const, theme: "", daily: false, candidates: [cand("A", "宝くじ1箱開封機"), cand("B", "傘の一生スロット"), cand("C", "鏡餅、何段いける？"), cand("D", "暦が飛んだ夜")], kept: ["A"] });
const scoring = { system: "採点の決まり（テスト）", user: "案の全文と材料（テスト）" };
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const headers = (key: string) => ({ authorization: `Bearer ${LAB}`, "x-job-key": key });
const post = (id: number, key: string, body: unknown) => POST(new Request(`http://x/api/select-jobs/${id}`, { method: "POST", headers: headers(key), body: JSON.stringify(body) }), params(id));
const get = (id: number, key: string) => GET(new Request(`http://x/api/select-jobs/${id}`, { headers: headers(key) }), params(id));
const fire = (calls: string[]) => async (_url: string, init: RequestInit) => { calls.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_SELECT" }), { status: 200 }); };
const keyOf = (call: string) => /合い札: ([0-9a-f]{48})/.exec((JSON.parse(call) as { text: string }).text)![1];
const projectBy = (title: string) => db().prepare("SELECT * FROM projects WHERE title = ? ORDER BY id DESC").get(title) as ReturnType<typeof getProject>;
const idea = (label: string, extra: Record<string, unknown> = {}) => ({ label, score: 7, reason: "理由", findings: "1万回まわすと9割が25〜36%", fix: null, check: null, missing: null, ...extra });

async function asked() {
  const id = queueSelectJob(ctx(), scoring);
  const calls: string[] = [];
  assert.equal(await autoSelectRoutine({ fetchImpl: fire(calls) }), 1);
  assert.equal(await autoSelectRoutine({ fetchImpl: fire(calls) }), 0); // 選んでいる間は重ねて頼まない
  assert.match(calls[0], new RegExp(`選考の番号: ${id}`));
  assert.doesNotMatch(calls[0], new RegExp(LAB));
  return { id, key: keyOf(calls[0]) };
}

test("案を選ぶルーティン: 依頼文に採点の材料・3社の点・足す5つの材料・出力の形を渡す。合い札が違えば読めない", async () => {
  assert.equal(selectRoutineOn(), true);
  const { id, key } = await asked();
  const text = await (await get(id, key)).text();
  for (const s of ["採点の決まり（テスト）", "案の全文と材料（テスト）", "## 3社が付けた点と理由", "【B】傘の一生スロット", "足す材料1: これまでの失敗", "足す材料2: 作るときの決まり", "足す材料3: 既にある案件の公開ページ", "足す材料4: これまでの選考", "足す材料5: 時期と", "1件まで", "\"picks\"", "\"oshi\""]) assert.ok(text.includes(s), s);
  assert.equal((await get(id, "wrong-key")).status, 404);
});

test("案を選ぶルーティン: 形の違う答えは理由を付けて断る（数・知らない記号・重なり・今ない仕組みの数）", async () => {
  const { id, key } = await asked();
  const bad = [
    { ideas: [idea("A"), idea("B")], picks: ["A", "B"], oshi: [] }, // 1件まで
    { ideas: [idea("Z")], picks: ["Z"], oshi: [] }, // この回にない
    { ideas: [idea("A")], picks: ["A"], oshi: [{ label: "A", why: "x" }] }, // 重なり
    { ideas: [idea("A", { score: 11 })], picks: ["A"], oshi: [] },
    { ideas: [idea("A", { fix: { name: "x" } })], picks: ["A"], oshi: [] },
    { ideas: [idea("A")], picks: ["B"], oshi: [] }, // ideas にない
    { ideas: [idea("A", { missing: [{ what: "w" }] })], picks: ["A"], oshi: [] },
  ];
  for (const b of bad) assert.equal((await post(id, key, b)).status, 400, JSON.stringify(b));
  assert.equal(selectJob(id)!.status, "waiting");
});

test("案を選ぶルーティン: 選んだ案は直した中身で案件にし、見つけたことを設計書の材料に残す。推しは判断待ちに出し、作れる件数・判断待ちの上限に数えない", async () => {
  const before = slotCounts().normal;
  const { id, key } = await asked();
  const res = await post(id, key, {
    ideas: [
      idea("B", { score: 8, fix: { title: "傘の一生スロット ― リールを止めて決まる", solution: "3つのリールを自分で止める" }, check: "リールが止まる瞬間の気持ちよさを試作で確かめる" }),
      idea("A", { score: 5, reason: "だれがやっても約30%" }),
      idea("C", { score: 6 }),
    ],
    picks: ["B"],
    oshi: [{ label: "C", why: "時期がはっきりしていて、固い体なら腕前で段数が散らばる" }],
  });
  assert.equal(res.status, 202);
  assert.equal((await post(id, key, { ideas: [], picks: [], oshi: [] })).status, 404); // 2回は入れられない
  await finishSelectJobs();
  assert.equal(selectJob(id)!.status, "done");
  const b = projectBy("傘の一生スロット ― リールを止めて決まる")!;
  assert.equal(b.solution, "3つのリールを自分で止める");
  assert.match(b.select_notes!, /作る前に確かめること: リールが止まる瞬間/);
  assert.match(b.select_notes!, /9割が25〜36%/);
  assert.equal(b.oshi, 0);
  assert.equal(projectBy("宝くじ1箱開封機"), undefined); // 3社の点では1位だったが、ルーティンが選ばなかった
  const c = projectBy("鏡餅、何段いける？")!;
  assert.equal(c.oshi, 1);
  const card = pendingApprovals(c.id, true).find((a) => a.kind === "idea")!;
  assert.equal(card.oshi, true);
  assert.match(card.reason, /固い体なら/);
  assert.equal(slotCounts().normal, before + 1); // 推しは数えない（選んだ B だけ）
  assert.ok((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'select'").get(b.id) as { message: string }).message.includes("が調べて選びました"));

  await decide(card.id, "reject", "時期に間に合わない");
  assert.equal(getProject(c.id)!.stage, "rejected");
});

test("案を選ぶルーティン: 今ない仕組みが要る推しは、運営者が作ると決めてから仕組み待ちにする", async () => {
  const { id, key } = await asked();
  const need = [{ what: "線画から写真を作る画像AI", why: "描いた線がそのまま実写になる", how: "画像AIの窓口を足す", human: "なし" }];
  assert.equal((await post(id, key, { ideas: [idea("A"), idea("D", { missing: need })], picks: ["A"], oshi: [{ label: "D", why: "前例があり、結果が人ごとに違う" }] })).status, 202);
  await finishSelectJobs();
  const d = projectBy("暦が飛んだ夜")!;
  const linksBefore = (db().prepare("SELECT COUNT(*) AS n FROM missing_links WHERE project_id = ?").get(d.id) as { n: number }).n;
  assert.equal(linksBefore, 0); // 決めるまでは提案箱に入れない
  const card = pendingApprovals(d.id, true).find((a) => a.kind === "idea")!;
  await decide(card.id, "approve");
  assert.equal(getProject(d.id)!.oshi, 0);
  assert.ok((db().prepare("SELECT COUNT(*) AS n FROM missing_links WHERE project_id = ?").get(d.id) as { n: number }).n > 0);
});

test("案を選ぶルーティン: つながっていない・2回頼んでも入らないときは、3社の点で選んで案件にする", async () => {
  delete process.env.CLAUDE_SELECT_ROUTINE_FIRE_URL;
  const a = queueSelectJob(ctx(), scoring);
  await autoSelectRoutine();
  assert.equal(selectJob(a)!.status, "done");
  assert.ok(projectBy("宝くじ1箱開封機"));
  assert.ok((db().prepare("SELECT message FROM events WHERE kind = 'select-routine-fallback'").get() as { message: string }).message.includes("使わない設定"));

  process.env.CLAUDE_SELECT_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01SELECT/fire";
  const count = () => (db().prepare("SELECT COUNT(*) AS n FROM projects WHERE title = '宝くじ1箱開封機'").get() as { n: number }).n;
  const made = count();
  const b = queueSelectJob(ctx(), scoring);
  const calls: string[] = [];
  const t0 = Date.now();
  await autoSelectRoutine({ fetchImpl: fire(calls), now: t0 });
  await autoSelectRoutine({ fetchImpl: fire(calls), now: t0 + 2 * 60 * 60 * 1000 }); // 時間がたっても入らないので頼み直す
  assert.equal(calls.length, 2);
  await autoSelectRoutine({ fetchImpl: fire(calls), now: t0 + 4 * 60 * 60 * 1000 });
  assert.equal((selectJob(b) as SelectJob).status, "done");
  assert.equal(count(), made + 1);
});

test("案を選ぶルーティン: 緊急停止の間は、依頼と合い札を変えずに 503 で断る。入口は Bearer の付いた POST だけ通す", async () => {
  const { id, key } = await asked();
  saveSettings({ killSwitch: true });
  assert.equal((await post(id, key, { ideas: [idea("A")], picks: ["A"], oshi: [] })).status, 503);
  assert.equal(selectJob(id)!.status, "waiting");
  saveSettings({ killSwitch: false });
  assert.equal((await post(id, key, { ideas: [idea("A")], picks: ["A"], oshi: [] })).status, 202);
  process.env.DASHBOARD_PASSWORD = "pw";
  try {
    const r = await proxy(new NextRequest("http://x/api/select-jobs/1", { method: "POST", headers: { authorization: "Bearer x" } }));
    assert.notEqual(r.status, 403);
    const g = await proxy(new NextRequest("http://x/api/select-jobs/1", { method: "POST" }));
    assert.equal(g.status, 403);
  } finally {
    delete process.env.DASHBOARD_PASSWORD;
  }
});

test("案を選ぶルーティン: 3社の点で選ばれた案は推しにできない。missing を書かなければ、実験枠の案の今ない仕組みを引き継ぎ、1件の上限にも数える", async () => {
  const { id, key } = await asked();
  assert.equal((await post(id, key, { ideas: [idea("A"), idea("B")], picks: ["B"], oshi: [{ label: "A", why: "x" }] })).status, 400); // A は3社の点で選ばれた案
  const need = [{ what: "w", why: "y", how: "h", human: "なし" }];
  const job = selectJob(id)!;
  const c = JSON.parse(job.ctx) as { candidates: Candidate[]; kept: string[] };
  c.candidates[1] = { ...c.candidates[1], explore: true, idea: { ...c.candidates[1].idea, missing: need } as unknown as Idea };
  c.kept = ["A", "B"];
  db().prepare("UPDATE select_jobs SET ctx = ? WHERE id = ?").run(JSON.stringify(c), id);
  // B は missing を書いていないが、元の案の今ない仕組みを引き継ぐので、A（missing あり）と合わせて2件になり断る
  const noMissing = (l: string) => ({ ...idea(l), missing: undefined }); // missing を書かない答え（JSON では消える）
  assert.equal((await post(id, key, { ideas: [idea("A", { missing: need }), noMissing("B")], picks: ["A", "B"], oshi: [] })).status, 400);
  assert.equal((await post(id, key, { ideas: [idea("A"), noMissing("B")], picks: ["A", "B"], oshi: [] })).status, 202);
  await finishSelectJobs();
  const b = projectBy("傘の一生スロット")!;
  assert.ok(b.missing); // 引き継いだ
});

test("案を選ぶルーティン: 推しの案件は、元の候補に結び付け（次の依頼文の「これまでの選考」に載る）、作ると決めた日で数える", async () => {
  const ctxWithIds = ctx();
  ctxWithIds.candidates = ctxWithIds.candidates.map((c) => ({ ...c, id: Number(db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES ('b', ?, 'gpt-6.2-sol', ?, '{}', 7, 0, 0)").run(c.label, c.idea.title).lastInsertRowid) }));
  const id = queueSelectJob(ctxWithIds, scoring);
  const calls: string[] = [];
  await autoSelectRoutine({ fetchImpl: fire(calls) });
  const key = keyOf(calls[0]);
  assert.equal((await post(id, key, { ideas: [idea("A"), idea("C")], picks: ["A"], oshi: [{ label: "C", why: "推したい" }] })).status, 202);
  await finishSelectJobs();
  const c = ctxWithIds.candidates.find((x) => x.label === "C")!;
  const row = db().prepare("SELECT project_id, selected FROM idea_candidates WHERE id = ?").get(c.id) as { project_id: number | null; selected: number };
  assert.ok(row.project_id);
  assert.equal(row.selected, 0);
  // 次の選考の依頼文に、推した案が判断待ちとして載る
  const next = await asked();
  const text = await (await get(next.id, next.key)).text();
  assert.match(text, /推した #\d+「鏡餅、何段いける？」: 段階 idea（推し・運営者の判断待ち）/);
});

test("案を選ぶルーティン: 案件にしている途中で止まっても、時間がたてば拾い直し、もう作った候補は飛ばす。選んだ案・推しは findings が要る。緊急停止中は依頼文も渡さない", async () => {
  const withIds = ctx();
  withIds.candidates = withIds.candidates.map((c) => ({ ...c, id: Number(db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES ('r', ?, 'gpt-6.2-sol', ?, '{}', 7, 0, 0)").run(c.label, `${c.idea.title}（拾い直し）`).lastInsertRowid), idea: { ...c.idea, title: `${c.idea.title}（拾い直し）` } as unknown as Idea }));
  const id = queueSelectJob(withIds, scoring);
  const calls: string[] = [];
  await autoSelectRoutine({ fetchImpl: fire(calls) });
  const key = keyOf(calls[0]);
  saveSettings({ killSwitch: true });
  assert.equal((await get(id, key)).status, 503);
  saveSettings({ killSwitch: false });
  assert.equal((await post(id, key, { ideas: [idea("A", { findings: "" }), idea("C")], picks: ["A"], oshi: [{ label: "C", why: "x" }] })).status, 400);
  // 入口からの案件づくりより先に、止まった状態を作る: 答えを入れ、案件にし始めたところで止まったことにする
  db().prepare("UPDATE select_jobs SET status = 'chosen', result = ?, job_key = NULL, routine_at = NULL WHERE id = ?").run(JSON.stringify({ ideas: [idea("A"), idea("C")], picks: ["A"], oshi: [{ label: "C", why: "推したい" }] }), id);
  const countOf = (t: string) => (db().prepare("SELECT COUNT(*) AS n FROM projects WHERE title = ?").get(t) as { n: number }).n;
  // A は作り終えていた（候補に案件が結び付いている）
  const a = withIds.candidates[0];
  const madeA = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES (?, 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool')").run(a.idea.title).lastInsertRowid);
  db().prepare("UPDATE idea_candidates SET project_id = ? WHERE id = ?").run(madeA, a.id);
  db().prepare("UPDATE select_jobs SET status = 'finishing', finish_at = ? WHERE id = ?").run(Date.now() - 20 * 60 * 1000, id);
  await finishSelectJobs();
  assert.equal(selectJob(id)!.status, "done");
  assert.equal(countOf(a.idea.title), 1); // 2回作らない
  assert.equal(countOf(withIds.candidates[2].idea.title), 1); // 推しは作った
  // 結び付いたが作り始めていなかった A は、拾い直したときに作り始めた（毎回承認の設定なので、アイデアの判断待ちが出る）
  assert.ok(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'idea' AND status = 'pending'").get(madeA));
  // 元の処理が戻ってきても（ほかの処理の札になっていれば）、済みを上書きしない・2回作らない
  const before = countOf(withIds.candidates[2].idea.title);
  await makeIdeaProjects([{ c: withIds.candidates[0] }], 4, { origin: "manual", theme: "", daily: false, wait: true });
  assert.equal(countOf(a.idea.title), 1);
  assert.equal(countOf(withIds.candidates[2].idea.title), before);
});

test("案を選ぶルーティン: 却下した推しは、次の依頼文で「判断待ち」と出さない", async () => {
  const withIds = ctx();
  withIds.candidates = withIds.candidates.map((c) => ({ ...c, id: Number(db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES ('q', ?, 'gpt-6.2-sol', ?, '{}', 7, 0, 0)").run(c.label, c.idea.title).lastInsertRowid) }));
  const id = queueSelectJob(withIds, scoring);
  const calls: string[] = [];
  await autoSelectRoutine({ fetchImpl: fire(calls) });
  assert.equal((await post(id, keyOf(calls[0]), { ideas: [idea("A"), idea("D")], picks: ["A"], oshi: [{ label: "D", why: "推したい" }] })).status, 202);
  await finishSelectJobs();
  const d = projectBy("暦が飛んだ夜")!;
  const card = pendingApprovals(d.id, true).find((x) => x.kind === "idea")!;
  await decide(card.id, "reject", "いまは要らない");
  const next = await asked();
  const text = await (await get(next.id, next.key)).text();
  assert.match(text, new RegExp(`推した #${d.id}「暦が飛んだ夜」: 段階 rejected・`));
});

test("案を選ぶルーティン: 選んでいる間に設定をオフにしたら、答えは受け取らず3社の点で選ぶ。緊急停止中は、本文が壊れていても 503", async () => {
  const { id, key } = await asked();
  saveSettings({ killSwitch: true });
  const bad = await POST(new Request(`http://x/api/select-jobs/${id}`, { method: "POST", headers: headers(key), body: "{壊れた" }), params(id));
  assert.equal(bad.status, 503);
  saveSettings({ killSwitch: false, toolRoutineAuto: false });
  assert.equal((await post(id, key, { ideas: [idea("B")], picks: ["B"], oshi: [] })).status, 404);
  assert.equal(selectJob(id)!.status, "fallback");
  await finishSelectJobs();
  assert.equal(selectJob(id)!.status, "done");
  assert.equal(projectBy("傘の一生スロット")?.oshi ?? 0, 0);
});

test("案を選ぶルーティン: 枠がいっぱいで取り置いた会議の案は、枠が空いたら選び直す。新しい取り置きで置き換え、3日たったら捨てる", async () => {
  // D だけ「広がる」（枠を閉じたまま）。ほかは「役に立つ」
  const held = (title: string) => ({ ...ctx(), kept: [] as string[], count: 1, candidates: ctx().candidates.map((c) => ({ ...c, idea: { ...c.idea, title: `${c.idea.title}（${title}）`, ...(c.label === "D" ? { aim: "spread" } : {}) } as unknown as Idea, avg: c.label === "C" ? 8 : c.label === "D" ? 9 : 6 })) });
  saveSettings({ maxLive: 0, spreadMaxLive: 0 }); // 枠がいっぱい
  const a = holdSelectJob(held("1回目"), scoring);
  const b = holdSelectJob(held("2回目"), scoring);
  assert.equal(selectJob(a)!.status, "gone"); // 新しい取り置きで置き換え
  await autoSelectRoutine();
  assert.equal(selectJob(b)!.status, "held"); // まだ枠がない
  saveSettings({ maxLive: 100, spreadMaxLive: 0 }); // 「広がる」以外の枠が空いた
  assert.equal(releaseHeld(), b);
  const j = selectJob(b)!;
  assert.equal(j.status, "waiting"); // ルーティンにつながっているので、選んでもらう
  const after = JSON.parse(j.ctx) as { kept: string[]; candidates: { label: string }[] };
  assert.deepEqual(after.kept, ["C"]); // 作れるねらいの案から、点の高い順に候補（D は点が高いが「広がる」の枠が閉じている）
  assert.ok(!after.candidates.some((c) => c.label === "D")); // ルーティンが選ぶ対象にも入れない
  // 3日たった取り置きは捨てる
  const c = holdSelectJob(held("3回目"), scoring);
  db().prepare("UPDATE select_jobs SET created_at = datetime('now', '-4 days') WHERE id = ?").run(c);
  assert.equal(releaseHeld(), null);
  assert.equal(selectJob(c)!.status, "gone");
});

test("案を選ぶルーティン: 会議室から、案件にしなかった3日以内の会議の案を取り置け、枠が空いていればすぐ選び直しに回る。採点の指示は呼び出しの記録から取る", async () => {
  db().prepare("DELETE FROM select_jobs").run();
  const ins = (label: string, title: string, avg: number) => Number(db().prepare("INSERT INTO idea_candidates (at, batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES (datetime('now', '-1 hour'), 'm1', ?, 'gpt-6.2-sol', ?, ?, ?, 0, 0)").run(label, title, JSON.stringify({ ...base, title }), avg).lastInsertRowid);
  const a = ins("A", "会議室の案A", 7.5);
  ins("B", "会議室の案B", 6);
  db().prepare("INSERT INTO idea_scores (candidate_id, scorer_model, score, reason) VALUES (?, 'claude-opus-5-5', 8, '良い')").run(a);
  assert.equal(holdableBatch("m1"), null); // 条件は満たしている（採点の指示があるかは、取り置くときに確かめる）
  assert.throws(() => holdBatch("m1"), /採点の指示が残っていない/);
  db().prepare("INSERT INTO ai_traces (at, purpose, model_id, system, input, output, input_chars, output_chars) VALUES (datetime('now', '-58 minutes'), 'アイデアの採点', 'gpt-6.2-sol', '採点の決まり（会議室）', '案と材料（会議室）', '{}', 1, 1)").run();
  const r = holdBatch("m1");
  assert.equal(r.released, true); // 枠が空いているので、すぐ選び直しに回る
  const j = selectJob(r.jobId)!;
  assert.equal(j.status, "waiting");
  assert.equal(j.scoring_system, "採点の決まり（会議室）");
  const c = JSON.parse(j.ctx) as { batch: string; kept: string[]; candidates: Candidate[] };
  assert.equal(c.batch, "m1");
  assert.deepEqual(c.kept, ["A"]);
  assert.equal(c.candidates.find((x) => x.label === "A")!.peerAvg, 8);
  assert.match(holdableBatch("m1")!, /もう取り置いた/); // 2回は取り置けない
  assert.throws(() => holdBatch("m1"), /もう取り置いた/);
  // 案件にした会議・3日より前の会議は取り置けない
  db().prepare("INSERT INTO idea_candidates (at, batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES (datetime('now', '-4 days'), 'm2', 'A', 'gpt-6.2-sol', '古い案', '{}', 7, 0, 0)").run();
  assert.match(holdableBatch("m2")!, /3日より前/);
  db().prepare("INSERT INTO idea_candidates (at, batch_id, label, author_model, title, payload, avg_score, selected, practice) VALUES (datetime('now'), 'm3', 'A', 'gpt-6.2-sol', '選んだ案', '{}', 7, 1, 0)").run();
  assert.match(holdableBatch("m3")!, /もう案件を作って/);
});

test("案を選ぶルーティン: 選んでいる間は、ライブ・「AIが作業中」の作業の一覧に出る（本番の作業中にも入る）", async () => {
  db().prepare("DELETE FROM select_jobs").run();
  await asked();
  const acts = liveSnapshot().activities.filter((a) => a.key.startsWith("select-"));
  assert.equal(acts.length, 1);
  assert.match(acts[0].title, /アイデア会議の選考/);
  assert.match(Object.values(acts[0].steps)[0], /4件の案を調べて/);
  const items = (await (await activityGET()).json()) as { items: { key: string; detail: string }[] };
  assert.ok(items.items.some((i) => i.key.startsWith("s") && /案件にする案を選んで/.test(i.detail)));
});
