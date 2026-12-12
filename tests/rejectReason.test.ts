import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { REJECT_REASON_CHARS, existingProjectsText } from "../src/lib/loop";

// 却下の理由（12/12 に運営者が決めた。見送った案件に理由を添えて、次のアイデア出しと採点に渡す）
test("既にある案件: 却下した案件には、運営者が書いた却下の理由を添える（理由のないもの・却下していない案件には付けない）", () => {
  const add = (title: string, stage: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id) VALUES (?, 't', 'p', '選んだ答えを家訓にする', 'h', 'r', ?, 'claude')").run(title, stage).lastInsertRowid);
  const ap = (pid: number, status: string, comment: string | null) => db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, comment) VALUES (?, 'publish', ?, '公開', 'r', ?)").run(pid, status, comment);
  const a = add("理由ありの家訓", "rejected");
  ap(a, "rejected", "選んだものを言い換えるだけで、驚きと、もう1回遊ぶ理由がない。".repeat(3));
  const b = add("理由なしの却下", "rejected");
  ap(b, "rejected", null);
  const c = add("公開中の案件", "live");
  ap(c, "rejected", "前の版を公開しなかった理由");
  // 前に版を理由付きで却下し、あとで理由なしで案件ごと却下した案件には、前の理由を付けない（PR #401 の ai-review の指摘）
  const d = add("あとで理由なしで却下", "rejected");
  ap(d, "rejected", "前の版への理由");
  ap(d, "rejected", null);
  const lines = existingProjectsText().split("\n");
  const line = (id: number) => lines.find((l) => l.startsWith(`- #${id} `))!;
  assert.match(line(a), /選んだ答えを家訓にする（運営者が却下した理由: 選んだものを言い換えるだけで、驚きと、もう1回遊ぶ理由がない。/);
  assert.ok(line(a).endsWith("…）"), "長い理由は切る");
  assert.ok([...line(a).split("却下した理由: ")[1]].length <= REJECT_REASON_CHARS + 2);
  assert.doesNotMatch(line(b), /却下した理由/);
  assert.doesNotMatch(line(c), /却下した理由/, "公開中の案件の、版の却下の理由は付けない");
  assert.doesNotMatch(line(d), /却下した理由/, "案件を却下にした承認に理由がなければ付けない");
});
