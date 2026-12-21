import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { autoPageFix, continueAfterReview, getProject, pageFixOf, pageFixTurn, resumePlan, resumeStuck } from "../src/lib/loop";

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

// 版を作る前に失敗したときの印は、autoPageFix では消さず、公開の承認待ちを作るのと同じ書き込みで消す（PR #508 のレビューの指摘）
const checkedVersion = (id: number) => {
  db().prepare("UPDATE lp_versions SET review = ? WHERE project_id = ? AND version = 2").run(JSON.stringify({ ok: false, issues: ["紹介ページ: 呼び方がずれている"] }), id);
};

test("紹介ページの自動の直しが版を作る前に失敗しても、印は承認待ちを作るまで残り、承認待ちと一緒に消える", async () => {
  const id = project();
  assert.equal(await autoPageFix(id, 2, { ok: false, issues: ["紹介ページ: 呼び方がずれている"] }), false);
  // autoPageFix が返った時点（承認待ちを作る前）では、印が残っている
  assert.equal(pageFixOf(getProject(id)!)?.version, 2);

  const id2 = project();
  checkedVersion(id2);
  await continueAfterReview(id2, 2, false, null);
  assert.ok(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'publish' AND status = 'pending'").get(id2));
  assert.equal(getProject(id2)!.page_fix, null);
});

test("公開の承認待ちの保存に失敗したら、紹介ページの自動の直しの印は残る（「やり直す」が引き継ぐ。PR #508 のレビューの指摘）", async () => {
  const id = project();
  checkedVersion(id);
  db().exec(`CREATE TEMP TRIGGER fail_approval_${id} BEFORE INSERT ON approvals WHEN NEW.project_id = ${id} BEGIN SELECT RAISE(ABORT, '承認待ちの保存に失敗'); END`);
  try {
    await assert.rejects(continueAfterReview(id, 2, false, null), /承認待ちの保存に失敗/);
  } finally {
    db().exec(`DROP TRIGGER fail_approval_${id}`);
  }
  assert.equal(db().prepare("SELECT 1 FROM approvals WHERE project_id = ?").get(id), undefined);
  const p = getProject(id)!;
  assert.equal(pageFixOf(p)?.version, 2);
  assert.equal(resumePlan(p).pageFixed, true);
});

test("承認待ちを作るときは、その版向けの印だけを消す（ほかの版向けの印は残す）", async () => {
  const id = project();
  // ツールの指摘が混ざるので、紹介ページの自動の直しはせず、そのまま第2版の承認待ちを作る
  db().prepare("UPDATE lp_versions SET review = ? WHERE project_id = ? AND version = 2").run(JSON.stringify({ ok: false, issues: ["紹介ページ: ずれ", "結果が出ない"] }), id);
  const other = JSON.stringify({ version: 1, saved: 2, instruction: "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: ずれ" });
  db().prepare("UPDATE projects SET page_fix = ? WHERE id = ?").run(other, id);
  await continueAfterReview(id, 2, false, null);
  assert.ok(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'publish'").get(id));
  assert.equal(getProject(id)!.page_fix, other);
});

test("紹介ページの自動の直しの途中で止まったら、「やり直す」は同じ指示で、ツールは今のまま1回限りの直しとしてやり直す（PR #508 のレビューの指摘）", () => {
  const id = project();
  const instruction = "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: 呼び方がずれている";
  db().prepare("UPDATE projects SET page_fix = ? WHERE id = ?").run(JSON.stringify({ version: 2, saved: 3, instruction }), id);
  const plan = resumePlan(getProject(id)!);
  assert.equal(plan.kind, "revise");
  assert.equal(plan.keepTool, true);
  assert.equal(plan.pageFixed, true);
  assert.equal(plan.instruction, instruction);
  assert.match(plan.stopped, /紹介ページの自動の直し/);
  // 直しが保存した版（第3版）でチェックの途中に止まっても使う。直す前より古い版・その後の別の版・壊れた印は使わない（PR #508 のレビューの指摘）
  const mark = JSON.stringify({ version: 2, saved: 3, instruction });
  assert.ok(pageFixOf({ lp_version: 2, page_fix: mark }));
  assert.ok(pageFixOf({ lp_version: 3, page_fix: mark }));
  assert.equal(pageFixOf({ lp_version: 4, page_fix: mark }), null);
  assert.equal(pageFixOf({ lp_version: 1, page_fix: mark }), null);
  assert.equal(pageFixOf({ lp_version: 4, page_fix: JSON.stringify({ version: 2, instruction }) }), null);
  assert.equal(pageFixOf({ lp_version: 2, page_fix: "{" }), null);
  assert.equal(pageFixOf({ lp_version: 2, page_fix: null }), null);
});

test("第2版向けの印は、第4版では使わない（「やり直す」が古い指摘を別の版に当てない。PR #508 のレビューの指摘）", () => {
  const id = project();
  db().prepare("UPDATE projects SET lp_version = 4, page_fix = ? WHERE id = ?").run(JSON.stringify({ version: 2, saved: 3, instruction: "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: ずれ" }), id);
  const plan = resumePlan(getProject(id)!);
  assert.notEqual(plan.pageFixed, true);
});

test("紹介ページの自動の直しの「やり直す」も、予算の線を越えていたら AI を呼ばず、今の版と途中の印をそのままにする（PR #508 のレビューの指摘）", async () => {
  const id = project();
  const mark = JSON.stringify({ version: 2, saved: 3, instruction: "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: ずれ" });
  db().prepare("UPDATE projects SET page_fix = ? WHERE id = ?").run(mark, id);
  const before = getSettings().monthlyBudgetJpy;
  saveSettings({ monthlyBudgetJpy: 0 });
  try {
    await assert.rejects(resumeStuck(id), /予算/);
  } finally {
    saveSettings({ monthlyBudgetJpy: before });
  }
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ?").get(id) as { n: number }).n, 0);
  const p = getProject(id)!;
  assert.equal(p.lp_version, 2);
  assert.equal(p.page_fix, mark);
});

test("紹介ページの自動の直しの「やり直す」が失敗しても、途中の印は消えない（次の「やり直す」が引き継ぐ。PR #508 のレビューの指摘）", async () => {
  const id = project();
  const mark = JSON.stringify({ version: 2, saved: 3, instruction: "AIのチェックで見つかった次の問題だけを直すこと。\n- 紹介ページ: ずれ" });
  db().prepare("UPDATE projects SET page_fix = ? WHERE id = ?").run(mark, id);
  // 紹介ページを書くAIを呼ぶので、テストでは失敗で終わる（キーがない）
  await assert.rejects(resumeStuck(id));
  const p = getProject(id)!;
  assert.equal(p.lp_version, 2);
  assert.ok(pageFixOf(p));
  assert.equal(resumePlan(p).pageFixed, true);
});
