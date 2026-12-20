import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { applyPendingSolutionDrafts, applySolutionDraft, getProject } from "../src/lib/loop";

// 作った側が書き直した案件の説明は、チェックに指摘が残ると保存しなかった。#107 は説明が2つ前の操作のまま止まり、
// 毎回、紹介ページが古い説明と食い違うと指摘され続けた。指摘が残った版の説明は下書きとして残し、その版が公開されたら説明にする（12/20 に運営者が決めた）

const add = (lpVersion: number) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version) VALUES ('二塁手', 't', 'p', '足で踏んで、引いて離して投げる', 'h', 'r', 'lp', 'claude', 'tool', ?)").run(lpVersion).lastInsertRowid);
const version = (id: number, v: number, draft: string | null) =>
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, solution_draft) VALUES (?, ?, '{}', ?)").run(id, v, draft);
const draftOf = (id: number, v: number) => db().prepare("SELECT solution_draft FROM lp_versions WHERE project_id = ? AND version = ?").pluck().get(id, v);

test("説明の下書き: 公開した今の版に下書きがあれば説明にして、下書きを消す。2回目は書き換えない", () => {
  const id = add(10);
  version(id, 10, "握り替えの1タップで、一塁へ投げる");
  assert.equal(applySolutionDraft(id, 10), true);
  assert.equal(getProject(id)!.solution, "握り替えの1タップで、一塁へ投げる");
  assert.equal(draftOf(id, 10), null);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'solution-update' ORDER BY id DESC LIMIT 1").pluck().get(id) as string, /第10版に合わせて.*前: 足で踏んで/);
  assert.equal(applySolutionDraft(id, 10), false);
});

test("説明の下書き: 前の版に戻して公開したとき・下書きがないとき・今の説明と同じときは書き換えない", () => {
  const rolled = add(10);
  version(rolled, 9, "古い下書き");
  version(rolled, 10, null);
  assert.equal(applySolutionDraft(rolled, 9), false);
  assert.equal(getProject(rolled)!.solution, "足で踏んで、引いて離して投げる");
  assert.equal(draftOf(rolled, 9), "古い下書き");
  assert.equal(applySolutionDraft(rolled, 10), false);
  const same = add(3);
  version(same, 3, "足で踏んで、引いて離して投げる");
  assert.equal(applySolutionDraft(same, 3), false);
  assert.equal(draftOf(same, 3), null);
});

test("説明の下書き: 公開できたあと書き換える前に止まった版は、見回りで説明にする。まだ公開していない今の版の下書きは待つ（PR #497 の ai-review の指摘）", () => {
  const published = add(5);
  db().prepare("UPDATE projects SET public_slug = 'pd5', public_version = 5 WHERE id = ?").run(published);
  version(published, 5, "公開できた版の説明");
  const waiting = add(6);
  db().prepare("UPDATE projects SET public_slug = 'pd6', public_version = 5 WHERE id = ?").run(waiting);
  version(waiting, 6, "まだ公開していない版の説明");
  assert.ok(applyPendingSolutionDrafts() >= 1);
  assert.equal(getProject(published)!.solution, "公開できた版の説明");
  assert.equal(getProject(waiting)!.solution, "足で踏んで、引いて離して投げる");
  assert.equal(draftOf(waiting, 6), "まだ公開していない版の説明");
});
