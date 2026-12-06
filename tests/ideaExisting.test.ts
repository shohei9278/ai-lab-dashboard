import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { existingProjectsText } from "../src/lib/loop";

// アイデア出しと採点に渡す、既にある案件の一覧（12/6 に運営者が決めた。新しい順に30件の題名だけだったので、#60 が外れ、ほぼ同じ遊びの #91 が作られた）
test("既にある案件の一覧: 撤退・お休みも含めた全部を、題名・ジャンル・ねらい・段階で並べる。デモは入れない", () => {
  const add = (title: string, o: { genre?: string; aim?: string; stage?: string; demo?: number } = {}) => Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, genre, aim, demo) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', ?, ?, ?)",
  ).run(title, o.stage ?? "live", o.genre ?? null, o.aim ?? null, o.demo ?? 0).lastInsertRowid);
  const old = add("袋づめ最終審判", { genre: "物理パズル", aim: "spread", stage: "hold" });
  // 古い案件のあとに31件以上あっても、一覧から外れない
  for (let i = 0; i < 35; i++) add(`後の案件${i}`);
  const demo = add("デモの案件", { demo: 1 });
  const text = existingProjectsText();
  assert.match(text, new RegExp(`- #${old} 袋づめ最終審判（物理パズル・広がる・[^）]+）`));
  assert.doesNotMatch(text, /デモの案件/);
  // 新しい順
  assert.ok(text.indexOf("後の案件34") < text.indexOf("袋づめ最終審判"));
  db().prepare("DELETE FROM projects WHERE id >= ? AND id <= ?").run(old, demo);
});
