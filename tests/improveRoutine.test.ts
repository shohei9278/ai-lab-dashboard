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
