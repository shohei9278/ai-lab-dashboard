import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { adoptCandidate, getProject } from "../src/lib/loop";
import { listMeetings } from "../src/lib/meetings";

// 会議室のアイデア会議から、案件にならなかった案を運営者が案件にする（11/30 に運営者が決めた）

const idea = (title: string, extra: Record<string, unknown> = {}) => ({ title, target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread", ...extra });
const cand = (title: string, batch = "adopt-batch", selected = 0) => Number(db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, avg_score, selected, explore, practice) VALUES (?, 'B', 'gpt-6.2-sol', ?, ?, 7.7, ?, 0, 0)").run(batch, title, JSON.stringify(idea(title)), selected).lastInsertRowid);

test("会議室: 案件にならなかった案だけに、案件にする番号を渡す", () => {
  db().exec("DELETE FROM idea_candidates");
  const won = cand("採用された案", "adopt-1", 1);
  const lost = cand("見送られた案", "adopt-1");
  const m = listMeetings("idea").find((x) => x.key === "idea-adopt-1")!;
  assert.deepEqual(m.items.map((i) => [i.title.includes("採用された案"), i.candidateId]).sort(), [[false, lost], [true, undefined]].sort());
  assert.ok(won);
});

test("会議室の案を案件にする: 1回だけ作り、同じ案の敗者復活の提案も済みにする。2回目は断る", async () => {
  db().exec("DELETE FROM idea_candidates");
  const c = cand("ふたりで犬の名づけ");
  const req = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(c).lastInsertRowid);
  const id = await adoptCandidate(c);
  assert.equal(getProject(id)!.title, "ふたりで犬の名づけ");
  const row = db().prepare("SELECT selected, project_id FROM idea_candidates WHERE id = ?").get(c) as { selected: number; project_id: number };
  assert.deepEqual([row.selected, row.project_id], [1, id]);
  assert.equal((db().prepare("SELECT status FROM plan_requests WHERE id = ?").get(req) as { status: string }).status, "done");
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'select' AND message LIKE '会議室のアイデア会議から%'").get(id));
  await assert.rejects(adoptCandidate(c), /すでに案件/);
  await assert.rejects(adoptCandidate(999999), /見つかりません/);
  await new Promise((r) => setTimeout(r, 50)); // 作り始め（裏で失敗する）を待つ
});

test("会議室の案を案件にする: 作れなかったら、印も案件も残さず、もう一度押せる（PR #267 の ai-review の指摘）", async () => {
  db().exec("DELETE FROM idea_candidates");
  const c = cand("途中で止まる案");
  // 案件の保存を失敗させる（書き込みの途中で止まったときと同じ形）
  db().exec("CREATE TEMP TRIGGER fail_project BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'テストの失敗'); END");
  try {
    await assert.rejects(adoptCandidate(c), /テストの失敗/);
  } finally { db().exec("DROP TRIGGER fail_project"); }
  const row = db().prepare("SELECT selected, project_id FROM idea_candidates WHERE id = ?").get(c) as { selected: number; project_id: number | null };
  assert.deepEqual([row.selected, row.project_id], [0, null]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM projects WHERE title = '途中で止まる案'").get() as { n: number }).n, 0);
  const id = await adoptCandidate(c);
  assert.equal(getProject(id)!.title, "途中で止まる案");
  await new Promise((r) => setTimeout(r, 50));
});
