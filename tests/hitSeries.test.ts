import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { HIT_SERIES_RULE, OWN_OVERLAP_RULE, existingProjectsText, isHitProject } from "../src/lib/loop";
import { viralFormsText, type CountedForm } from "../src/lib/viralForms";

// 当たった案件は、題材を変えたシリーズを出してよい（12/12 に運営者が決めた）
test("当たり: 「広がる」で当たった・育てる段階・継続の案件に印を付け、題材を変えたシリーズを出してよいと伝える", () => {
  assert.equal(isHitProject({ stage: "live", spread_hit: 1, growth_phase: 0 }), true);
  assert.equal(isHitProject({ stage: "live", spread_hit: null, growth_phase: 1 }), true);
  assert.equal(isHitProject({ stage: "continued", spread_hit: null, growth_phase: 0 }), true);
  assert.equal(isHitProject({ stage: "live", spread_hit: 0, growth_phase: 0 }), false);
  const add = (title: string, stage: string, hit: number | null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, aim, spread_hit) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', 'spread', ?)").run(title, stage, hit).lastInsertRowid);
  const a = add("傘の一生スロット", "live", 1);
  const b = add("外れた案件", "live", 0);
  const lines = existingProjectsText().split("\n");
  assert.match(lines.find((l) => l.startsWith(`- #${a} `))!, /（広がる・集客中・当たり）/);
  assert.doesNotMatch(lines.find((l) => l.startsWith(`- #${b} `))!, /当たり/);
  assert.ok(OWN_OVERLAP_RULE.startsWith(HIT_SERIES_RULE));
  assert.match(HIT_SERIES_RULE, /題材を変えたシリーズは出してよい/);
  const f = { name: "スロット", how: "h", why: "w", works: [[1]], posts: [], people: 3, recent: 2, before: 1, workCount: 2, maxLikes: 2000, latest: "12/11", spreading: true } as CountedForm;
  assert.match(viralFormsText([f]), /「当たり」と付いた案件なら、題材を変えたシリーズにしてよい/);
});
