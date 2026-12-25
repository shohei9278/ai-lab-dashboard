import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { getProject, improveFromJudge, planImprove, prepareLp, routineImproveTurn } from "../src/lib/loop";

// 朝の計画の、動くツールの直しは、だれが作ったツールでもクラウドの Claude Code（ルーティン）に頼む（12/6 に運営者が決めた）
const configure = () => {
  process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01TOOLS/fire";
  process.env.CLAUDE_TOOL_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_TOOL_TOKEN = "x".repeat(40);
};
const unconfigure = () => {
  delete process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL;
  delete process.env.CLAUDE_TOOL_ROUTINE_TOKEN;
  delete process.env.LAB_TOOL_TOKEN;
};
const LP = JSON.stringify({ headline: "h", subheadline: "s", features: [], cta: "c", tool: { html: "<button id=b>押す</button>" } });
// AI が作った（ツールの担当の記録が AI の）、公開中の全自動の案件
const addLiveTool = () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, public_version, public_slug) VALUES ('石割り', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', ?, 1, 1, ?)")
    .run(LP, `r${Date.now()}${Math.random()}`.replace(".", "")).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, tool_model) VALUES (?, 1, ?, 'claude-opus-5-5')").run(id, LP);
  return id;
};
const devs = (pid: number) => db().prepare("SELECT proposal, payload, status FROM approvals WHERE project_id = ? AND kind = 'dev'").all(pid) as { proposal: string; payload: string; status: string }[];

test("朝の計画の直し: ルーティンにつながっていれば、AI が作ったツールでも、AI を呼ばずにルーティンへの開発待ちにし、答え合わせを残す", async () => {
  const keep = getSettings();
  configure();
  saveSettings({ toolRoutineNormal: true, killSwitch: false, fullAuto: true });
  try {
    assert.equal(routineImproveTurn(), true);
    const pid = addLiveTool();
    const before = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n;
    const r = await planImprove(pid, "結果の画面に、もう一回のボタンを足す", { why: "続けて遊ぶ人が増える", part: "結果の画面", metric: "uses", min_visits: 20, days: 3 });
    assert.equal(r.kind, "held");
    assert.match(r.detail, /ルーティン/);
    // AI は呼ばない（ツールを書き直さない）
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n, before);
    const d = devs(pid);
    assert.equal(d.length, 1);
    assert.equal(d[0].status, "pending");
    assert.match(d[0].proposal, /朝の計画の指示で直す/);
    const payload = JSON.parse(d[0].payload) as { instruction: string; design: string; improve: { plan: { before: number; part: string } } };
    assert.equal(payload.instruction, "結果の画面に、もう一回のボタンを足す");
    assert.ok(payload.design);
    // 答え合わせは、頼んだ時の公開中の版（第1版）からの変化を見る
    assert.equal(payload.improve.plan.before, 1);
    // 公開中の版のまま集客を続ける
    assert.equal((db().prepare("SELECT stage FROM projects WHERE id = ?").get(pid) as { stage: string }).stage, "live");
    // 開発待ちがある間は、次の直しを重ねない
    assert.equal((await planImprove(pid, "もう一つ直す")).kind, "blocked");
  } finally {
    unconfigure();
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch, fullAuto: keep.fullAuto });
  }
});

test("朝の計画の直し: ルーティンにつながっていない・設定でオフ・止めるスイッチのときは、ルーティンに頼まない（AI にも書き直させない。12/15 に運営者が決めた）", async () => {
  const keep = getSettings();
  try {
    unconfigure();
    saveSettings({ toolRoutineNormal: true, killSwitch: false });
    assert.equal(routineImproveTurn(), false);
    configure();
    saveSettings({ toolRoutineNormal: false });
    assert.equal(routineImproveTurn(), false);
    saveSettings({ toolRoutineNormal: true, killSwitch: true });
    assert.equal(routineImproveTurn(), false);
    // ルーティンが使えないときも、ツールは AI に書き直させず、直しを見送る
    saveSettings({ toolRoutineNormal: false, killSwitch: false, fullAuto: true });
    const pid = addLiveTool();
    const before = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n;
    const r = await planImprove(pid, "結果の画面に、もう一回のボタンを足す");
    assert.equal(r.kind, "blocked");
    assert.match(r.detail, /ルーティン）が使えない/);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n, before);
    assert.deepEqual(devs(pid), []);
  } finally {
    unconfigure();
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch, fullAuto: keep.fullAuto });
  }
});

// 判断で「改善して再挑戦」になったときも、ツールはだれが作ったものでもルーティンに頼む（12/15 に運営者が決めた。前は API で AI がツール全体を書き直していた。#101 で GPT が時間切れ）
test("判断からの自動の改善: ツールはルーティンへの開発待ちにし、AI を呼ばない。ルーティンが使えなければ、書き直さずに今の版のまま集客を続ける", async () => {
  const keep = getSettings();
  try {
    configure();
    saveSettings({ toolRoutineNormal: true, killSwitch: false, fullAuto: true });
    const pid = addLiveTool();
    const before = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n;
    await improveFromJudge(getProject(pid)!, { decision: "improve", reason: "r", next_action: "結果の画面に、もう一回のボタンを足す", check: { why: "w", part: "結果の画面", metric: "uses", min_visits: 20, days: 3 } } as never);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n, before);
    const d = devs(pid);
    assert.equal(d.length, 1);
    assert.match(d[0].proposal, /判断の指示で直す/);
    assert.equal((JSON.parse(d[0].payload) as { instruction: string }).instruction, "結果の画面に、もう一回のボタンを足す");
    // ルーティンが使えないとき
    unconfigure();
    const off = addLiveTool();
    await improveFromJudge(getProject(off)!, { decision: "improve", reason: "r", next_action: "直す", check: null } as never);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls").get() as { n: number }).n, before);
    assert.deepEqual(devs(off), []);
    assert.equal(getProject(off)!.stage, "live");
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'collect' AND message LIKE '%書き直さずに今の版のまま%'").get(off));
  } finally {
    unconfigure();
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch, fullAuto: keep.fullAuto });
  }
});

test("ツールを作る・直す: ルーティンが使えないときも、AI が書いたツールの直しも、API でツールを書かない（開発待ちにする。12/15 に運営者が決めた）", async () => {
  const keep = getSettings();
  try {
    unconfigure();
    saveSettings({ toolRoutineNormal: false, killSwitch: false });
    const pid = addLiveTool();
    await prepareLp(pid, "結果の画面を大きくする", { keepCore: true, byHuman: true }).catch(() => undefined);
    // ツールを書く AI（ツール作成）は呼ばない
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ? AND purpose = 'ツール作成'").get(pid) as { n: number }).n, 0);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM lp_versions WHERE project_id = ?").get(pid) as { n: number }).n, 1);
  } finally {
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch });
  }
});

// ルーティンが入れた直しを、人の承認なしで差し替えてよいか（PR #342 の ai-review の指摘で、自動の改善より厳しくした）
test("差し替えてよいか: 自動テストを飛ばさずに通り、その場で AI・共有の保存の決まりが承認済みで、外部の API・記録を使わないときだけ", async () => {
  const { improvedToolReady } = await import("../src/lib/loop");
  const { replaceAiSpec } = await import("../src/lib/toolAi");
  const setup = (html: string, test: unknown) => {
    const lp = JSON.stringify({ headline: "h", subheadline: "s", features: [], cta: "c", tool: { html } });
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, public_version, public_slug) VALUES ('t', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'auto', ?, 2, 1, ?)")
      .run(lp, `g${Date.now()}${Math.random()}`.replace(".", "")).lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, 2, ?, ?)").run(id, lp, test === undefined ? null : JSON.stringify(test));
    return id;
  };
  const ok = { ok: true, errors: [] };
  assert.equal(improvedToolReady(setup("<button>押す</button>", ok), 2), true);
  // 自動テストがない・飛ばした・落ちた
  assert.equal(improvedToolReady(setup("<button>押す</button>", undefined), 2), false);
  assert.equal(improvedToolReady(setup("<button>押す</button>", { ok: false, skipped: "ブラウザがない", errors: [] }), 2), false);
  assert.equal(improvedToolReady(setup("<button>押す</button>", { ok: false, errors: ["動かない"] }), 2), false);
  // その場で AI を使う決まりが、まだ人に承認されていない（新しく使い始めた）
  const aiHtml = "<script>window.labAi.ask('x')</script>";
  const ai = setup(aiHtml, ok);
  replaceAiSpec(ai, aiHtml, { instruction: "答える", inputMax: 100, outputMax: 100 });
  assert.equal(improvedToolReady(ai, 2), false);
  // 前に承認したことがあるのに、決まりがない
  const ever = setup("<button>押す</button>", ok);
  db().prepare("UPDATE projects SET ai_approved_ever = 1 WHERE id = ?").run(ever);
  assert.equal(improvedToolReady(ever, 2), false);
  // 決まりを登録せずに、その場で AI・共有の保存を使い始めた（承認したこともない）。コードを見て止める（PR #342 の ai-review の指摘）
  assert.equal(improvedToolReady(setup("<script>window.labAi.ask('x')</script>", ok), 2), false);
  assert.equal(improvedToolReady(setup("<script>window.labShared.add('x')</script>", ok), 2), false);
  // 確かめるのは、テスト結果と同じ版のコード（案件の今のコードではない。PR #342 の ai-review の指摘）
  const mixed = setup("<button>押す</button>", ok);
  db().prepare("UPDATE lp_versions SET lp = ? WHERE project_id = ? AND version = 2").run(JSON.stringify({ headline: "h", tool: { html: "<script>window.labApi.call('w')</script>" } }), mixed);
  assert.equal(improvedToolReady(mixed, 2), false);
  // 外部の API・URLで呼び出せる記録を使うツール
  assert.equal(improvedToolReady(setup("<script>window.labApi.call('w')</script>", ok), 2), false);
  assert.equal(improvedToolReady(setup("<script>window.labRecord.save({})</script>", ok), 2), false);
});

// ルーティンが入れた直しを差し替えて公開したら、頼んだ朝の計画の予定を「済み」にし、試しを数え始める（提案箱 #184）
test("ルーティンの直し: 予定の番号を開発待ちに残し、差し替えて公開したら予定を済みにして試しが数え始める。開発待ちの間は試しを閉じない", async () => {
  const { finishRoutineImprove } = await import("../src/lib/plan");
  const { startTrials } = await import("../src/lib/trials");
  const keep = getSettings();
  configure();
  saveSettings({ toolRoutineNormal: true, killSwitch: false, fullAuto: true });
  try {
    const pid = addLiveTool();
    const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`r184-${pid}`).lastInsertRowid);
    const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, angle, status) VALUES (?, '09:30', 'improve', ?, '結果の画面に、もう一回のボタンを足す', 'running')").run(planId, pid).lastInsertRowid);
    const trialId = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'もう一回が増えるか', 'ボタンを足す', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, pid).lastInsertRowid);
    const r = await planImprove(pid, "結果の画面に、もう一回のボタンを足す", null, taskId);
    assert.equal(r.kind, "held");
    db().prepare("UPDATE plan_tasks SET status = 'held', result = ? WHERE id = ?").run(r.detail, taskId);
    const d = devs(pid);
    assert.equal((JSON.parse(d[0].payload) as { plan_task_id: number }).plan_task_id, taskId);
    const trial = () => db().prepare("SELECT status, started_at FROM plan_trials WHERE id = ?").get(trialId) as { status: string; started_at: string | null };
    // 開発待ちがある間は、直しを待っているので、試しを閉じない
    startTrials();
    assert.deepEqual(trial(), { status: "open", started_at: null });
    // 入れている途中（開発待ちを閉じた直後）も閉じない
    db().prepare("UPDATE approvals SET status = 'approved', decided_at = datetime('now') WHERE project_id = ? AND kind = 'dev'").run(pid);
    startTrials();
    assert.equal(trial().status, "open");
    // 差し替えて公開した: 予定が済みになり、試しが数え始める
    finishRoutineImprove(taskId, 2);
    const t = db().prepare("SELECT status, result, done_at FROM plan_tasks WHERE id = ?").get(taskId) as { status: string; result: string; done_at: string | null };
    assert.equal(t.status, "done");
    assert.equal(t.result, "第2版に直して公開した（ルーティン）");
    assert.ok(t.done_at);
    assert.equal(trial().status, "open");
    assert.equal(trial().started_at, t.done_at);
    // 2回目は何もしない（済みの予定は書き換えない）
    finishRoutineImprove(taskId, 3);
    assert.equal((db().prepare("SELECT result FROM plan_tasks WHERE id = ?").get(taskId) as { result: string }).result, "第2版に直して公開した（ルーティン）");
    assert.equal((JSON.parse(devs(pid)[0].payload) as { published_version: number }).published_version, 2, "開発待ちに残した版の番号も書き換えない");
  } finally {
    unconfigure();
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch, fullAuto: keep.fullAuto });
  }
});

test("ルーティンの直し: 開発待ちを閉じて30分を過ぎても予定が承認待ちのまま（人の承認に回った・入らなかった）なら、試しは届かなかったとして閉じる", async () => {
  const { startTrials } = await import("../src/lib/trials");
  const pid = addLiveTool();
  const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`r184b-${pid}`).lastInsertRowid);
  const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '09:30', 'improve', ?, 'held')").run(planId, pid).lastInsertRowid);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'p', 'r', ?, 'approved', datetime('now'))").run(pid, JSON.stringify({ plan_task_id: taskId }));
  const trialId = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'q', 'c', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, pid).lastInsertRowid);
  const status = () => (db().prepare("SELECT status FROM plan_trials WHERE id = ?").get(trialId) as { status: string }).status;
  // 30分は、渡した時刻（now）から数える
  startTrials(Date.now() + 29 * 60_000);
  assert.equal(status(), "open");
  startTrials(Date.now() + 31 * 60_000);
  assert.equal(status(), "expired");
});

// 公開したあとの完了の処理が途中で失敗しても、予定・教訓・試しの更新はまとめて戻り、公開した版の番号で見回りがやり直す（PR #353 のレビューの指摘）
test("ルーティンの直し: 公開後の完了の処理が失敗したら、予定は承認待ちのまま戻り、見回り（retryRoutineImproves）が公開した版で済みにする", async () => {
  const { finishRoutineImprove, retryRoutineImproves } = await import("../src/lib/plan");
  const pid = addLiveTool();
  const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`r184c-${pid}`).lastInsertRowid);
  const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '09:30', 'improve', ?, 'held')").run(planId, pid).lastInsertRowid);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'p', 'r', ?, 'approved', datetime('now'))").run(pid, JSON.stringify({ plan_task_id: taskId }));
  const trialId = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'q', 'c', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, pid).lastInsertRowid);
  const task = () => db().prepare("SELECT status FROM plan_tasks WHERE id = ?").get(taskId) as { status: string };
  const trial = () => db().prepare("SELECT status, started_at FROM plan_trials WHERE id = ?").get(trialId) as { status: string; started_at: string | null };
  // 試しを数え始める所で失敗させる
  db().exec("CREATE TRIGGER fail_r184 BEFORE UPDATE ON plan_trials BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    assert.throws(() => finishRoutineImprove(taskId, 2), /test failure/);
    assert.equal(task().status, "held");
    assert.deepEqual(trial(), { status: "open", started_at: null });
    retryRoutineImproves(); // まだ失敗する間は、承認待ちのまま
    assert.equal(task().status, "held");
  } finally {
    db().exec("DROP TRIGGER fail_r184");
  }
  // 30分を過ぎても、公開した版の番号が残っているので、試しは閉じずに待つ
  db().prepare("UPDATE approvals SET decided_at = datetime('now', '-31 minutes') WHERE project_id = ? AND kind = 'dev'").run(pid);
  const { startTrials } = await import("../src/lib/trials");
  startTrials();
  assert.equal(trial().status, "open");
  retryRoutineImproves();
  const t = db().prepare("SELECT status, result, done_at FROM plan_tasks WHERE id = ?").get(taskId) as { status: string; result: string; done_at: string };
  assert.equal(t.status, "done");
  assert.equal(t.result, "第2版に直して公開した（ルーティン）");
  assert.equal(trial().started_at, t.done_at);
});

// 人の承認に回ったルーティンの直し（みんなの記録などを使うツールは必ず回る）も、承認されて公開されたら、予定を「済み」にして答え合わせを始める（#90。12/11 に運営者が直すと決めた）
test("ルーティンの直し: 人の承認に回っても、承認されて公開されたら、見回りが予定を済みにして答え合わせを始める。却下なら始めない", async () => {
  const { retryRoutineImproves } = await import("../src/lib/plan");
  let n = 0;
  const setup = () => {
    const pid = addLiveTool();
    const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`approved-${pid}-${n++}`).lastInsertRowid);
    const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '09:30', 'improve', ?, 'held')").run(planId, pid).lastInsertRowid);
    for (const v of [2, 3]) db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, ?, ?)").run(pid, v, LP);
    const add = (kind: string, status: string, version: number, payload: unknown = {}) => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, lp_version, decided_at) VALUES (?, ?, 'p', 'r', ?, ?, ?, CASE WHEN ? = 'pending' THEN NULL ELSE '2026-12-11 02:27:59' END)").run(pid, kind, JSON.stringify(payload), status, version, status).lastInsertRowid);
    const plan = { why: "続けて遊ぶ人が増える", part: "結果の画面", metric: "results2", minVisits: 20, days: 5, defaulted: [], before: 1, at: "2026-12-11T00:32:42.000Z" };
    const dev = add("dev", "approved", 1, { instruction: "i", improve: { plan }, plan_task_id: taskId });
    return {
      pid, dev, add,
      publish: (v: number) => db().prepare("UPDATE projects SET lp_version = ?, public_version = ? WHERE id = ?").run(v, v, pid),
      task: () => db().prepare("SELECT status, result FROM plan_tasks WHERE id = ?").get(taskId) as { status: string; result: string | null },
      check: (v: number) => { const r = db().prepare("SELECT improve_check FROM lp_versions WHERE project_id = ? AND version = ?").get(pid, v) as { improve_check: string | null }; return r.improve_check ? JSON.parse(r.improve_check) as Record<string, unknown> : null; },
      mark: () => (JSON.parse((db().prepare("SELECT payload FROM approvals WHERE id = ?").get(dev) as { payload: string }).payload) as { published_version?: number }).published_version,
      plan,
    };
  };
  // ① #90 と同じ流れ: 頼んだ直し（第2版）に修正の指示を出し、直った第3版を承認した
  const a = setup();
  const p2 = a.add("publish", "pending", 2);
  retryRoutineImproves();
  assert.equal(a.task().status, "held", "承認を待っている間は、済みにしない");
  db().prepare("UPDATE approvals SET status = 'revised', decided_at = datetime('now') WHERE id = ?").run(p2);
  a.add("dev", "approved", 2, { instruction: "直し直し" });
  a.add("publish", "approved", 3);
  retryRoutineImproves();
  assert.equal(a.task().status, "held", "承認しても、公開中の版が替わるまでは済みにしない（公開に失敗したとき）");
  assert.equal(a.mark(), undefined);
  a.publish(3);
  retryRoutineImproves();
  assert.deepEqual(a.task(), { status: "done", result: "第3版に直して公開した（ルーティン）" });
  assert.deepEqual(a.check(3), { ...a.plan, at: "2026-12-11T02:27:59.000Z" }, "答え合わせは、承認した時刻から数える");
  assert.equal(a.check(2), null);
  assert.equal(a.mark(), 3);
  // 2回目は何もしない（答え合わせの結果が出たあとに、始めに戻さない）
  db().prepare("UPDATE lp_versions SET check_verdict = 'better' WHERE project_id = ? AND version = 3").run(a.pid);
  retryRoutineImproves();
  assert.equal((db().prepare("SELECT check_verdict FROM lp_versions WHERE project_id = ? AND version = 3").get(a.pid) as { check_verdict: string }).check_verdict, "better");
  // ② 公開か開発待ちを却下したら、あとで別の直しが公開されても、この予定の結果にしない
  for (const kind of ["publish", "dev"]) {
    const b = setup();
    b.add(kind, "rejected", 2);
    b.add("publish", "approved", 3);
    b.publish(3);
    retryRoutineImproves();
    assert.equal(b.task().status, "held", kind);
    assert.equal(b.check(3), null, kind);
  }
  // 公開の承認を待っている間に、その後ろで別の版が承認されて公開されても、この予定の結果にしない（PR #387 の ai-review の指摘）
  const w = setup();
  w.add("publish", "pending", 2);
  w.add("publish", "approved", 3);
  w.publish(3);
  retryRoutineImproves();
  assert.equal(w.task().status, "held");
  assert.equal(w.check(3), null);
  // 人の承認なしで公開して済んだ直しや、予定の番号のない古い直しを、あとの版の承認でもう一度公開したことにしない
  for (const how of ["done", "no-task"]) {
    const o = setup();
    if (how === "done") db().prepare("UPDATE plan_tasks SET status = 'done' WHERE project_id = ?").run(o.pid);
    else db().prepare("UPDATE approvals SET payload = json_remove(payload, '$.plan_task_id') WHERE id = ?").run(o.dev);
    o.add("publish", "approved", 3);
    o.publish(3);
    retryRoutineImproves();
    assert.equal(o.check(3), null, how);
    assert.equal(o.mark(), undefined, how);
  }
  // ③ 答え合わせを残す所で失敗したら、版の番号も残さず、次の見回りでやり直す
  const c = setup();
  c.add("publish", "approved", 2);
  c.publish(2);
  db().exec(`CREATE TRIGGER fail_approved BEFORE UPDATE ON lp_versions WHEN NEW.project_id = ${c.pid} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
  try {
    retryRoutineImproves();
    assert.equal(c.task().status, "held");
    assert.equal(c.mark(), undefined);
  } finally {
    db().exec("DROP TRIGGER fail_approved");
  }
  retryRoutineImproves();
  assert.equal(c.task().status, "done");
  assert.ok(c.check(2));
});

// 当たった芯の確認（core）は、シリーズ・学んだ新作・大きめの更新の案だけを止める判断待ちなので、当たった作品のページの直しは止めない（提案箱 #272）
test("朝の計画の直し: 当たった芯の確認だけがある集客中の案件は直す。公開の承認待ちがあれば今どおり見送る", async () => {
  const { improveApprovalWaiting, NON_BLOCKING_KINDS } = await import("../src/lib/loop");
  const keep = getSettings();
  configure();
  saveSettings({ toolRoutineNormal: true, killSwitch: false, fullAuto: true });
  try {
    assert.deepEqual(NON_BLOCKING_KINDS, ["core"]);
    const pid = addLiveTool();
    db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'core', '当たった芯を「x」にする', 'r', 'pending')").run(pid);
    assert.equal(improveApprovalWaiting(pid), false);
    const r = await planImprove(pid, "結果の画面に、もう一回のボタンを足す");
    assert.equal(r.kind, "held");
    assert.equal(devs(pid).length, 1);

    const other = addLiveTool();
    db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'core', '当たった芯を「x」にする', 'r', 'pending')").run(other);
    db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'publish', '公開する', 'r', 'pending')").run(other);
    assert.equal(improveApprovalWaiting(other), true);
    const r2 = await planImprove(other, "結果の画面に、もう一回のボタンを足す");
    assert.equal(r2.kind, "blocked");
    assert.equal(r2.detail, "この案件には承認待ちがあるため");
    assert.deepEqual(devs(other), []);
  } finally {
    unconfigure();
    saveSettings({ toolRoutineNormal: keep.toolRoutineNormal, killSwitch: keep.killSwitch, fullAuto: keep.fullAuto });
  }
});
