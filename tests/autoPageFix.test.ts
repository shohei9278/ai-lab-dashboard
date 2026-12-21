import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { autoPageFix, pageFixTurn } from "../src/lib/loop";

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
