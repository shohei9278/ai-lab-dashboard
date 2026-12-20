import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { PLAY_DEPTH_MIN_USERS, notifyPlayDepthMissing, playDepthMissing } from "../src/lib/funnel";
import { lpEventsMissing } from "../lp-site/src/lp/lpEventsMissing";

// 提案箱 #265: 公開サイトの lp_events の表の決まりが、遊びの深さ・ツールのエラーを断っていて、どの作品も「遊び始めた 0人」だった

const NAMES = ["cta_click", "form_start", "section_view", "scroll_depth", "sign_up", "sign_up_error", "tool_use", "share", "play_time", "results", "result_kinds", "tool_error"];

test("公開サイトの表の決まり: 受け口が受ける名前を、表の作りと追加の SQL の両方で受け付ける", () => {
  const sql = fs.readFileSync("supabase/schema.sql", "utf8");
  const route = fs.readFileSync("lp-site/src/app/api/lp-event/route.ts", "utf8");
  const accepted = [...(route.match(/const NAMES = new Set\(\[([^\]]+)\]\)/)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...accepted].sort(), [...NAMES].sort());
  const create = sql.match(/create table if not exists lp_events \([\s\S]*?check \(name in \(([^)]*)\)\)/)?.[1] ?? "";
  const added = sql.match(/add constraint lp_events_name_check check \(name in \(([^)]*)\)\)/)?.[1] ?? "";
  for (const list of [create, added]) {
    const names = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual(names.sort(), [...NAMES].sort());
  }
  // 外すのと付け直すのは1つの文（PR #495 の ai-review の指摘）
  assert.match(sql, /alter table lp_events drop constraint if exists lp_events_name_check, add constraint lp_events_name_check/);
});

test("受け口: 表がないときだけ黙って捨て、表の決まりで断られたなどはエラーにする", () => {
  assert.equal(lpEventsMissing({ code: "42P01", message: 'relation "lp_events" does not exist' }), true);
  assert.equal(lpEventsMissing({ code: "PGRST205", message: "Could not find the table 'public.lp_events' in the schema cache" }), true);
  // 表の決まり（check）で断られた: 前はエラーの文に lp_events が入るだけで 200 で捨てていた
  assert.equal(lpEventsMissing({ code: "23514", message: 'new row for relation "lp_events" violates check constraint "lp_events_name_check"' }), false);
  assert.equal(lpEventsMissing({ message: "network error" }), false);
  // 表はあるのに列が足りない（PR #495 の ai-review の指摘）
  assert.equal(lpEventsMissing({ code: "42703", message: "column lp_events.detail does not exist" }), false);
  assert.equal(lpEventsMissing({ message: "column lp_events.detail does not exist" }), false);
  // 番号のないときは、表そのものがないと言う文だけ
  assert.equal(lpEventsMissing({ message: 'relation "public.lp_events" does not exist' }), true);
});

test("遊びの深さが届かない見張り: 公開中の版で操作が20人以上なのに遊んだ時間の記録がないツールを、1日1回だけ知らせる", () => {
  const add = (title: string, o: { kind?: string; stage?: string; kept?: number } = {}) =>
    Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp_version, public_version, public_slug, public_kept) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', ?, 2, 2, ?, ?)")
      .run(title, o.stage ?? "live", o.kind ?? "tool", `pd${Date.now()}${Math.random()}`.replace(".", ""), o.kept ?? 0).lastInsertRowid);
  const funnel = (id: number, version: number, name: string, visitors: number, detail = "") =>
    db().prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, ?, ?, ?, ?)").run(id, version, name, detail, visitors);
  const missing = add("届いていない");
  funnel(missing, 2, "tool_use", PLAY_DEPTH_MIN_USERS);
  const ok = add("届いている");
  funnel(ok, 2, "tool_use", 300);
  funnel(ok, 2, "play_time", 280, "0");
  const few = add("操作が少ない");
  funnel(few, 2, "tool_use", PLAY_DEPTH_MIN_USERS - 1);
  const oldVersion = add("前の版だけ届いている");
  funnel(oldVersion, 2, "tool_use", 50);
  funnel(oldVersion, 1, "play_time", 40, "0");
  const closed = add("撤退して閉じた", { stage: "killed" });
  funnel(closed, 2, "tool_use", 50);
  const ids = playDepthMissing().map((r) => r.id);
  assert.ok(ids.includes(missing) && ids.includes(oldVersion));
  for (const id of [ok, few, closed]) assert.ok(!ids.includes(id), String(id));
  const day = "2099-01-02";
  assert.equal(notifyPlayDepthMissing(day), true);
  assert.match(db().prepare("SELECT message FROM events WHERE kind = 'play-depth-missing' ORDER BY id DESC LIMIT 1").pluck().get() as string, new RegExp(`#${missing}「届いていない」（操作 ${PLAY_DEPTH_MIN_USERS}人・遊び始めた 0人）`));
  // 同じ日は2回目を出さない（記録の日付は今日なので、今日で確かめる）
  assert.equal(notifyPlayDepthMissing(new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10)), false);
});
