import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { autoPageFix, getProject, pageFixOf, pageFixTurn, resumePlan } from "../src/lib/loop";

const TOOL = "<button id=b>押す</button><script>document.getElementById('b').onclick=()=>{}</script>";
const lp = JSON.stringify({ headline: "鑑定", tool: { html: TOOL, shareText: "s" } });
const project = () => {
  const id = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version) VALUES ('鑑定', '学生', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, 2)",
  ).run(lp).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) SELECT id, lp_version, lp FROM projects WHERE id = ?").run(id);
  return id;
};

test("紹介ページだけの指摘（提案箱 #276）: ツールの指摘が0件のときだけ、自動で紹介ページを直す", () => {
  const p = { kind: "tool" as const, lp };
  assert.equal(pageFixTurn(p, { ok: false, issues: ["紹介ページ: steps の『桐箱』と画面の『鑑定札』の呼び方がずれている"] }), true);
  assert.equal(pageFixTurn(p, { ok: false, issues: ["デザイン: 見本カードが見出しに重なる", "紹介ページ: 誇大な表現"] }), true);
  // ツールの指摘が混ざる・指摘がない・チェックを通った・LPの案件・ツールがない版は、今までどおり
  assert.equal(pageFixTurn(p, { ok: false, issues: ["紹介ページ: 誇大な表現", "ボタンを押しても結果が出ない"] }), false);
  assert.equal(pageFixTurn(p, { ok: false, issues: [] }), false);
  assert.equal(pageFixTurn(p, { ok: true, issues: [] }), false);
  assert.equal(pageFixTurn({ kind: "lp" as const, lp }, { ok: false, issues: ["紹介ページ: 誇大な表現"] }), false);
  assert.equal(pageFixTurn({ kind: "tool" as const, lp: JSON.stringify({ headline: "h" }) }, { ok: false, issues: ["紹介ページ: 誇大な表現"] }), false);
});

test("紹介ページの自動の直しが、版を作る前に失敗したら、今の版のまま人の承認に回す（開発待ちにしない）", async () => {
  const id = project();
  // 紹介ページを書くAIを呼ぶので、テストでは失敗で終わる（キーがない）
  assert.equal(await autoPageFix(id, 2, { ok: false, issues: ["紹介ページ: 呼び方がずれている"] }), false);
  const kinds = (db().prepare("SELECT kind FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string }[]).map((e) => e.kind);
  assert.ok(kinds.includes("auto-page-fix"));
  assert.ok(kinds.includes("auto-page-fix-error"));
  assert.equal(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'dev'").get(id), undefined);
  assert.equal((db().prepare("SELECT lp_version FROM projects WHERE id = ?").get(id) as { lp_version: number }).lp_version, 2);
});

test("ツールの指摘が混ざる・版が変わっていたときは、直さない", async () => {
  const id = project();
  assert.equal(await autoPageFix(id, 2, { ok: false, issues: ["紹介ページ: ずれ", "結果が出ない"] }), false);
  assert.equal(await autoPageFix(id, 1, { ok: false, issues: ["紹介ページ: ずれ"] }), false);
  assert.equal(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind LIKE 'auto-page-fix%'").get(id), undefined);
});

test("今月の予算が自動の作り直しを休む線を越えていたら、AI を呼ばずに今の版のまま人の承認に回す（PR #508 のレビューの指摘）", async () => {
  const id = project();
  const before = getSettings().monthlyBudgetJpy;
  saveSettings({ monthlyBudgetJpy: 0 });
  try {
    assert.equal(await autoPageFix(id, 2, { ok: false, issues: ["紹介ページ: 呼び方がずれている"] }), false);
  } finally {
    saveSettings({ monthlyBudgetJpy: before });
  }
  const kinds = (db().prepare("SELECT kind FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string }[]).map((e) => e.kind);
  assert.deepEqual(kinds, ["auto-page-fix-skip"]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ?").get(id) as { n: number }).n, 0);
});

test("紹介ページの自動の直しが終われば、途中の印は残らない（失敗しても）", async () => {
  const id = project();
  assert.equal(await autoPageFix(id, 2, { ok: false, issues: ["紹介ページ: 呼び方がずれている"] }), false);
  assert.equal(getProject(id)!.page_fix, null);
});

test("紹介ページの自動の直しの途中で止まったら、「やり直す」は同じ指示で、ツールは今のまま1回限りの直しとしてやり直す（PR #508 のレビューの指摘）", () => {
  const id = project();
  const instruction = "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: 呼び方がずれている";
  db().prepare("UPDATE projects SET page_fix = ? WHERE id = ?").run(JSON.stringify({ version: 2, instruction }), id);
  const plan = resumePlan(getProject(id)!);
  assert.equal(plan.kind, "revise");
  assert.equal(plan.keepTool, true);
  assert.equal(plan.pageFixed, true);
  assert.equal(plan.instruction, instruction);
  assert.match(plan.stopped, /紹介ページの自動の直し/);
  // 直しが保存した版（第3版）でチェックの途中に止まっても使う。直す前より古い版や、壊れた印は使わない
  assert.ok(pageFixOf({ lp_version: 3, page_fix: JSON.stringify({ version: 2, instruction }) }));
  assert.equal(pageFixOf({ lp_version: 1, page_fix: JSON.stringify({ version: 2, instruction }) }), null);
  assert.equal(pageFixOf({ lp_version: 2, page_fix: "{" }), null);
  assert.equal(pageFixOf({ lp_version: 2, page_fix: null }), null);
});
