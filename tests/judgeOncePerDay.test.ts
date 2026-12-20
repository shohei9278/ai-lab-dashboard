import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { judgedToday, maybeAutoJudge } from "../src/lib/loop";

// 訪問で始まる判断は、同じ案件では1日（日本時間）1回まで（12/19 に運営者が決めた。#86 が1日9回「続ける」を出し直していた）
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

test("今日（日本時間）判断したか: 日本時間の日付で見る", () => {
  // 日本時間 12/19 0:30（UTC 12/18 15:30）に判断した
  const at = "2026-12-18 15:30:00";
  assert.equal(judgedToday({ judged_at: at }, Date.parse("2026-12-19T14:00:00Z")), true); // 日本時間 12/19 23:00
  assert.equal(judgedToday({ judged_at: at }, Date.parse("2026-12-19T15:00:00Z")), false); // 日本時間 12/20 0:00
  assert.equal(judgedToday({ judged_at: "2026-12-18 14:59:59" }, Date.parse("2026-12-18T16:00:00Z")), false); // 日本時間 12/18 23:59 と 12/19 1:00
  assert.equal(judgedToday({ judged_at: null }), false);
});

test("当たって訪問が多くても、今日もう判断していれば、訪問では判断し直さない", async () => {
  const id = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, lp, lp_version, public_slug, published_at, growth_phase, judged_at, judged_visits) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', ?, 1, ?, ?, 1, ?, 0)",
  ).run(JSON.stringify({ tool: { html: "<div>ok</div>" } }), `once-${Math.random().toString(36).slice(2)}`, utc(Date.now() - 10 * 86_400_000), utc(Date.now())).lastInsertRowid);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, lp_version, source) VALUES (?, '2026-11-01', 5000, 4000, 0, 1, 'real')").run(id);
  assert.equal(await maybeAutoJudge(id), false);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND kind = 'judge'").get(id) as { n: number }).n, 0);
});
