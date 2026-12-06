import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { existingProjectsText } from "../src/lib/loop";

// アイデア出しと採点に渡す、既にある案件の一覧（12/6 に運営者が決めた。新しい順に30件の題名だけだったので、#60 が外れ、ほぼ同じ遊びの #91 が作られた）
test("既にある案件の一覧: 撤退・お休みも含めた全部を、題名・ジャンル・ねらい・段階で並べる。デモは入れない", () => {
  const add = (title: string, o: { genre?: string; aim?: string; stage?: string; demo?: number; solution?: string } = {}) => Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, genre, aim, demo) VALUES (?, 't', 'p', ?, 'h', 'r', ?, 'claude', 'tool', ?, ?, ?)",
  ).run(title, o.solution ?? "s", o.stage ?? "live", o.genre ?? null, o.aim ?? null, o.demo ?? 0).lastInsertRowid);
  const sol = "流れてくる架空の食品や日用品を30秒で一枚の買い物袋へ詰める、無料・登録不要の1ページ完結Web物理パズル。品物はドラッグで入れられるが、重さ、硬さ、滑りやすさ、割れやすさが異なり、袋も荷重で伸びて傾く。";
  const old = add("袋づめ最終審判", { genre: "物理パズル", aim: "spread", stage: "hold", solution: sol });
  // 古い案件のあとに31件以上あっても、一覧から外れない
  for (let i = 0; i < 35; i++) add(`後の案件${i}`);
  const demo = add("デモの案件", { demo: 1 });
  const text = existingProjectsText();
  const lines = text.split("\n");
  const oldLine = lines.find((l) => l.startsWith(`- #${old} `));
  // お休みの表示・何をする遊びか（中身の説明の最初の80文字）まで入る（PR #331 の ai-review の指摘）
  assert.equal(oldLine, `- #${old} 袋づめ最終審判（物理パズル・広がる・集客なし）: ${[...sol].slice(0, 80).join("")}…`);
  assert.doesNotMatch(text, /デモの案件/);
  // 新しい順（新旧の行が両方あることを確かめてから比べる）
  const newIdx = lines.findIndex((l) => l.includes(" 後の案件34（"));
  const oldIdx = lines.indexOf(oldLine!);
  assert.ok(newIdx >= 0 && oldIdx >= 0 && newIdx < oldIdx);
  db().prepare("DELETE FROM projects WHERE id >= ? AND id <= ?").run(old, demo);
});
