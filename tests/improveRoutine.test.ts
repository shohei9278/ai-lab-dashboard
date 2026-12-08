import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { planImprove, routineImproveTurn } from "../src/lib/loop";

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

test("朝の計画の直し: ルーティンにつながっていない・設定でオフ・止めるスイッチのときは、ルーティンに頼まない（これまでどおり AI が直す）", () => {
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
  } finally {
    unconfigure();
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
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'p', 'r', ?, 'approved', datetime('now', '-31 minutes'))").run(pid, JSON.stringify({ plan_task_id: taskId }));
  const trialId = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'q', 'c', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, pid).lastInsertRowid);
  startTrials();
  assert.equal((db().prepare("SELECT status FROM plan_trials WHERE id = ?").get(trialId) as { status: string }).status, "expired");
});

// 公開したあとの完了の処理が途中で失敗しても、予定・教訓・試しの更新はまとめて戻り、公開した版の番号で見回りがやり直す（PR #353 のレビューの指摘）
test("ルーティンの直し: 公開後の完了の処理が失敗したら、予定は承認待ちのまま戻り、見回り（retryRoutineImproves）が公開した版で済みにする", async () => {
  const { finishRoutineImprove, markRoutinePublished, retryRoutineImproves } = await import("../src/lib/plan");
  const pid = addLiveTool();
  const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`r184c-${pid}`).lastInsertRowid);
  const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '09:30', 'improve', ?, 'held')").run(planId, pid).lastInsertRowid);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'p', 'r', ?, 'approved', datetime('now'))").run(pid, JSON.stringify({ plan_task_id: taskId }));
  // 公開中の版の切り替えと同じトランザクションで、公開した版の番号が残っている
  markRoutinePublished(taskId, 2);
  const trialId = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches) VALUES (?, ?, datetime('now'), 'q', 'c', 'conversions', datetime('now', '+2 days'), 48, 20, '[]')").run(planId, pid).lastInsertRowid);
  const task = () => db().prepare("SELECT status FROM plan_tasks WHERE id = ?").get(taskId) as { status: string };
  const trial = () => db().prepare("SELECT status, started_at FROM plan_trials WHERE id = ?").get(trialId) as { status: string; started_at: string | null };
  // 試しを数え始める所で失敗させる
  db().exec("CREATE TRIGGER fail_r184 BEFORE UPDATE ON plan_trials BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    assert.throws(() => finishRoutineImprove(taskId, 2), /test failure/);
    assert.equal(task().status, "held");
    assert.deepEqual(trial(), { status: "open", started_at: null });
    await retryRoutineImproves(); // まだ失敗する間は、承認待ちのまま
    assert.equal(task().status, "held");
  } finally {
    db().exec("DROP TRIGGER fail_r184");
  }
  // 30分を過ぎても、公開した版の番号が残っているので、試しは閉じずに待つ
  db().prepare("UPDATE approvals SET decided_at = datetime('now', '-31 minutes') WHERE project_id = ? AND kind = 'dev'").run(pid);
  const { startTrials } = await import("../src/lib/trials");
  startTrials();
  assert.equal(trial().status, "open");
  await retryRoutineImproves();
  const t = db().prepare("SELECT status, result, done_at FROM plan_tasks WHERE id = ?").get(taskId) as { status: string; result: string; done_at: string };
  assert.equal(t.status, "done");
  assert.equal(t.result, "第2版に直して公開した（ルーティン）");
  assert.equal(trial().started_at, t.done_at);
});

// 公開中の版を切り替えた時点を境に、エラーの扱いを分ける（PR #353 のレビューの指摘）
const routineSetup = (tag: string) => {
  const pid = addLiveTool();
  const planId = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(`${tag}-${pid}`).lastInsertRowid);
  const taskId = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '09:30', 'improve', ?, 'held')").run(planId, pid).lastInsertRowid);
  const approvalId = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status, decided_at) VALUES (?, 'dev', 'p', 'r', ?, 'approved', datetime('now'))").run(pid, JSON.stringify({ plan_task_id: taskId })).lastInsertRowid);
  const state = () => ({
    publicVersion: (db().prepare("SELECT public_version AS v FROM projects WHERE id = ?").get(pid) as { v: number }).v,
    published: (JSON.parse((db().prepare("SELECT payload FROM approvals WHERE id = ?").get(approvalId) as { payload: string }).payload) as { published_version?: number }).published_version,
    approval: (db().prepare("SELECT status FROM approvals WHERE id = ?").get(approvalId) as { status: string }).status,
    devs: devs(pid).length,
    task: (db().prepare("SELECT status FROM plan_tasks WHERE id = ?").get(taskId) as { status: string }).status,
  });
  return { pid, taskId, state };
};
const PLAN = { why: "w", part: "p", metric: "uses", min_visits: 20, days: 3, before: 1 } as unknown as import("../src/lib/improveCheck").ImproveCheck;

test("ルーティンの直し: 公開中の版を切り替えたあとの処理が失敗しても投げず、公開した版・開発待ちの承認・公開した版の番号はそのまま。予定は済みになる", async () => {
  const { publishRoutineImprove } = await import("../src/lib/loop");
  const { switchPublicVersion } = await import("../src/lib/publish");
  const { pid, taskId, state } = routineSetup("r184d");
  // 切り替えたあと（答え合わせの記録など）で失敗する公開
  await publishRoutineImprove(pid, 2, { plan: PLAN, taskId }, async (id, v, _plan, hooks) => {
    switchPublicVersion(id, v, hooks);
    throw new Error("saveCheck failed");
  });
  assert.deepEqual(state(), { publicVersion: 2, published: 2, approval: "approved", devs: 1, task: "done" });
});

test("ルーティンの直し: 切り替えたあとにエラーの記録・完了の処理まで失敗しても投げず、公開した版の番号が残って見回りがやり直す", async () => {
  const { publishRoutineImprove } = await import("../src/lib/loop");
  const { retryRoutineImproves } = await import("../src/lib/plan");
  const { switchPublicVersion } = await import("../src/lib/publish");
  const { pid, taskId, state } = routineSetup("r184e");
  db().exec("CREATE TRIGGER fail_r184e_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'log failure'); END");
  db().exec("CREATE TRIGGER fail_r184e_tasks BEFORE UPDATE ON plan_tasks BEGIN SELECT RAISE(ABORT, 'task failure'); END");
  try {
    await publishRoutineImprove(pid, 2, { plan: PLAN, taskId }, async (id, v, _plan, hooks) => {
      switchPublicVersion(id, v, hooks);
      throw new Error("saveCheck failed");
    });
    assert.deepEqual(state(), { publicVersion: 2, published: 2, approval: "approved", devs: 1, task: "held" });
  } finally {
    db().exec("DROP TRIGGER fail_r184e_events");
    db().exec("DROP TRIGGER fail_r184e_tasks");
  }
  await retryRoutineImproves();
  assert.equal(state().task, "done");
});

test("ルーティンの直し: 公開した版の番号を残せなければ、公開中の版の切り替えも戻り、切り替える前の失敗として投げる（開発待ちに戻せる）", async () => {
  const { publishRoutineImprove } = await import("../src/lib/loop");
  const { switchPublicVersion } = await import("../src/lib/publish");
  const { pid, taskId, state } = routineSetup("r184f");
  db().exec("CREATE TRIGGER fail_r184f BEFORE UPDATE ON approvals BEGIN SELECT RAISE(ABORT, 'mark failure'); END");
  try {
    await assert.rejects(publishRoutineImprove(pid, 2, { plan: PLAN, taskId }, async (id, v, _plan, hooks) => {
      switchPublicVersion(id, v, hooks);
      return { kind: "published", detail: "", version: v };
    }), /mark failure/);
  } finally {
    db().exec("DROP TRIGGER fail_r184f");
  }
  assert.deepEqual(state(), { publicVersion: 1, published: undefined, approval: "approved", devs: 1, task: "held" });
});

// 公開サイトへの書き込みは確定したのに、手元の切り替え（と公開した版の番号の記録）が失敗したとき（PR #353 のレビューの指摘）
// 公開サイトに書き込む前に残した印（publishing_version）から、見回りが公開サイトの版を照らして、手元の切り替え・答え合わせ・予定の完了をやり直す
const payloadOf = (pid: number) => JSON.parse((db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev'").get(pid) as { payload: string }).payload) as { publishing_version?: number; publishing_at?: string; published_version?: number };
const ageMarker = (pid: number, min: number) => db().prepare("UPDATE approvals SET payload = json_set(payload, '$.publishing_at', datetime('now', ?)) WHERE project_id = ? AND kind = 'dev'").run(`-${min} minutes`, pid);

test("ルーティンの直し: 公開サイトに書き込んだあとで手元の切り替えが失敗しても、見回りが公開サイトの版を照らして、切り替え・答え合わせ・予定の完了をやり直す", async () => {
  const { publishRoutineImprove } = await import("../src/lib/loop");
  const { retryRoutineImproves } = await import("../src/lib/plan");
  const { switchPublicVersion } = await import("../src/lib/publish");
  const { pid, taskId, state } = routineSetup("r184g");
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 2, ?)").run(pid, LP);
  db().prepare("UPDATE approvals SET payload = json_set(payload, '$.improve', json(?)) WHERE project_id = ? AND kind = 'dev'").run(JSON.stringify({ plan: { why: "w", part: "p", metric: "use", minVisits: 20, days: 3, defaulted: [], before: 1 } }), pid);
  let site = 1;
  // 公開サイトへの書き込みは成功し、手元の切り替え（公開した版の番号の記録）が失敗する。announcePublish と同じく、エラーは受け流す
  db().exec("CREATE TRIGGER fail_r184g BEFORE UPDATE ON approvals WHEN json_extract(NEW.payload, '$.published_version') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'mark failure'); END");
  try {
    await publishRoutineImprove(pid, 2, { plan: PLAN, taskId }, async (id, v, _plan, hooks) => {
      site = v;
      try { switchPublicVersion(id, v, hooks); } catch { /* announcePublish が受け流す */ }
      return { kind: "held", detail: "" };
    });
  } finally {
    db().exec("DROP TRIGGER fail_r184g");
  }
  // 公開サイトは第2版なのに、手元は第1版・予定は承認待ちのまま。書き込む前の印だけが残っている
  assert.deepEqual(state(), { publicVersion: 1, published: undefined, approval: "approved", devs: 1, task: "held" });
  assert.equal(payloadOf(pid).publishing_version, 2);
  const readSite = async () => site;
  // 印を付けてすぐは、公開の途中かもしれないので触らない
  await retryRoutineImproves(readSite);
  assert.equal(state().task, "held");
  // 10分を過ぎたら、公開サイトの版を照らしてそろえる
  ageMarker(pid, 11);
  await retryRoutineImproves(readSite);
  assert.deepEqual(state(), { publicVersion: 2, published: 2, approval: "approved", devs: 1, task: "done" });
  assert.ok((db().prepare("SELECT improve_check FROM lp_versions WHERE project_id = ? AND version = 2").get(pid) as { improve_check: string | null }).improve_check);
});

test("ルーティンの直し: 書き込む前の印があっても、公開サイトの版が違うまま30分を過ぎたら、出なかったとして印を消す（予定は承認待ちのまま）", async () => {
  const { markRoutinePublishing, retryRoutineImproves } = await import("../src/lib/plan");
  const { pid, taskId, state } = routineSetup("r184h");
  markRoutinePublishing(taskId, 2);
  const readSite = async () => 1;
  ageMarker(pid, 11);
  await retryRoutineImproves(readSite);
  assert.equal(payloadOf(pid).publishing_version, 2);
  ageMarker(pid, 31);
  await retryRoutineImproves(readSite);
  assert.equal(payloadOf(pid).publishing_version, undefined);
  assert.deepEqual(state(), { publicVersion: 1, published: undefined, approval: "approved", devs: 1, task: "held" });
  // 公開サイトを読めないときは、印を残して次の見回りを待つ（投げない）
  markRoutinePublishing(taskId, 2);
  ageMarker(pid, 31);
  await retryRoutineImproves(async () => { throw new Error("read failure"); });
  assert.equal(payloadOf(pid).publishing_version, 2);
});

test("ルーティンの直し: 見回りで完了の処理とエラーの記録が両方失敗しても投げず、次の予定と、ふだんの計画の処理へ進む", async () => {
  const { markRoutinePublished, retryRoutineImproves, runPlanTasks } = await import("../src/lib/plan");
  const a = routineSetup("r184i");
  const b = routineSetup("r184j");
  markRoutinePublished(a.taskId, 2);
  markRoutinePublished(b.taskId, 2);
  const keep = getSettings();
  saveSettings({ dailyPlan: false });
  db().exec(`CREATE TRIGGER fail_r184i_task BEFORE UPDATE ON plan_tasks WHEN OLD.id = ${a.taskId} BEGIN SELECT RAISE(ABORT, 'task failure'); END`);
  db().exec("CREATE TRIGGER fail_r184i_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'log failure'); END");
  try {
    await retryRoutineImproves(async () => null);
    assert.equal(a.state().task, "held");
    assert.equal(b.state().task, "done");
    // ふだんの計画の処理（runPlanTasks）も、見回りの失敗で止まらない
    await runPlanTasks();
  } finally {
    db().exec("DROP TRIGGER fail_r184i_task");
    db().exec("DROP TRIGGER fail_r184i_events");
    saveSettings({ dailyPlan: keep.dailyPlan });
  }
  await retryRoutineImproves(async () => null);
  assert.equal(a.state().task, "done");
});
