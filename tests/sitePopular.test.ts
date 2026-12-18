import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { jstToday } from "../src/lib/loop";
import { playStats } from "../src/lib/publish";
import { byPopular, byRank, playsLabel, withPlays } from "../lp-site/src/lp/playsLabel";

// 公開サイトの一覧の、遊んだ人数と人気順（12/18 に運営者が決めた）

test("一覧の遊んだ人数: 100人以上の作品だけ、丸めて出す（1,000人未満は100人ごと・1万人未満は1,000人ごと・それより上は1万人ごと）", () => {
  for (const n of [undefined, null, 0, 3, 99, Number.NaN]) assert.equal(playsLabel(n as number), null);
  assert.equal(playsLabel(100), "100人以上が遊んだ");
  assert.equal(playsLabel(350), "300人以上が遊んだ");
  assert.equal(playsLabel(999), "900人以上が遊んだ");
  assert.equal(playsLabel(1000), "1,000人以上が遊んだ");
  assert.equal(playsLabel(2214), "2,000人以上が遊んだ");
  assert.equal(playsLabel(12345), "10,000人以上が遊んだ");
});

test("一覧の人気順: 直近7日の遊んだ人の多い順。同じなら累計、それも同じなら新しい順。数えていない作品は0として後ろ", () => {
  const pages = [
    { slug: "a", project_id: 101, plays: 2200, plays7d: 40 },
    { slug: "b", project_id: 102, plays: 400, plays7d: 380 },
    { slug: "c", project_id: 103 },
    { slug: "d", project_id: 104, plays: 50, plays7d: 40 },
    { slug: "e", project_id: 105, plays: 50, plays7d: 40 },
  ];
  assert.deepEqual(byPopular(pages).map((p) => p.slug), ["b", "a", "e", "d", "c"]);
  // もとの並び（新着順）は変えない
  assert.deepEqual(pages.map((p) => p.slug), ["a", "b", "c", "d", "e"]);
});

test("一覧の遊んだ人数: 本当の数字の遊んだ人の合計と、日本時間の今日を含む直近7日の合計（手入力の行は数えない）", () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread')").run().lastInsertRowid);
  const today = jstToday();
  const add = (day: string, signups: number, source = "real") => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, ?, 0, 0, ?, 1)").run(id, day, signups, signups, source);
  add(today, 10);
  add(addDays(today, -6), 20);
  add(addDays(today, -7), 300);
  add(today, 999, "simulated");
  assert.deepEqual(playStats(id, today), { total: 330, d7: 30 });
  // 取り込みの途中で日付をまたいで入った翌日の行は、直近7日に入れない（PR #483 の ai-review の指摘）
  add(addDays(today, 1), 5);
  assert.deepEqual(playStats(id, today), { total: 335, d7: 30 });
});

test("一覧の遊んだ人数: ブラウザには丸めた文と人気順の順位だけを渡し、実数は渡さない（PR #483 の ai-review の指摘）", () => {
  const rows = [{ slug: "p106", project_id: 106 }, { slug: "p102", project_id: 102 }, { slug: "p101", project_id: 101 }, { slug: "p90", project_id: 90 }];
  const stats = new Map([["p102", { plays: 482, plays7d: 470 }], ["p101", { plays: 2214, plays7d: 60 }], ["p90", { plays: 27, plays7d: 2 }]]);
  const out = withPlays(rows, stats);
  assert.deepEqual(out.map((r) => [r.slug, r.playsText, r.popularRank]), [["p106", null, 4], ["p102", "400人以上が遊んだ", 1], ["p101", "2,000人以上が遊んだ", 2], ["p90", null, 3]]);
  assert.ok(out.every((r) => !("plays" in r) && !("plays7d" in r)));
  assert.deepEqual(byRank(out).map((r) => r.slug), ["p102", "p101", "p90", "p106"]);
  // 人数をまだ数えていなければ、何も付けない
  assert.deepEqual(withPlays(rows, new Map()), rows);
});
