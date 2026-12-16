import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sameSharedSpec, sharedFromFor, withToolAi } from "../src/lib/publish";
import { devRequestText } from "../src/lib/loop";
import { db } from "../src/lib/db";

// 版を変えても、みんなで共有する保存の記録（順位・人数）を引き継ぐ（12/16 に運営者が決めた。#86）

const score = { score: { order: "desc", min: 0, max: 1000 } };

test("共有の保存の決まりが同じか: 選択肢・スコア・設問で比べる", () => {
  assert.equal(sameSharedSpec(score, { score: { max: 1000, min: 0, order: "desc" } }), true);
  assert.equal(sameSharedSpec(score, { score: { order: "asc", min: 0, max: 1000 } }), false);
  assert.equal(sameSharedSpec(score, { score: { order: "desc", min: 0, max: 500 } }), false);
  assert.equal(sameSharedSpec({ choices: ["a", "b"] }, { choices: ["b", "a"] }), false);
  assert.equal(sameSharedSpec(score, { ...score, polls: { questions: 3, choices: 4 } }), false);
  assert.equal(sameSharedSpec(null, null), false);
});

test("引き継ぐ版: 公開中の版と決まりが同じなら、その版が引き継いでいる版（なければその版）。違えば新しい版から", () => {
  const prev = (version: number, shared: unknown, sharedFrom?: unknown) => ({ version, content: { tool: { html: "x", shared, ...(sharedFrom !== undefined ? { sharedFrom } : {}) } } });
  assert.equal(sharedFromFor(prev(3, score), score, 5), 3);
  assert.equal(sharedFromFor(prev(5, score, 2), score, 6), 2);
  assert.equal(sharedFromFor(prev(3, score), { score: { order: "desc", min: 0, max: 500 } }, 5), undefined);
  assert.equal(sharedFromFor(null, score, 1), undefined);
  assert.equal(sharedFromFor(prev(3, score), undefined, 5), undefined);
  // おかしな印は使わず、公開中の版にする
  assert.equal(sharedFromFor(prev(3, score, 9), score, 5), 3);
  assert.equal(sharedFromFor(prev(3, score, "2"), score, 5), 3);
});

test("AI が書いた中身に紛れた引き継ぎの印は、公開する前に外す", () => {
  const out = withToolAi({ id: 1, needs: null, needs_done: 0 }, { tool: { html: "<p>x</p>", sharedFrom: 1 } });
  assert.equal((out.tool as Record<string, unknown>).sharedFrom, undefined);
});

test("Supabase の関数: 記録は印の版（shared_bucket）で読み書きする。運営者が流す SQL と同じ中身", () => {
  const schema = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
  const mig = readFileSync(new URL("../supabase/2026-12-16-shared-carry.sql", import.meta.url), "utf8");
  for (const fn of ["shared_bucket", "shared_pick", "shared_score", "shared_answers", "shared_tally"]) {
    const body = (src: string) => { const a = src.indexOf(`create or replace function ${fn}(`); return src.slice(a, src.indexOf("end $$;", a)); };
    assert.ok(body(mig).length > 50, fn);
    assert.equal(body(mig), body(schema), `${fn} が schema.sql と同じ`);
  }
  // 版を比べる所（公開中か）は p_version のまま、記録の読み書きは bv（shared_poll_counts には bv を渡す）
  for (const fn of ["shared_pick", "shared_score", "shared_answers", "shared_tally"]) {
    const a = schema.indexOf(`create or replace function ${fn}(`);
    const body = schema.slice(a, schema.indexOf("end $$;", a));
    assert.match(body, /shared_bucket\(content, version\)/, fn);
    assert.doesNotMatch(body.replace(/and version = p_version and jsonb_typeof/g, ""), /p_version\)|version = p_version|p_slug, p_version, p_visitor/, fn);
  }
});

test("ツールを作る決まり: スコアを使うときは、何人中何位も出す", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, needs, needs_done) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 'spread', ?, 1)").run(JSON.stringify([{ kind: "store", what: "w", why: "y" }])).lastInsertRowid);
  const text = devRequestText(id, "d", null);
  assert.match(text, /何人中何位（例: 「1,234人中 56位」）も出す/);
});
