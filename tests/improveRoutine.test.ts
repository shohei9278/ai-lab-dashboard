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
