import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { STUCK_HOURS, askDecision, getProject, sweepStuck } from "../src/lib/loop";

// 止まったままの案件の見回り（12/6 に運営者が決めた。処理の途中で止まると、承認待ちのない「判断中」が残り、誰にも気づかれずに止まり続けるため）
const add = (o: { stage?: string; demo?: number; hoursAgo?: number } = {}) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo, public_slug) VALUES ('t', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', ?, ?)").run(o.stage ?? "deciding", o.demo ?? 0, `s-${Math.random().toString(36).slice(2)}`).lastInsertRowid);
  db().prepare("UPDATE projects SET updated_at = datetime('now', ?) WHERE id = ?").run(`-${o.hoursAgo ?? STUCK_HOURS + 1} hours`, id);
  return id;
};
const kinds = (id: number) => (db().prepare("SELECT kind FROM events WHERE project_id = ?").all(id) as { kind: string }[]).map((r) => r.kind);

test("判断を人に回すときは、「判断中」と承認待ちを一緒に作る", () => {
  const id = add({ stage: "live", hoursAgo: 0 });
  const a = askDecision(id, "撤退", "数字が伸びない", { decision: "kill", reason: "r", confidence: 0.5, next_action: "n" });
  assert.equal(getProject(id)!.stage, "deciding");
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(a) as { status: string }).status, "pending");
  // 承認待ちが作れなければ、「判断中」にもしない（1回の書き込みなので、途中で止まって片方だけ残らない）
  const bad = add({ stage: "live", hoursAgo: 0 });
  db().exec(`CREATE TRIGGER fail_approval BEFORE INSERT ON approvals WHEN NEW.project_id = ${bad} BEGIN SELECT RAISE(ABORT, 'テストの失敗'); END`);
  try {
    assert.throws(() => askDecision(bad, "撤退", "r", {}));
    assert.equal(getProject(bad)!.stage, "live");
  } finally {
    db().exec("DROP TRIGGER fail_approval");
  }
});

test("見回り: 承認待ちのない「判断中」が1時間を超えて残っていたら、集客中に戻して記録する。承認待ちがある・新しい・デモは触らない", () => {
  const stuck = add();
  const waiting = add();
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'decision', 'p', 'r', 'pending')").run(waiting);
  const fresh = add({ hoursAgo: 0 });
  const demo = add({ demo: 1 });
  const fixed = sweepStuck();
  assert.ok(fixed.includes(stuck));
  assert.equal(getProject(stuck)!.stage, "live");
  assert.ok(kinds(stuck).includes("stuck-fix"));
  for (const id of [waiting, fresh, demo]) {
    assert.ok(!fixed.includes(id));
    assert.equal(getProject(id)!.stage, "deciding");
  }
  // 2回目は何もしない
  assert.deepEqual(sweepStuck().filter((id) => id === stuck), []);
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id IN (?, ?, ?, ?)").run(stuck, waiting, fresh, demo);
});
