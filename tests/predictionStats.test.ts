import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { rankings } from "../src/lib/experiment";
import { predictionHit, predictionStats } from "../src/lib/plan";

// 予想の正確さは、人数の差の平均ではなく、倍率のずれの中央値で比べる（提案箱 #253）
// 急に伸びた1日（12/14 の予想8→実測1524）を担当しただけで、極端に不利にならない

const project = Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('p', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)",
).run().lastInsertRowid);
const day = (d: string, model: string, predicted: number, actual: number) => {
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(project, d, actual);
  db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, ?, ?)").run(d, model, JSON.stringify({ goals: [], prediction: { visits: predicted, conversions: 0, why: "" } }));
};

test("急に伸びた1日がある担当でも、中央値で極端に不利にならない", () => {
  // Gemini の5日（12/14 だけ急に伸びた）
  day("2025-12-05", "gemini-x", 16, 13);
  day("2025-12-07", "gemini-x", 11, 4);
  day("2025-12-09", "gemini-x", 9, 5);
  day("2025-12-14", "gemini-x", 8, 1524);
  day("2025-12-15", "gemini-x", 560, 951);
  // 平日の小さなずれだけの担当
  day("2025-12-06", "gpt-x", 5, 3);
  day("2025-12-08", "gpt-x", 4, 7);
  day("2025-12-10", "gpt-x", 6, 2);

  const s = new Map(predictionStats().map((m) => [m.modelId, m]));
  const g = s.get("gemini-x")!;
  const o = s.get("gpt-x")!;
  // 倍率: 17/14, 12/5, 10/6, 1525/9, 952/561 → 中央値は 952/561 ≈ 1.70
  assert.ok(Math.abs(g.ratio - 952 / 561) < 1e-9);
  // 倍率: 6/4, 8/5, 7/3 → 中央値 1.6
  assert.ok(Math.abs(o.ratio - 1.6) < 1e-9);
  // 1日だけ外れた担当でも、小さなずれの担当と同じくらいの倍率に収まる（人数の差の平均なら 384人 対 3人）
  assert.ok(g.ratio < o.ratio * 1.2);
  assert.equal(g.hits, 1); // 16→13 だけ当たり
  assert.equal(o.hits, 1); // 5→3 だけ（4→7 は差3で、max(2, 予想×20%) を超える）
  assert.deepEqual([g.over, g.under], [2, 3]);
  assert.deepEqual([o.over, o.under], [1, 2]);

  const r = rankings().find((x) => x.key === "predict")!;
  assert.deepEqual(r.rows.map((x) => x.modelId), ["gpt-x", "gemini-x"]);
  assert.equal(r.rows.find((x) => x.modelId === "gemini-x")!.display, "ずれ 中央値1.7倍・当たり 1/5日・楽観的（実際が少ない日 3/5）");
});

test("当たりは /plan の「予想→実測」と同じ条件", () => {
  assert.equal(predictionHit(5, 7), true); // 差2まで
  assert.equal(predictionHit(5, 8), false);
  assert.equal(predictionHit(100, 120), true); // 予想の20%まで
  assert.equal(predictionHit(100, 121), false);
});
