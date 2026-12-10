import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { decide, getProject, reattachGates, staticToolIssues, startDevUpload, toolGates, toolRules } from "../src/lib/loop";
import { withToolAi } from "../src/lib/publish";
import { aiDigest, approveGateSpecs, carryGateSpecs, currentGateDigest, gateSpecFor, gatesApproved, gatesMissing, gatesSnapshot, reattachCandidate, gateEverApproved, replaceAiSpec, replaceGateSpec, sharedAllowed, toolHtmlForFix } from "../src/lib/toolAi";
import { takeAiScript, takeSharedScript } from "../lp-site/src/lp/htmlDom";
import { normalizeLp } from "../lp-site/src/lp/content";
import { answerToolShared, type ToolSharedDeps } from "../lp-site/src/lib/toolSharedServer";
import { TOOL_SHARED_CHOICES_MAX, TOOL_SHARED_LIVE, TOOL_SHARED_POLL_QUESTIONS_MAX, relayToolShared, sharedOpWrites, sharedOpFits, toolSharedAnswerOf, toolSharedOpOf, toolSharedSpecOf, usesToolShared, type ToolSharedAnswer, type ToolSharedOp } from "../lp-site/src/lp/toolShared";
import { toolAiSpecOf } from "../lp-site/src/lp/toolAi";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { NEED_KINDS } from "../src/lib/needs";
import { launch } from "../src/lib/freePage";
import { pendingApprovals } from "../src/lib/views";

// みんなで共有する保存（docs/design-tool-limits.md の ①）。Supabase は差し替えて確かめる

const spec = { choices: ["犬派", "猫派", "どっちも"], score: { order: "desc" as const, min: 0, max: 100 } };
const html = '<div></div><script>window.labShared && window.labShared.pick(0)</script>';
const storeNeeds = JSON.stringify([{ kind: "store", what: "みんなの投票", why: "割合を見せるため" }]);
const aiNeeds = JSON.stringify([{ kind: "ai", what: "あだ名", why: "" }, { kind: "store", what: "投票", why: "" }]);

function addProject(opts: { needs?: string | null; needsDone?: number; html?: string } = {}): number {
  const lp = opts.html === undefined ? null : JSON.stringify({ headline: "h", tool: { html: opts.html, shareText: "s" } });
  return Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, needs, needs_done, lp) VALUES ('t', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', ?, ?, ?)")
    .run(opts.needs ?? null, opts.needsDone ?? 0, lp).lastInsertRowid);
}
const addDev = (projectId: number) => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', 'p', 'r', '{}')").run(projectId).lastInsertRowid);
const approve = (id: number) => approveGateSpecs(getProject(id)!, currentGateDigest(getProject(id)!) ?? "");

test("共有の保存の決まりの形: 選択肢（2〜12個・重ならない・30文字まで）かスコアの決まり（desc/asc・min<max）の少なくとも一方", () => {
  assert.deepEqual(toolSharedSpecOf(spec), spec);
  assert.deepEqual(toolSharedSpecOf({ choices: ["a", "b"] }), { choices: ["a", "b"] });
  assert.deepEqual(toolSharedSpecOf({ score: { order: "asc", min: 0.5, max: 9.5 } }), { score: { order: "asc", min: 0.5, max: 9.5 } });
  for (const bad of [null, {}, { choices: ["a"] }, { choices: Array.from({ length: TOOL_SHARED_CHOICES_MAX + 1 }, (_, i) => `c${i}`) }, { choices: ["a", "a"] }, { choices: ["a", " b"] }, { choices: ["a", "x".repeat(31)] }, { score: { order: "up", min: 0, max: 1 } }, { score: { order: "desc", min: 1, max: 1 } }, { score: { order: "desc", min: 0, max: Infinity } }]) {
    assert.equal(typeof toolSharedSpecOf(bad), "string", JSON.stringify(bad));
  }
});

test("頼みの形と決まりに合うか: 選択肢の番号の範囲・スコアの範囲", () => {
  assert.deepEqual(toolSharedOpOf({ op: "pick", choice: 2 }), { op: "pick", choice: 2 });
  assert.deepEqual(toolSharedOpOf({ op: "count" }), { op: "count" });
  for (const bad of [null, { op: "pick", choice: -1 }, { op: "pick", choice: 1.5 }, { op: "score", value: "3" }, { op: "score", value: NaN }, { op: "text", value: "x" }]) assert.equal(toolSharedOpOf(bad), null, JSON.stringify(bad));
  assert.equal(sharedOpFits({ op: "pick", choice: 2 }, spec), true);
  assert.equal(sharedOpFits({ op: "pick", choice: 3 }, spec), false);
  assert.equal(sharedOpFits({ op: "score", value: 101 }, spec), false);
  assert.equal(sharedOpFits({ op: "pick", choice: 0 }, { score: spec.score }), false);
  assert.equal(sharedOpFits({ op: "score", value: 1 }, { choices: spec.choices }), false);
});

test("答えの形: 頼んだ種類の決まった形のときだけ受け取り、ほかは failed", () => {
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "pick", counts: [3, 1, 0], mine: 1 }, "pick"), { ok: true, op: "pick", counts: [3, 1, 0], mine: 1 });
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "score", rank: 2, total: 5, best: 88 }, "score"), { ok: true, op: "score", rank: 2, total: 5, best: 88 });
  assert.deepEqual(toolSharedAnswerOf({ ok: false, reason: "limit" }, "pick"), { ok: false, reason: "limit" });
  for (const [bad, want] of [[{ ok: true, op: "score", rank: 1, total: 1, best: 1 }, "pick"], [{ ok: true, op: "pick", counts: [1], mine: 1 }, "pick"], [{ ok: true, op: "score", rank: 6, total: 5, best: 1 }, "score"], [{ ok: true, op: "count", players: -1 }, "count"], [{ ok: false, reason: "x" }, "count"], [null, "count"]] as const) {
    assert.deepEqual(toolSharedAnswerOf(bad, want), { ok: false, reason: "failed" }, JSON.stringify(bad));
  }
});

test("決まりの取り出し: lab-shared の script だけを除く。機械のチェック: 許していない案件で window.labShared を使うと止める", () => {
  const tag = `<script type="application/json" id="lab-shared">${JSON.stringify(spec)}</script>`;
  const r = takeSharedScript(`${html}\n${tag}`);
  assert.equal(r.html, `${html}\n`);
  assert.deepEqual(JSON.parse(r.json!), spec);
  assert.ok(takeSharedScript(tag + tag).error);
  assert.equal(usesToolShared(html), true);
  assert.ok(staticToolIssues(html).some((x) => x.includes("labShared")));
  assert.deepEqual(staticToolIssues(html, false, { shared: true }), []);
});

test("作ったツールのチェック: 人が「済み」にして許した仕組みは、チェックでも使ってよい（渡さないと、許した案件も止まり続けた。案件84）", () => {
  const allowed = getProject(addProject({ needs: aiNeeds, needsDone: 1, html }))!;
  assert.deepEqual({ ai: toolGates(allowed).ai, shared: toolGates(allowed).shared, record: toolGates(allowed).record }, { ai: true, shared: true, record: false });
  assert.deepEqual(staticToolIssues(html, false, toolGates(allowed)), []);
  const waiting = getProject(addProject({ needs: storeNeeds, needsDone: 0, html }))!;
  assert.ok(staticToolIssues(html, false, toolGates(waiting)).some((x) => x.includes("labShared")));
  const none = getProject(addProject({ needs: null, html }))!;
  assert.ok(staticToolIssues(html, false, toolGates(none)).some((x) => x.includes("labShared")));
});

test("使ってよい案件と承認: 保存の場所が要る案件を人が「済み」にしたときだけ。承認はコードと決まり（AI の指示と一緒に）の組み合わせごと", () => {
  assert.equal(sharedAllowed({ needs: storeNeeds, needs_done: 1 }), true);
  assert.equal(sharedAllowed({ needs: storeNeeds, needs_done: 0 }), false);
  const id = addProject({ needs: aiNeeds, needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  const onlyShared = currentGateDigest(getProject(id)!);
  // AI の指示も添えると、組み合わせの印が変わる
  replaceAiSpec(id, html, { instruction: "あだ名を付ける", inputMax: 10, outputMax: 20 });
  assert.notEqual(currentGateDigest(getProject(id)!), onlyShared);
  assert.equal(approveGateSpecs(getProject(id)!, onlyShared!), false);
  assert.equal(gatesApproved(getProject(id)!), false);
  assert.equal(approve(id), true);
  assert.equal(gateSpecFor("shared", id, html)?.approved, true);
  assert.equal(gateSpecFor("ai", id, html)?.approved, true);
  assert.equal(gatesApproved(getProject(id)!), true);
  assert.equal(gateEverApproved(id), true);
  // 公開する中身に、承認した決まりを両方入れる。画面に読むときも、共有の保存の決まりはそのまま残す（指示の本文は落とす）
  const out = withToolAi(getProject(id)!, { headline: "h", tool: { html, shareText: "s", shared: { choices: ["紛れた", "選択肢"] } } });
  assert.deepEqual((out.tool as { shared?: unknown }).shared, spec);
  const lp = normalizeLp({ headline: "h", subheadline: "s", cta: "c", features: [], faq: [], tool: { html, shareText: "s", ...(out.tool as object) } });
  assert.deepEqual(lp.tool?.shared, spec);
  assert.deepEqual(lp.tool?.ai, { inputMax: 10, outputMax: 20 });
  // 直す人に渡すツールには、両方の決まりを付ける
  const fix = toolHtmlForFix(id, html);
  const a = takeAiScript(fix);
  const sh = takeSharedScript(a.html);
  assert.equal(sh.html.trim(), html);
  assert.deepEqual(toolSharedSpecOf(JSON.parse(sh.json!)), spec);
  assert.equal(typeof toolAiSpecOf(JSON.parse(a.json!)), "object");
  // 保存の場所の許しがない案件では、共有の保存の決まりは承認しない
  const other = addProject({ needs: JSON.stringify([{ kind: "ai", what: "x", why: "" }]), needsDone: 1, html });
  replaceGateSpec("shared", other, html, spec);
  assert.equal(approve(other), false);
});

test("ツールを入れる: 許されていない案件には共有の保存の決まりを入れられない。許された案件で labShared を使うなら決まりが要る", () => {
  const tag = (v: unknown) => `<script type="application/json" id="lab-shared">${JSON.stringify(v)}</script>`;
  const denied = addProject({ needs: null, html: "<p>x</p><script></script>" });
  assert.throws(() => startDevUpload(addDev(denied), `${html}${tag(spec)}`), /許されていない/);
  const allowed = addProject({ needs: storeNeeds, needsDone: 1, html: "<p>x</p><script></script>" });
  assert.throws(() => startDevUpload(addDev(allowed), html), /lab-shared/);
  assert.throws(() => startDevUpload(addDev(allowed), `${html}${tag({ choices: ["a"] })}`), /choices/);
  assert.equal(gateSpecFor("shared", allowed, html), null);
});

test("ページの中継: 答えは頼みに付いてきた通り道でだけ返し、頼みの形が違えば invalid、中継しないときは unavailable", async () => {
  const ask = (op: unknown, askShared?: (o: ToolSharedOp) => Promise<ToolSharedAnswer>) => {
    const ch = new MessageChannel();
    const got = new Promise<unknown>((ok) => { ch.port1.onmessage = (m) => ok(m.data); });
    relayToolShared({ data: { __lab: "shared", op }, ports: [ch.port2], source: {} }, askShared, new WeakSet());
    return got.finally(() => ch.port1.close());
  };
  assert.deepEqual(await ask({ op: "count" }), { ok: false, reason: "unavailable" });
  assert.deepEqual(await ask({ op: "pick", choice: -1 }, async () => ({ ok: true, op: "count", players: 1 })), { ok: false, reason: "invalid" });
  assert.deepEqual(await ask({ op: "count" }, async () => ({ ok: true, op: "count", players: 7 })), { ok: true, op: "count", players: 7 });
  assert.equal(relayToolShared({ data: { __lab: "ai-ask" }, ports: [], source: {} }, undefined, new WeakSet()), false);
});

test("サーバー: 使えるようにしていないときは unavailable。公開中の版の決まりに合う頼みだけを書き、断られたら理由を返す", async () => {
  // 11/29 に使えるようにした（needs.ts の保存の場所の ready と一緒）
  assert.equal(TOOL_SHARED_LIVE, true);
  const calls: string[] = [];
  const deps = (o: Partial<ToolSharedDeps> = {}): ToolSharedDeps => ({
    live: true,
    ip: { hash: "h", day: "2026-11-29" },
    spec: async (slug, version) => (slug === "p9" && version === 2 ? spec : null),
    pick: async (r) => { calls.push(`pick:${r.choice}:${r.ipHash}@${r.ipDay}`); return { counts: [1, 2, 0], mine: r.choice }; },
    score: async (r) => { calls.push(`score:${r.value}`); return { rank: 1, total: 3, best: r.value }; },
    count: async () => 12,
    answers: async (r) => { calls.push(`answers:${r.picks.join(",")}`); return { counts: [[1, 0], [0, 2]], mine: r.picks }; },
    tally: async () => [[1, 0], [0, 2]],
    ...o,
  });
  const body = (op: unknown, extra: object = {}) => ({ slug: "p9", version: 2, visitorId: "v-1", op, ...extra });
  assert.deepEqual(await answerToolShared(body({ op: "count" }), deps({ live: false })), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolShared(body({ op: "count" }, { version: 1 }), deps()), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolShared(body({ op: "pick", choice: 3 }), deps()), { ok: false, reason: "invalid" });
  assert.deepEqual(await answerToolShared(body({ op: "score", value: 101 }), deps()), { ok: false, reason: "invalid" });
  assert.deepEqual(await answerToolShared(body({ op: "pick", choice: 1 }, { visitorId: "a b" }), deps()), { ok: false, reason: "invalid" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await answerToolShared(body({ op: "pick", choice: 1 }), deps()), { ok: true, op: "pick", counts: [1, 2, 0], mine: 1 });
  assert.deepEqual(await answerToolShared(body({ op: "score", value: 88 }), deps()), { ok: true, op: "score", rank: 1, total: 3, best: 88 });
  assert.deepEqual(await answerToolShared(body({ op: "count" }), deps()), { ok: true, op: "count", players: 12 });
  // 断った理由は分けて返す（止めている・公開中でないは unavailable、回数を使い切ったら limit。PR #244 の ai-review の指摘）
  assert.deepEqual(await answerToolShared(body({ op: "pick", choice: 0 }), deps({ pick: async () => "limit" })), { ok: false, reason: "limit" });
  assert.deepEqual(await answerToolShared(body({ op: "score", value: 1 }), deps({ score: async () => "unavailable" })), { ok: false, reason: "unavailable" });
  assert.deepEqual(await answerToolShared(body({ op: "count" }), deps({ count: async () => "failed" })), { ok: false, reason: "failed" });
  assert.deepEqual(calls, ["pick:1:h@2026-11-29", "score:88"]);
});

test("自動改善: 前に承認したことのある仕組みごとに、今のコードの決まりが承認済みのときだけ差し替えてよい（PR #244 の ai-review の指摘）", () => {
  const id = addProject({ needs: aiNeeds, needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  replaceAiSpec(id, html, { instruction: "あだ名", inputMax: 10, outputMax: 20 });
  approve(id);
  assert.equal(gatesApproved(getProject(id)!), true);
  // 新しいコードに、共有の保存の決まりだけを承認済みで付けた（AI の決まりが外れた）
  const html2 = `${html}<!-- v2 -->`;
  db().prepare("UPDATE projects SET lp = ? WHERE id = ?").run(JSON.stringify({ headline: "h", tool: { html: html2, shareText: "s" } }), id);
  replaceGateSpec("shared", id, html2, spec);
  db().prepare("UPDATE tool_shared_specs SET approved_at = datetime('now') WHERE project_id = ?").run(id);
  assert.equal(gatesApproved(getProject(id)!), false);
});

test("承認のカード: 表示する決まりと印を1回の読み取りで作る。前の形の aiDigest も残す", () => {
  const id = addProject({ needs: aiNeeds, needsDone: 1, html });
  assert.equal(gatesSnapshot(id), null);
  replaceGateSpec("shared", id, html, spec);
  const snap = gatesSnapshot(id)!;
  assert.equal(snap.digest, currentGateDigest(getProject(id)!));
  assert.deepEqual(snap.shared?.spec, spec);
  assert.equal(snap.ai, null);
  assert.equal(approveGateSpecs(id, snap.digest), true);
  assert.equal(typeof aiDigest(html, { instruction: "x", inputMax: 1, outputMax: 1 }), "string");
});

test("作るときの決まり: 共有の保存の決まりは、人が許した案件のときだけ渡す", () => {
  assert.ok(!toolRules(null).includes("window.labShared"));
  const rules = toolRules(null, false, null, false, true);
  assert.ok(rules.includes("window.labShared.pick"));
  assert.ok(rules.includes('id="lab-shared"'));
});

test("作るときの決まり: 選択肢の番号は 0 から数えると書き、端末の中だけで処理する決まりに共有の保存の例外も書く（PR #245 の ai-review の指摘）", () => {
  const rules = toolRules(null, false, null, false, true);
  assert.ok(rules.includes("最初の選択肢は pick(0)"));
  assert.ok(rules.includes("選んだ番号とスコアの数だけを window.labShared に渡すとき"));
  assert.ok(!rules.includes("window.labAi.ask に渡すとき"));
  const both = toolRules(null, false, null, true, true);
  assert.ok(both.includes("window.labAi.ask に渡すときと、訪問者が選んだ"));
});

test("公開の承認: 添えた決まりを承認できないとき（許可が取り消された）は、承認リクエストを変えずに断り、公開に進まない（PR #245 の ai-review の指摘）", async () => {
  const id = addProject({ needs: storeNeeds, needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  const digest = currentGateDigest(getProject(id)!)!;
  db().prepare("UPDATE projects SET needs_done = 0 WHERE id = ?").run(id);
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'p', 'r', '{}')").run(id).lastInsertRowid);
  await assert.rejects(decide(ap, "approve", undefined, { aiDigest: digest }), /承認できませんでした/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "pending");
  assert.equal(getProject(id)!.stage, "lp");
});

test("承認: 承認待ちの決まりの仕組みのうち、1つでも許可がなければ、どれも承認しない（片方だけ承認しない。PR #245 の ai-review の指摘）", () => {
  const id = addProject({ needs: JSON.stringify([{ kind: "store", what: "投票", why: "" }]), needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  replaceAiSpec(id, html, { instruction: "あだ名", inputMax: 10, outputMax: 20 }); // AI の許しはない
  assert.equal(approve(id), false);
  assert.equal(gateSpecFor("shared", id, html)?.approved, false);
  assert.equal(gateSpecFor("ai", id, html)?.approved, false);
  assert.equal(gateEverApproved(id), false);
});

test("公開の承認: 承認済みの決まりの仕組みの許可が取り消されていたら、公開に進まない。すべて承認済みで許可もあれば、書かずに通す（PR #245 の ai-review の指摘）", async () => {
  const id = addProject({ needs: storeNeeds, needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  const digest = currentGateDigest(getProject(id)!)!;
  assert.equal(approveGateSpecs(id, digest), true);
  // すべて承認済みで許可もある: もう一度呼んでも true（書くものはない）
  assert.equal(approveGateSpecs(id, digest), true);
  // 許可が取り消された
  db().prepare("UPDATE projects SET needs_done = 0 WHERE id = ?").run(id);
  assert.equal(approveGateSpecs(id, digest), false);
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'p', 'r', '{}')").run(id).lastInsertRowid);
  await assert.rejects(decide(ap, "approve", undefined, { aiDigest: digest }), /承認できませんでした/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "pending");
});

test("公開の承認: すべて承認済みなら、印を送らなくても通り、許可だけ確かめ直す（PR #246 の ai-review の指摘）", async () => {
  const id = addProject({ needs: storeNeeds, needsDone: 1, html });
  replaceGateSpec("shared", id, html, spec);
  approve(id);
  const ap = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', 'p', 'r', '{}')").run(id).lastInsertRowid);
  db().prepare("UPDATE projects SET needs_done = 0 WHERE id = ?").run(id);
  await assert.rejects(decide(ap, "approve"), /承認できませんでした/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(ap) as { status: string }).status, "pending");
});

test("設問ごとの答え（polls）: 決まり・頼み・答えの形を確かめる（12/4 に運営者が決めた。#89 のように設問ごとの答えをみんなと比べる遊び）", () => {
  // 決まり: 設問の数は1〜30、選択肢の数は2〜12
  assert.deepEqual(toolSharedSpecOf({ polls: { questions: 25, choices: 11 } }), { polls: { questions: 25, choices: 11 } });
  assert.deepEqual(toolSharedSpecOf({ choices: ["a", "b"], polls: { questions: 3, choices: 2 } }), { choices: ["a", "b"], polls: { questions: 3, choices: 2 } });
  for (const bad of [{ questions: 0, choices: 11 }, { questions: TOOL_SHARED_POLL_QUESTIONS_MAX + 1, choices: 11 }, { questions: 25, choices: 1 }, { questions: 25, choices: TOOL_SHARED_CHOICES_MAX + 1 }, { questions: 2.5, choices: 3 }, "x"]) {
    assert.equal(typeof toolSharedSpecOf({ polls: bad }), "string", JSON.stringify(bad));
  }
  // 頼み: answers は番号か null（飛ばした設問）の配列で、少なくとも1つ答えている。tally は読むだけ
  assert.deepEqual(toolSharedOpOf({ op: "answers", picks: [0, null, 10] }), { op: "answers", picks: [0, null, 10] });
  assert.deepEqual(toolSharedOpOf({ op: "tally" }), { op: "tally" });
  for (const bad of [[], [null, null], [1.5], [-1], ["1"], Array(31).fill(0)]) assert.equal(toolSharedOpOf({ op: "answers", picks: bad }), null, JSON.stringify(bad));
  // 決まりに合うか: 設問の数がちょうど同じで、番号が選択肢の数より小さい
  const spec = { polls: { questions: 3, choices: 11 } };
  assert.equal(sharedOpFits({ op: "answers", picks: [0, null, 10] }, spec), true);
  assert.equal(sharedOpFits({ op: "answers", picks: [0, 10] }, spec), false);
  assert.equal(sharedOpFits({ op: "answers", picks: [0, 11, 1] }, spec), false);
  assert.equal(sharedOpFits({ op: "tally" }, spec), true);
  assert.equal(sharedOpFits({ op: "tally" }, { choices: ["a", "b"] }), false);
  assert.equal(sharedOpFits({ op: "answers", picks: [0] }, { choices: ["a", "b"] }), false);
  // 答え: 設問ごと・選択肢ごとの人数の形のときだけ受け取る
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "answers", counts: [[1, 0], [0, 2]], mine: [0, null] }, "answers"), { ok: true, op: "answers", counts: [[1, 0], [0, 2]], mine: [0, null] });
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "tally", counts: [[3, 1]] }, "tally"), { ok: true, op: "tally", counts: [[3, 1]] });
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "answers", counts: [[1, 0]], mine: [2] }, "answers"), { ok: false, reason: "failed" });
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "tally", counts: [[-1, 0]] }, "tally"), { ok: false, reason: "failed" });
  assert.deepEqual(toolSharedAnswerOf({ ok: true, op: "tally", counts: [[1]] }, "tally"), { ok: false, reason: "failed" });
});

test("設問ごとの答え（polls）: サーバーは、公開中の版の決まりに合う頼みだけを書き、読むだけの tally は書かない", async () => {
  const calls: string[] = [];
  const deps: ToolSharedDeps = {
    live: true,
    ip: { hash: "h", day: "2026-12-04" },
    spec: async (slug, version) => (slug === "p89" && version === 1 ? { polls: { questions: 2, choices: 11 } } : null),
    pick: async () => "failed",
    score: async () => "failed",
    count: async () => 0,
    answers: async (r) => { calls.push(`answers:${r.picks.join(",")}:${r.ipHash}`); return { counts: [[0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]], mine: r.picks }; },
    tally: async () => { calls.push("tally"); return [[0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]]; },
  };
  const body = (op: unknown, slug = "p89") => ({ slug, version: 1, visitorId: "v-1", op });
  const a = await answerToolShared(body({ op: "answers", picks: [1, 10] }), deps);
  assert.equal(a.ok && a.op, "answers");
  assert.deepEqual(await answerToolShared(body({ op: "answers", picks: [1] }), deps), { ok: false, reason: "invalid" }, "設問の数が違う");
  assert.deepEqual(await answerToolShared(body({ op: "answers", picks: [1, 11] }), deps), { ok: false, reason: "invalid" }, "選択肢の数を超える");
  assert.deepEqual(await answerToolShared(body({ op: "tally" }, "p90"), deps), { ok: false, reason: "unavailable" }, "公開中の決まりがない");
  const t = await answerToolShared(body({ op: "tally" }), deps);
  assert.equal(t.ok && t.op, "tally");
  assert.deepEqual(calls, ["answers:1,10:h", "tally"]);
  // 断られたら理由を返す
  assert.deepEqual(await answerToolShared(body({ op: "answers", picks: [1, 10] }), { ...deps, answers: async () => "limit" }), { ok: false, reason: "limit" });
});

test("設問ごとの答え（polls）: 枠の中の window.labShared に answers と tally がある。形が違えば invalid、ページがないときは unavailable（ブラウザがあるときだけ）", async (t) => {
  const browser = await launch();
  if (typeof browser === "string") return t.skip(browser);
  try {
    const page = await browser.newPage();
    await page.setContent(wrapToolHtml("<p>x</p>"));
    const got = await page.evaluate(async () => {
      const s = (window as unknown as { labShared: { answers: (a: unknown) => Promise<unknown>; tally: () => Promise<unknown> } }).labShared;
      const sparse: unknown[] = []; sparse[1] = 1;
      return { bad: [await s.answers([]), await s.answers([1.5]), await s.answers("x"), await s.answers([null, null]), await s.answers(Array(31).fill(0)), await s.answers([Infinity]), await s.answers(sparse), await s.answers([-1])], ok: await s.answers([1, null]), tally: await s.tally() };
    });
    assert.deepEqual(got.bad, Array(8).fill({ ok: false, reason: "invalid" }), "全部 null・31問・無限大・穴の空いた配列・負の数も、ページに送らずに断る（PR #311 の ai-review の指摘）");
    // 枠の外（親のページがない）では、使えないと答える
    assert.deepEqual(got.ok, { ok: false, reason: "unavailable" });
    assert.deepEqual(got.tally, { ok: false, reason: "unavailable" });
  } finally {
    await browser.close();
  }
});

test("設問ごとの答え（polls）: 案件に要るものの「保存の場所」の説明に、できることとして書く（アイデア出し・設計の AI に伝えるため。12/4 に運営者が決めた）", () => {
  assert.match(NEED_KINDS.store.hint, /設問ごとの答えの人数（30問・12択まで）/);
  assert.match(NEED_KINDS.store.hint, /自由な文は保存できない/);
});

test("設問ごとの答え（polls）: 書き込む頼みかの判定・穴の空いた配列・承認した数とそろわない人数の表（PR #311 の ai-review の指摘）", async () => {
  assert.deepEqual(["pick", "score", "answers", "count", "tally", "x"].map(sharedOpWrites), [true, true, true, false, false, false]);
  const sparse: unknown[] = []; sparse[1] = 1;
  assert.equal(toolSharedOpOf({ op: "answers", picks: sparse }), null, "穴の空いた配列は、番号が1つあっても通さない");
  assert.equal(toolSharedOpOf({ op: "answers", picks: [Number.MAX_SAFE_INTEGER + 2] }), null);
  const deps: ToolSharedDeps = {
    live: true,
    ip: { hash: "h", day: "2026-12-04" },
    spec: async () => ({ polls: { questions: 2, choices: 3 } }),
    pick: async () => "failed",
    score: async () => "failed",
    count: async () => 0,
    answers: async (r) => ({ counts: [[1, 0, 0]], mine: r.picks }),
    tally: async () => [[1, 0, 0], [0, 1]],
  };
  const body = (op: unknown) => ({ slug: "p89", version: 1, visitorId: "v-1", op });
  assert.deepEqual(await answerToolShared(body({ op: "answers", picks: [0, 1] }), deps), { ok: false, reason: "failed" }, "設問の数が足りない表");
  assert.deepEqual(await answerToolShared(body({ op: "tally" }), deps), { ok: false, reason: "failed" }, "行の長さがそろわない表");
  const ok = await answerToolShared(body({ op: "tally" }), { ...deps, tally: async () => [[1, 0, 0], [0, 1, 0]] });
  assert.equal(ok.ok && ok.op, "tally");
});

test("AIがツールを作り直したら、前の版のコードに添えた共有の保存の決まりを新しいコードにも添える（承認は取り直す。#86 の第2版で順位と人数が出なくなった。12/10 に運営者が見つけた）", () => {
  const v1 = '<div>v1</div><script>window.labShared && window.labShared.score(10)</script>';
  const v2 = '<div>v2</div><script>window.labShared && window.labShared.score(20)</script>';
  const id = addProject({ needs: storeNeeds, needsDone: 1, html: v1 });
  const s1 = { score: { order: "desc" as const, min: 1, max: 100000 } };
  replaceGateSpec("shared", id, v1, s1);
  assert.ok(approve(id));
  // 作り直した版（決まりなし）にすると、窓口を使っているのに決まりがない
  db().prepare("UPDATE projects SET lp = ? WHERE id = ?").run(JSON.stringify({ headline: "h", tool: { html: v2, shareText: "s" } }), id);
  assert.deepEqual(gatesMissing(getProject(id)!), ["shared"]);
  // 公開の承認のカードで、運営者にだけ知らせる（前に承認したことがあるので、作り直しで外れたと分かる）
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'publish', 'p', 'r')").run(id);
  assert.deepEqual(pendingApprovals(id, true).find((a) => a.kind === "publish")?.gateMissing, { labels: ["みんなで共有する保存"], ever: true });
  assert.equal(pendingApprovals(id, false).find((a) => a.kind === "publish")?.gateMissing, undefined);
  // 前の版の決まりを引き継ぐと、抜けはなくなり、承認待ちになる（承認は引き継がない）
  assert.deepEqual(carryGateSpecs(getProject(id)!, v1, v2), ["shared"]);
  assert.deepEqual(gateSpecFor("shared", id, v2), { spec: s1, approved: false });
  assert.deepEqual(gatesMissing(getProject(id)!), []);
  assert.equal(pendingApprovals(id, true).find((a) => a.kind === "publish")?.gateMissing, undefined);
  assert.equal(gatesApproved(getProject(id)!), false, "承認し直すまで、自動では差し替えない");
  // すでに決まりがある・窓口を使っていない・前の版に決まりがない・使ってよくない案件では、何もしない
  assert.deepEqual(carryGateSpecs(getProject(id)!, v1, v2), []);
  assert.deepEqual(carryGateSpecs(getProject(id)!, v1, "<div>使わない</div>"), []);
  assert.deepEqual(carryGateSpecs(getProject(id)!, "<div>前の版にも決まりなし</div>", '<script>window.labShared.score(1)</script>'), []);
  const other = addProject({ needs: storeNeeds, needsDone: 0, html: v1 });
  replaceGateSpec("shared", other, v1, s1);
  assert.deepEqual(carryGateSpecs(getProject(other)!, v1, v2), []);
  assert.deepEqual(gatesMissing(getProject(other)!), [], "使ってよくない案件は、抜けとして知らせない（窓口を使うこと自体をチェックが止める）");
});

test("作り直しで外れた決まりを、前の版のもので付け直す（AI は呼ばない）。公開中の版なら承認して公開の中身に入り、公開前の版は付けるだけ（#86。12/10 に運営者が決めた）", async () => {
  const v1 = '<div>v1</div><script>window.labShared && window.labShared.score(10)</script>';
  const v2 = '<div>v2</div><script>window.labShared && window.labShared.score(20)</script>';
  const s1 = { score: { order: "desc" as const, min: 1, max: 100000 } };
  const setup = (live: boolean) => {
    const id = addProject({ needs: storeNeeds, needsDone: 1, html: v1 });
    replaceGateSpec("shared", id, v1, s1);
    assert.ok(approve(id));
    // 承認していない、古い別の決まり（付け直すのは、承認したことのある方）
    replaceGateSpec("shared", id, '<div>v0</div><script>labShared</script>', { score: { order: "asc", min: 0, max: 9 } });
    db().prepare("UPDATE projects SET lp = ?, lp_version = 2, public_version = ?, public_slug = ?, stage = 'live' WHERE id = ?")
      .run(JSON.stringify({ headline: "h", tool: { html: v2, shareText: "s" } }), live ? 2 : 1, `p${id}`, id);
    return id;
  };
  const id = setup(true);
  const c = reattachCandidate(getProject(id)!);
  assert.deepEqual(c?.specs, { shared: s1 });
  assert.equal(c?.live, true);
  // 画面で見せたものと違う印では、何もしない
  await assert.rejects(reattachGates(id, "違う印"), /画面を読み直して/);
  assert.equal(gateSpecFor("shared", id, v2), null);
  // 出し直しに失敗したら、付けた決まりを外し、カードからやり直せる（PR #385 の ai-review の指摘）
  await assert.rejects(reattachGates(id, c!.digest, async () => { throw new Error("つながらない"); }), /出し直せませんでした/);
  assert.equal(gateSpecFor("shared", id, v2), null);
  assert.equal(reattachCandidate(getProject(id)!)?.digest, c!.digest);
  const sent: number[] = [];
  assert.deepEqual(await reattachGates(id, c!.digest, async (x) => { sent.push(x.id); return true; }), { approved: true, republished: true });
  assert.deepEqual(sent, [id]);
  assert.deepEqual(gateSpecFor("shared", id, v2), { spec: s1, approved: true });
  assert.deepEqual(gatesMissing(getProject(id)!), []);
  assert.equal(reattachCandidate(getProject(id)!), null, "付け直したら、カードは消える");
  assert.deepEqual(withToolAi(getProject(id)!, JSON.parse(getProject(id)!.lp!)).tool?.shared, s1, "公開の中身に決まりが入る");
  // 公開前の版は、付けるだけ（承認は公開の承認のカードで）
  const draft = setup(false);
  const dc = reattachCandidate(getProject(draft)!)!;
  assert.equal(dc.live, false);
  // 画面を開いたあとに公開の状態が変わったら、印が合わない（付けるだけのつもりで、承認して出し直さない。PR #385 の ai-review の指摘）
  db().prepare("UPDATE projects SET public_version = 2 WHERE id = ?").run(draft);
  assert.notEqual(reattachCandidate(getProject(draft)!)!.digest, dc.digest);
  db().prepare("UPDATE projects SET public_version = 1 WHERE id = ?").run(draft);
  assert.deepEqual(await reattachGates(draft, dc.digest, async () => { throw new Error("呼ばない"); }), { approved: false, republished: false });
  assert.deepEqual(gateSpecFor("shared", draft, v2), { spec: s1, approved: false });
  // 公開中の版で、ほかに承認していない決まり（その場の AI）が付いているときは、案を出さない（カードに出していない決まりまで承認しないように。PR #385 の ai-review の指摘）
  const both = addProject({ needs: aiNeeds, needsDone: 1, html: v1 });
  replaceGateSpec("shared", both, v1, s1);
  assert.ok(approve(both));
  const v2ai = '<div>v2</div><script>window.labShared && window.labShared.score(20); window.labAi && window.labAi.ask("x")</script>';
  db().prepare("UPDATE projects SET lp = ?, lp_version = 2, public_version = 2, public_slug = ?, stage = 'live' WHERE id = ?").run(JSON.stringify({ headline: "h", tool: { html: v2ai, shareText: "s" } }), `p${both}`, both);
  replaceAiSpec(both, v2ai, { instruction: "あだ名", inputMax: 10, outputMax: 20 });
  assert.equal(reattachCandidate(getProject(both)!), null);
  // 前の版に決まりがない案件には、案を出さない
  const none = addProject({ needs: storeNeeds, needsDone: 1, html: v2 });
  assert.equal(reattachCandidate(getProject(none)!), null);
});
