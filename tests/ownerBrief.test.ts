import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { briefText, createFromBrief, draftFromBrief, getProject } from "../src/lib/loop";
import { headline } from "../src/lib/experiment";
import { OWNER_IDEA, modelInfo } from "../src/lib/models";
import { missingHolds } from "../src/lib/missingWait";

// 運営者の企画から案件を作る（11/30 に運営者が決めた）。AI の案と人の企画は、集計で分ける

const BRIEF = "名前は「寄り道すごろく」。入力は駅名と寄り道3つ。ルール: 寄り道ごとにサイコロを振り、6が出たらもう一度。結果は5種類（まっすぐ帰宅・寄り道名人 など）で、それぞれ一言を出す。";
const draft = { title: "寄り道すごろく", target: "帰り道に寄り道する人", problem: "寄り道の癖を見せ合いたい", solution: "駅名と寄り道3つですごろくを遊び、5種類の結果を出す", hypothesis: "訪問者の30%が結果まで行く", reason: "結果が人ごとに違う", confidence: 0.5 };

test("企画を整える: 原文と選んだねらいを AI に渡し、ねらいと形は運営者の選んだものにそろえる。空・長すぎる企画は断る", async () => {
  const seen: { purpose: string; user: string }[] = [];
  const ask = (async (o: { purpose: string; user: string }) => { seen.push(o); return { idea: { ...draft, aim: "useful", kind: "lp" }, concerns: ["実在の駅名の扱い", 3] }; }) as never;
  const out = await draftFromBrief(BRIEF, "spread", ask);
  assert.equal(seen[0].purpose, "運営者の企画の整え");
  assert.ok(seen[0].user.includes(BRIEF));
  assert.equal(out.idea.aim, "spread");
  assert.equal(out.idea.kind, "tool");
  assert.deepEqual(out.concerns, ["実在の駅名の扱い"]);
  await assert.rejects(draftFromBrief("  ", "spread", ask), /企画を書いて/);
  await assert.rejects(draftFromBrief("あ".repeat(3001), "spread", ask), /3,000文字まで/);
});

test("企画から案件を作る: 運営者の企画として残し、作るときに原文を渡す。今ない仕組みが要れば仕組み待ちにする", async () => {
  db().exec("DELETE FROM missing_links");
  const id = await createFromBrief(BRIEF, "spread", draft);
  const p = getProject(id)!;
  assert.equal(p.idea_model, OWNER_IDEA);
  assert.equal(p.brief, BRIEF);
  assert.equal(p.aim, "spread");
  assert.equal(p.kind, "tool");
  assert.match(briefText(p), /運営者の企画（原文/);
  assert.ok(briefText(p).includes("6が出たらもう一度"));
  assert.equal(briefText({ brief: null }), "");
  assert.equal(modelInfo(OWNER_IDEA).label, "運営者の企画");
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'idea' AND actor = 'human' AND message LIKE '運営者の企画から案件を作成%'").get(id));
  // 今ない仕組みが要る企画は、実験枠でなくても仕組み待ちにする
  const withMissing = await createFromBrief(BRIEF, "return", { ...draft, title: "毎朝届くすごろく", missing: [{ what: "毎朝メールを送る", why: "また来たくなる", how: "メールのサービスとつなぐ", human: "契約と鍵" }] });
  assert.ok(getProject(withMissing)!.missing);
  assert.equal(missingHolds(getProject(withMissing)!), true);
  await assert.rejects(createFromBrief(BRIEF, "spread", { title: "形が足りない" }), /整えた案の形/);
  await assert.rejects(createFromBrief("", "spread", draft), /企画は/);
  await new Promise((r) => setTimeout(r, 50)); // 作り始め（裏で失敗する）を待つ
});

test("集計: 運営者の企画の案件は「AIが作った案件」に入れず、別に数える", () => {
  db().exec("DELETE FROM projects WHERE title LIKE '集計の%'");
  const ins = db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, idea_model, public_slug) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', ?, ?)");
  const before = headline();
  ins.run("集計のAIの案", "gpt-6.2-sol", "agg-ai");
  ins.run("集計の運営者の企画", OWNER_IDEA, "agg-owner");
  const after = headline();
  assert.equal(after.projects - before.projects, 1);
  assert.equal(after.owner.projects - before.owner.projects, 1);
  assert.equal(after.owner.published - before.owner.published, 1);
});

test("企画のツールはいつもじっくり案件にし、事前登録LPは要るもの・今ない仕組みを持たない。原文は書いたとおりに残す（PR #270 の ai-review の指摘）", async () => {
  db().exec("DELETE FROM missing_links");
  const raw = "  インデントのある企画\\n    - ルールA\\n";
  const tool = await createFromBrief(raw, "useful", { ...draft, title: "じっくりにする企画", needs: [{ kind: "ai", what: "短い文を返す", why: "結果の一言" }] });
  const t = getProject(tool)!;
  assert.equal(t.deep, 1);
  assert.ok(t.deep_plan);
  assert.ok(t.needs?.includes("短い文を返す"));
  assert.equal(t.brief, raw); // 前後の空白も、書いたとおり
  const lp = await createFromBrief(BRIEF, "demand", { ...draft, title: "LPの企画", needs: [{ kind: "ai", what: "x", why: "y" }], missing: [{ what: "メール", why: "w", how: "h", human: "なし" }] });
  const l = getProject(lp)!;
  assert.equal(l.kind, "lp");
  assert.equal(l.needs, null);
  assert.equal(l.missing, null);
  // 長さは書いたとおりの文で数える（前後の空白も入れる）
  await assert.rejects(createFromBrief(" ".repeat(10) + "あ".repeat(2995), "spread", draft), /3,000文字/);
  await new Promise((r) => setTimeout(r, 50));
});

test("企画を整える AI の費用は、AI の費用の累計には入れ、AI の案の成果1件あたりの費用には入れない（PR #270 の ai-review の指摘）", () => {
  const before = headline();
  db().prepare("INSERT INTO ai_calls (purpose, model_id, input_tokens, output_tokens, cost_usd) VALUES ('運営者の企画の整え', 'claude-opus-5-5', 1, 1, 5)").run();
  const after = headline();
  assert.ok(after.aiJpy > before.aiJpy);
  assert.equal(after.aiCalls, before.aiCalls + 1);
  assert.equal(after.aiIdeaJpy, before.aiIdeaJpy);
});

test("割合と同じ行の人数・1件あたりは、集客なし（hold）の案件を除いた同じ案件の集まりから出す（提案箱 #122）", async () => {
  const { kindComparison } = await import("../src/lib/experiment");
  db().exec("DELETE FROM projects WHERE title LIKE '数え方の%'");
  const ins = db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, idea_model) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude-opus-5-5', 'tool', 'gpt-6.2-sol')");
  const metric = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, source) VALUES (?, '2026-11-29', ?, ?, 0, 'real')");
  const call = db().prepare("INSERT INTO ai_calls (purpose, model_id, input_tokens, output_tokens, cost_usd, project_id) VALUES ('ツール作成', 'claude-opus-5-5', 1, 1, ?, ?)");
  const before = headline();
  const kBefore = kindComparison().find((k) => k.kind === "tool")!;
  const live = Number(ins.run("数え方の集客中", "live").lastInsertRowid);
  const hold = Number(ins.run("数え方の集客なし", "hold").lastInsertRowid);
  metric.run(live, 100, 10);
  metric.run(hold, 300, 30);
  call.run(1, live);
  call.run(3, hold);
  const after = headline();
  assert.equal(after.activeVisits - before.activeVisits, 100);
  assert.equal(after.activeConversions - before.activeConversions, 10);
  assert.equal(after.visits - before.visits, 400);
  assert.equal(after.conversions - before.conversions, 40);
  // 割合は activeVisits・activeConversions から出ている
  assert.equal(after.rate, after.activeVisits ? after.activeConversions / after.activeVisits : null);
  // 出し方の比較: 人数と1件あたりが、hold の案件の訪問・成果・費用を含まない
  const k = kindComparison().find((x) => x.kind === "tool")!;
  assert.equal(k.visits - kBefore.visits, 100);
  assert.equal(k.conversions - kBefore.conversions, 10);
  assert.equal(k.rate, k.visits ? k.conversions / k.visits : null);
  // 1件あたり×成果＝費用の合計。増えたのは集客中の案件の費用（1ドル分）だけで、hold の案件の費用（3ドル）は入らない
  const { getSettings } = await import("../src/lib/db");
  const total = (x: { perConversion: number | null; conversions: number }) => (x.perConversion ?? 0) * x.conversions;
  assert.ok(Math.abs(total(k) - total(kBefore) - 1 * getSettings().usdJpy) < 1e-6);
});
