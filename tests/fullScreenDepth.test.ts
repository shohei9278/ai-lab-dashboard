import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, type ProjectRow } from "../src/lib/db";
import { FULL_SCREEN_DEPTH_NOTE, funnel, funnelText } from "../src/lib/funnel";
import { jstDay } from "../src/lib/sns";

// 画面いっぱいに出す遊びのツール（短いページ）は、ページが動かず読んだ深さがいつも0人になるので、
// AIに読んだ深さの行を渡さず、測っていないと説明する（提案箱 #266）

// 版ごとの中身（lp_versions）。短い形の版は short の印が付く（loop.ts で、ねらいが「広がる」「また来てもらう」の版を作るとき）
function addVersion(id: number, version: number, short: boolean) {
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, ?, ?)").run(id, version, JSON.stringify({ headline: "遊び", tool: { html: "<div></div>" }, ...(short ? { short: true } : {}) }));
}

function make(aim: string) {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version) VALUES ('遊び', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, 1)").run(aim).lastInsertRowid);
  addVersion(id, 1, aim !== "useful");
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source, lp_version) VALUES (?, ?, 40, 39, 'real', 1)").run(id, jstDay(new Date(Date.now() - 86_400_000)));
  const ins = db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, ?, ?, ?)");
  ins.run(id, "section_view", "tool", 40);
  ins.run(id, "play_time", "0", 39);
  return db().prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow;
}

function clean(id: number) {
  db().prepare("DELETE FROM lp_versions WHERE project_id = ?").run(id);
  db().prepare("DELETE FROM lp_funnel WHERE project_id = ?").run(id);
  db().prepare("DELETE FROM metrics WHERE project_id = ?").run(id);
}

test("全画面の遊び: 読んだ深さの行を出さず、測っていないと説明する", () => {
  for (const aim of ["spread", "return"]) {
    const p = make(aim);
    const text = funnelText(p);
    assert.doesNotMatch(text, /読んだ深さ: /);
    assert.doesNotMatch(text, /50%まで/);
    assert.ok(text.includes(FULL_SCREEN_DEPTH_NOTE));
    assert.match(text, /ツールを操作した 39人（98%）/);
    assert.equal(funnel(p).fullScreen, true);
    clean(p.id);
  }
});

test("紹介ページのあるツール（役に立つ）は、今までどおり読んだ深さを出す", () => {
  const p = make("useful");
  const text = funnelText(p);
  assert.match(text, /読んだ深さ: 50%まで 0人 \/ 75%まで 0人 \/ 100%まで 0人/);
  assert.ok(!text.includes(FULL_SCREEN_DEPTH_NOTE));
  assert.equal(funnel(p).fullScreen, false);
  clean(p.id);
});

// いまは全画面の遊びでも、スクロールできた過去版を選んだときは、その版の読んだ深さの実測値を出す（PR #502 のレビューの指摘）
test("過去版: 案件のいまのねらいではなく、その版の中身で全画面かを決める", () => {
  const p = make("spread");
  // 第1版は紹介ページのある形（short の印なし）で、読んだ深さの記録がある
  db().prepare("DELETE FROM lp_versions WHERE project_id = ?").run(p.id);
  addVersion(p.id, 1, false);
  db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, 1, 'scroll_depth', '50', 12)").run(p.id);
  // 第2版から全画面の遊び（公開中）
  addVersion(p.id, 2, true);
  db().prepare("UPDATE projects SET lp_version = 2, public_version = 2 WHERE id = ?").run(p.id);
  const cur = db().prepare("SELECT * FROM projects WHERE id = ?").get(p.id) as ProjectRow;
  assert.equal(funnel(cur).fullScreen, true);
  const past = funnel(cur, 1);
  assert.equal(past.fullScreen, false);
  assert.equal(past.depth[0].visitors, 12);
  clean(p.id);
});

test("中身の記録がない版は、全画面か分からないので、読んだ深さを隠さない", () => {
  const p = make("spread");
  db().prepare("DELETE FROM lp_versions WHERE project_id = ?").run(p.id);
  assert.equal(funnel(p).fullScreen, false);
  assert.match(funnelText(p), /読んだ深さ: /);
  clean(p.id);
});
