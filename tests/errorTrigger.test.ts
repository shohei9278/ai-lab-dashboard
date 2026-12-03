import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { proposeFromErrors, transientError } from "../src/lib/voices";

// エラーの見張り: 予定していた仕事が止まる種類の失敗は、一時的なものでなければ1回で提案箱に入れる（12/3 に運営者が決めた）

const g = globalThis as unknown as { __aiLabErrCheck?: number };
const run = () => { g.__aiLabErrCheck = undefined; proposeFromErrors(); };
const addEvent = (kind: string, message: string, projectId: number | null = null) =>
  Number(db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', ?, ?)").run(projectId, kind, message).lastInsertRowid);
const proposals = () => db().prepare("SELECT title, how, ref_id FROM plan_requests WHERE source = 'error' ORDER BY id").all() as { title: string; how: string; ref_id: number | null }[];
const reset = () => { db().prepare("DELETE FROM plan_requests").run(); db().prepare("DELETE FROM events").run(); };
const addProject = () => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);

test("一時的な失敗の見分け: 時間切れ・混雑・5xx・つながらない・実行中にサーバーが止まった。400 の作りの問題は一時的でない", () => {
  for (const m of ["AIの呼び出しに失敗しました: 529 overloaded", "Request timed out", "fetch failed", "429 rate limit", "失敗（実行中にサーバーが止まった）", "503 Service Unavailable"]) assert.equal(transientError(m), true, m);
  assert.equal(transientError("今日の計画の予定「09:30 ページを直す」: 失敗（AIの呼び出しに失敗しました: 400 The request body is not valid JSON: unexpected end of hex escape at line 1 column 10662）"), false);
  // 文の中の3桁の数字（列の番号など）は、状態の番号と見ない（PR #290 の ai-review の指摘）
  assert.equal(transientError("失敗（AIの呼び出しに失敗しました: 400 The request body is not valid JSON: unexpected end of hex escape at line 1 column 503）"), false);
  assert.equal(transientError("ページを作れませんでした（500件のうち3件が長すぎる）"), false);
  for (const m of ["status 503", "HTTP/1.1 502 Bad Gateway", "失敗（503 …）"]) assert.equal(transientError(m), true, m);
  // 最初の状態の番号が 400 なら、文の中に「: 503」があっても一時的と見ない（PR #290 の ai-review の指摘）
  assert.equal(transientError("失敗（AIの呼び出しに失敗しました: 400 The request body is not valid JSON: unexpected token at offset: 503）"), false);
});

test("予定が止まる種類の失敗は、1回で提案箱に入れる。同じ失敗・同じ種類は重ねて入れない", () => {
  reset();
  const pid = addProject();
  const id = addEvent("plan-task-error", "今日の計画の予定「09:30 ページを直す」: 失敗（400 The request body is not valid JSON）", pid);
  run();
  const p = proposals();
  assert.equal(p.length, 1);
  assert.equal(p[0].title, "「plan-task-error」の失敗を調べる");
  assert.equal(p[0].ref_id, id);
  assert.match(p[0].how, new RegExp(`#${pid}.*not valid JSON`));
  // 次の見回りでも、同じ失敗はもう入れない。同じ種類の別の失敗も、開いたままの提案があれば入れない
  addEvent("plan-task-error", "今日の計画の予定「13:00 ページを直す」: 失敗（400 別の理由）", addProject());
  run();
  assert.equal(proposals().length, 1);
});

test("一時的な失敗・対象でない種類は1回では入れない（3回の決まりは今までどおり）", () => {
  reset();
  addEvent("lp-error", "AIの呼び出しに失敗しました: 529 overloaded");
  addEvent("sns-auto-error", "投稿に失敗しました: 400 bad request");
  run();
  assert.equal(proposals().length, 0);
  addEvent("lp-error", "AIの呼び出しに失敗しました: 529 overloaded");
  addEvent("lp-error", "AIの呼び出しに失敗しました: 529 overloaded");
  run();
  assert.deepEqual(proposals().map((x) => x.title), ["「lp-error」のエラーが続いている"]);
});

test("1回の決まりと3回の決まりで、同じ種類の提案を重ねない。3回の決まりで入れたあと、3回を下回っても拾い直さない（PR #290 の ai-review の指摘）", () => {
  reset();
  // 1回の決まりで入れたあと、同じ種類が3回に達しても、別の題で重ねない
  addEvent("plan-task-error", "失敗（400 a）");
  run();
  addEvent("plan-task-error", "失敗（400 b）");
  addEvent("plan-task-error", "失敗（400 c）");
  run();
  assert.deepEqual(proposals().map((x) => x.title), ["「plan-task-error」の失敗を調べる"]);

  reset();
  // 3回の決まりで入れたあと、返事をして（済み）、古い記録が24時間から外れて3回を下回っても、残った失敗を1回の決まりで拾い直さない
  const first = addEvent("lp-error", "失敗（400 a）");
  addEvent("lp-error", "失敗（400 b）");
  addEvent("lp-error", "失敗（400 c）");
  run();
  assert.deepEqual(proposals().map((x) => x.title), ["「lp-error」のエラーが続いている"]);
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now', '-8 days'), created_at = datetime('now', '-1 minute') WHERE source = 'error'").run();
  db().prepare("UPDATE events SET at = datetime('now', '-2 days') WHERE id = ?").run(first);
  db().prepare("UPDATE events SET at = datetime('now', '-2 minutes') WHERE id != ? AND kind = 'lp-error'").run(first);
  run();
  assert.equal(proposals().length, 1);
  // 前の失敗がすべて24時間から外れたあとに起きた新しい失敗は、1回で入れる
  db().prepare("UPDATE events SET at = datetime('now', '-2 days') WHERE kind = 'lp-error'").run();
  addEvent("lp-error", "失敗（400 d）");
  run();
  assert.deepEqual(proposals().map((x) => x.title), ["「lp-error」のエラーが続いている", "「lp-error」の失敗を調べる"]);
});

test("提案に入ったかは記録の番号で見る: 提案を入れたのと同じ秒に起きた別の失敗も、提案を閉じたあとに拾う（PR #290 の ai-review の指摘）", () => {
  reset();
  addEvent("idea-error", "失敗（400 a）");
  run();
  assert.equal(proposals().length, 1);
  const created = (db().prepare("SELECT created_at FROM plan_requests WHERE source = 'error'").get() as { created_at: string }).created_at;
  const later = addEvent("idea-error", "失敗（400 b）");
  db().prepare("UPDATE events SET at = ? WHERE id = ?").run(created, later); // 提案を入れたのと同じ秒
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now', '-8 days') WHERE source = 'error'").run();
  run();
  const p = proposals();
  assert.equal(p.length, 2);
  assert.equal(p[1].ref_id, later);
});
