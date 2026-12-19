import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { HIT_CORE_MAX, hitCore, hitCoreWaiting, seriesDue, setHitCore } from "../src/lib/hitSeries";
import { hitUpdateDue } from "../src/lib/hitUpdate";
import { HIT_CORE_REMIND_HOURS, checkHitCores, decide, jstToday } from "../src/lib/loop";

// AI が書いた当たりの芯は、運営者が確かめてから使う（12/19 に運営者が決めた）
// - 確かめるまで、その当たりのシリーズ・学んだ新作・大きめの更新の案は考えない
// - 承認すると運営者が決めた芯になり、言い直すとその文が芯になる。却下すると芯なしで進める

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try {
    for (const t of ["metrics", "lessons", "events", "approvals", "external_voices", "lp_versions", "projects"]) db().prepare(`DELETE FROM ${t}`).run();
  } finally {
    db().pragma("foreign_keys = ON");
  }
};
const addHit = (reason = "r") => Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, spread_hit, published_at, public_slug, public_version, lp_version)
  VALUES ('三塁手30人連続アウト', 't', 'p', 's', 'h', ?, 'live', 'claude', 'tool', 'auto', 'spread', 1, datetime('now', '-10 days'), 'third', 1, 1)`).run(reason).lastInsertRowid);
const visit = (id: number, day: string, visits: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 1)").run(id, day, visits);
const cards = (id: number) => db().prepare("SELECT id, status FROM approvals WHERE project_id = ? AND kind = 'core' ORDER BY id").all(id) as { id: number; status: string }[];

test("芯の確認: AI が書いた芯は確かめるまでシリーズも更新も考えず、承認すると運営者の芯になって考え始める", async () => {
  reset();
  const today = jstToday();
  const hit = addHit();
  visit(hit, addDays(today, -1), 1000);
  setHitCore(hit, "捕って投げて走者より先に刺す", "ai");
  // シリーズの作品も、元の当たりの芯を確かめるまで待つ
  const child = addHit(`#${hit} のシリーズ。捕手`);
  assert.equal(hitCoreWaiting(hit), true);
  assert.equal(hitCoreWaiting(child), true);
  assert.deepEqual(seriesDue(today).map((d) => d.id), []);
  db().prepare("INSERT INTO external_voices (project_id, source, text) VALUES (?, 'sns', '練習したい')").run(hit);
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), []);
  // 見回りで、確認の判断待ちを1つだけ出す
  checkHitCores();
  checkHitCores();
  assert.equal(cards(hit).length, 1);
  const card = db().prepare("SELECT proposal, payload FROM approvals WHERE id = ?").get(cards(hit)[0].id) as { proposal: string; payload: string };
  assert.match(card.proposal, /当たった芯を「捕って投げて走者より先に刺す」にする/);
  assert.equal((JSON.parse(card.payload) as { core: string }).core, "捕って投げて走者より先に刺す");
  await decide(cards(hit)[0].id, "approve");
  assert.deepEqual(hitCore(hit), { id: hit, text: "捕って投げて走者より先に刺す", by: "human", via: "own" });
  assert.equal(hitCoreWaiting(child), false);
  assert.deepEqual(seriesDue(today).map((d) => d.id).includes(hit), false, "シリーズの作品があるので、元の当たりはもう頼まない");
  db().prepare("DELETE FROM projects WHERE id = ?").run(child);
  assert.deepEqual(seriesDue(today).map((d) => d.id), [hit]);
  // 確かめたあとは、判断待ちを出し直さない
  checkHitCores();
  assert.equal(cards(hit).length, 1);
});

test("芯の確認: 言い直すとその文が芯になる（長すぎる文は断る）。却下すると芯なしで進める", async () => {
  reset();
  const a = addHit();
  setHitCore(a, "AI の芯", "ai");
  checkHitCores();
  const id = cards(a)[0].id;
  await assert.rejects(() => decide(id, "revise", "あ".repeat(HIT_CORE_MAX + 1)), /芯は200文字まで/);
  assert.equal(cards(a)[0].status, "pending", "断ったときは判断待ちのまま");
  await decide(id, "revise", "実際の数字から、ふつうは感じられないプロの目線を味わう");
  assert.equal(hitCore(a)?.text, "実際の数字から、ふつうは感じられないプロの目線を味わう");
  assert.equal(hitCore(a)?.by, "human");

  const b = addHit();
  setHitCore(b, "ずれた芯", "ai");
  checkHitCores();
  await decide(cards(b)[0].id, "reject");
  assert.equal(hitCore(b), null);
  assert.equal(hitCoreWaiting(b), false);
  checkHitCores();
  assert.equal(cards(b).length, 1, "芯がなくなったので、判断待ちを出し直さない");
});

test("芯の確認: 案件の画面で運営者が芯を書いたら、判断待ちは済みにする。決まらないまま時間がたったら1回だけ知らせ直す", async () => {
  reset();
  const a = addHit();
  setHitCore(a, "AI の芯", "ai");
  checkHitCores();
  setHitCore(a, "運営者の芯", "human");
  assert.equal(cards(a)[0].status, "approved");
  assert.equal(hitCoreWaiting(a), false);

  const b = addHit();
  setHitCore(b, "AI の芯", "ai");
  checkHitCores();
  db().prepare(`UPDATE approvals SET created_at = datetime('now', '-${HIT_CORE_REMIND_HOURS + 1} hours') WHERE project_id = ?`).run(b);
  checkHitCores();
  checkHitCores();
  assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'hit-core-remind'").pluck().get(b), 1);
});

test("芯の確認: 待つ間に AI が芯を書き直したら、古いカードでは決めず、今の芯の確認を出し直す（PR #489 の ai-review の指摘）", async () => {
  reset();
  const a = addHit();
  setHitCore(a, "古い芯", "ai");
  checkHitCores();
  const old = cards(a)[0].id;
  setHitCore(a, "新しい芯", "ai");
  await assert.rejects(() => decide(old, "approve"), /AI が芯を書き直しました/);
  assert.deepEqual(cards(a).map((c) => c.status), ["expired", "pending"]);
  const fresh = cards(a)[1].id;
  assert.equal((JSON.parse(db().prepare("SELECT payload FROM approvals WHERE id = ?").pluck().get(fresh) as string) as { core: string }).core, "新しい芯");
  assert.equal(hitCore(a)?.by, "ai", "古いカードでは承認していない");
  await decide(fresh, "approve");
  assert.deepEqual(hitCore(a), { id: a, text: "新しい芯", by: "human", via: "own" });
});
