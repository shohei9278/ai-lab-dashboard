import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { addColumns, db } from "../src/lib/db";
import { getProject, isHitProject } from "../src/lib/loop";

const add = (id: number, title: string) =>
  db().prepare(`INSERT INTO projects (id, title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, spread_hit, growth_phase)
    VALUES (?, ?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', datetime('now', '-5 days'), 1, 1)`).run(id, title);

test("当たりの線を変えたとき（PR #475）、前の線で当たりになった #90・#100 の印を、列を足すときに1回だけ外す（12/17 に運営者が決めた）", () => {
  db().prepare("DELETE FROM events").run();
  db().prepare("DELETE FROM projects").run();
  add(90, "本番一発テーブルクロス引き ― 弁償額0円で引き抜けるか");
  add(100, "暴走ろくろ陶芸 ― 触りすぎたら、ただの皿");
  add(101, "三塁手30人連続アウト");
  add(102, "捕手30人連続アウト");
  db().exec("ALTER TABLE projects DROP COLUMN hit_cleared_at");
  addColumns(db());
  for (const id of [90, 100]) {
    const p = getProject(id)!;
    assert.equal(p.spread_hit, null);
    assert.equal(p.growth_phase, 0);
    assert.ok(p.hit_cleared_at);
    assert.equal(isHitProject(p), false);
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hit-cleared'").get(id));
  }
  // ほかの当たりはそのまま
  for (const id of [101, 102]) assert.equal(isHitProject(getProject(id)!), true);
  // 2回目の起動では何もしない（列があるので）
  db().prepare("UPDATE projects SET spread_hit = 1 WHERE id = 90").run();
  addColumns(db());
  assert.equal(getProject(90)!.spread_hit, 1);
});

test("当たりの印を外すのは、番号と題名の両方が合う案件だけ（題名は完全一致。手元の DB の、同じ番号のほかの案件は変えない）", () => {
  db().prepare("DELETE FROM events").run();
  db().prepare("DELETE FROM projects").run();
  add(90, "ほかの案件");
  // 題名の冒頭だけが同じ案件も変えない（PR #476 の ai-review の指摘）
  add(100, "暴走ろくろ陶芸 ― 別の案");
  db().exec("ALTER TABLE projects DROP COLUMN hit_cleared_at");
  addColumns(db());
  for (const id of [90, 100]) {
    assert.equal(getProject(id)!.spread_hit, 1);
    assert.equal(getProject(id)!.hit_cleared_at, null);
  }
});
