import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { decide, getProject, jstToday } from "../src/lib/loop";
import { endSeries, seriesDue, seriesMadeRecently, seriesRefusal } from "../src/lib/hitSeries";
import { addDays } from "../src/lib/dayContext";

// 運営者がシリーズを打ち切る（12/20 に運営者が決めた。#109 大学芋のあめは、お餅・納豆に続く3作目の「箸で伸ばす」遊びで、題材を変えても同じ遊びに見えた）

const add = (title: string, o: { stage?: string; hit?: boolean; reason?: string; published?: boolean } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, spread_hit, published_at)
    VALUES (?, 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', 'spread', ?, ${o.published === false ? "NULL" : "datetime('now', '-5 days')"})`)
    .run(title, o.reason ?? "r", o.stage ?? "live", o.hit ? 1 : null).lastInsertRowid);
const visit = (id: number, day: string, visits: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, ?, 0, 0, 'real', 1)").run(id, day, visits, visits);

test("シリーズを打ち切ると、その当たりからは題材替えのシリーズを作らず、遊び方を変えた新作を頼む", () => {
  const today = jstToday();
  const hit = add("のびろ、納豆の糸", { hit: true });
  visit(hit, addDays(today, -2), 400);
  assert.equal(seriesDue(today).find((d) => d.id === hit)?.kind, "series");
  assert.equal(seriesRefusal(`#${hit} のシリーズ。大学芋`, today), null);
  endSeries(hit, "箸で伸ばす遊びは3作目で、題材を変えても同じ遊びに見える", 999);
  const d = seriesDue(today).find((x) => x.id === hit);
  assert.equal(d?.kind, "learn");
  assert.match(d?.why ?? "", /運営者がシリーズを打ち切った（箸で伸ばす遊びは3作目/);
  assert.match(seriesRefusal(`#${hit} のシリーズ。大学芋`, today) ?? "", /運営者が打ち切った/);
  assert.equal(seriesMadeRecently(hit), true);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'series-end'").pluck().get(hit) as string, /シリーズ #999 を見送り/);
});

test("公開の判断でシリーズの作品を見送るとき、打ち切るを選んだときだけ、元の当たりのシリーズを打ち切る", async () => {
  const hit = add("のびろ、お餅", { hit: true });
  const keep = add("のびろ、餃子の皮", { stage: "lp", reason: `#${hit} のシリーズ。餃子の皮`, published: false });
  const ask = (pid: number) => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'publish', 'このツールを公開する', 'r', 'pending')").run(pid).lastInsertRowid);
  await decide(ask(keep), "reject", "今回は見送る");
  assert.equal(getProject(keep)!.stage, "rejected");
  assert.equal(getProject(hit)!.series_ended ?? null, null);
  const end = add("のびろ、大学芋のあめ", { stage: "lp", reason: `#${hit} のシリーズ。大学芋のあめ`, published: false });
  await decide(ask(end), "reject", "3作目で同じ遊びに見える", { endSeries: true });
  assert.equal(getProject(end)!.stage, "rejected");
  assert.equal(getProject(hit)!.series_ended, "3作目で同じ遊びに見える");
  // シリーズでない作品は、打ち切るを送っても何もしない
  const plain = add("ふつうの遊び", { stage: "lp", published: false });
  await decide(ask(plain), "reject", "見送る", { endSeries: true });
  assert.equal(getProject(plain)!.stage, "rejected");
});
