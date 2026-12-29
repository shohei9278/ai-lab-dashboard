import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { FUN_CHECK_BLOCK, needsFunCheck, sellingMomentOf } from "../src/lib/funCheck";
import { NEXT_WORK_HOLD, continueAfterReview, decide, getProject, jstToday, withFunNote } from "../src/lib/loop";

// 公開の時刻・枠を見るテスト。公開の前の動画の確かめは、videoBeforePublish.test.ts で見る（12/29）
saveSettings({ videoBeforePublish: false });

// 「広がる」の初めての公開は、人が遊んで面白いかを確かめる（12/16 に運営者が決めた）

const TOOL = "<button id=b>押す</button><script>document.getElementById('b').onclick=()=>{}</script>";
const add = (o: { aim?: string; reason?: string; title?: string } = {}) => {
  const lp = JSON.stringify({ headline: "h", tool: { html: TOOL, shareText: "s" } });
  const id = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, lp, lp_version) VALUES (?, 't', 'p', 's', 'h', ?, 'lp', 'claude', 'tool', 'auto', ?, ?, 1)",
  ).run(o.title ?? "遊び", o.reason ?? "r", o.aim ?? "spread", lp).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, review) VALUES (?, 1, ?, ?)").run(id, lp, JSON.stringify({ ok: true, issues: [] }));
  return id;
};
const publishCard = (id: number) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = 'publish' AND status = 'pending'").get(id) as { id: number; reason: string } | undefined;

test("設計書の「売りの瞬間」の節を取り出す", () => {
  const design = "## 一言で\n餅を伸ばす\n\n## 売りの瞬間（ここにいちばん手をかける）\n- 瞬間: ちぎれる直前\n- 本物なら: 細く白くなる\n\n## 画面\nキャンバス";
  assert.equal(sellingMomentOf(design), "- 瞬間: ちぎれる直前\n- 本物なら: 細く白くなる");
  assert.equal(sellingMomentOf("## 売りの瞬間\n最後の節"), "最後の節");
  assert.equal(sellingMomentOf("## 一言で\nなし"), null);
  assert.equal(sellingMomentOf(null), null);
});

test("「広がる」の初めての公開は、全自動でも人の承認に回す。公開中の差し替え・ほかのねらいは対象外", async () => {
  const s = getSettings();
  saveSettings({ fullAuto: true });
  try {
    assert.equal(needsFunCheck({ aim: "spread", public_slug: null, public_version: null }), true);
    assert.equal(needsFunCheck({ aim: "spread", public_slug: "p1", public_version: 1 }), false);
    assert.equal(needsFunCheck({ aim: "useful", public_slug: null, public_version: null }), false);
    const id = add();
    await continueAfterReview(id, 1, true, null);
    const card = publishCard(id);
    assert.ok(card, "公開の判断待ちができる");
    assert.match(card!.reason, /遊んで面白いかも確かめてください/);
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'auto-blocked'").pluck().get(id) as string, new RegExp(FUN_CHECK_BLOCK.replace(/[()（）]/g, ".")));
    assert.equal(getProject(id)!.stage, "lp");
  } finally {
    saveSettings({ fullAuto: s.fullAuto });
  }
});

test("遊んで確かめた感想は、承認・却下のどちらでも教訓に残す（AI を呼ばずにそのまま）。感想がなければ残さない。却下の理由は感想にしない（PR #450 の ai-review の指摘）", async () => {
  const s = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const a = add({ title: "捕手の遊び" });
    await continueAfterReview(a, 1, true, null);
    await decide(publishCard(a)!.id, "reject", "却下の理由", { funNote: "送球のゲージが三塁手と同じで、捕手らしい緊張がない" });
    const l = db().prepare("SELECT fact, interpretation, certainty FROM lessons WHERE project_id = ?").get(a) as { fact: string; interpretation: string; certainty: string };
    assert.equal(l.fact, `#${a}「捕手の遊び」を、公開の前に運営者が遊んで確かめ、見送った`);
    assert.equal(l.interpretation, "運営者の感想: 送球のゲージが三塁手と同じで、捕手らしい緊張がない");
    const b = add();
    await continueAfterReview(b, 1, true, null);
    await decide(publishCard(b)!.id, "reject", "却下の理由だけ");
    assert.equal(db().prepare("SELECT COUNT(*) FROM lessons WHERE project_id = ?").pluck().get(b), 0);
  } finally {
    saveSettings({ fullAuto: s.fullAuto });
  }
});

test("当たりの次の作品は、人が承認しても、公開待ちに入り、元の作品が落ち始めた夜まで待つ", async () => {
  const s = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const today = jstToday();
    const parent = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, spread_hit) VALUES ('元', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 1)").run().lastInsertRowid);
    for (const [d, v] of [[-2, 1000], [-1, 900]] as const) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 'real', 1)").run(parent, addDays(today, d), v);
    const next = add({ reason: `#${parent} のシリーズ。外野手` });
    await continueAfterReview(next, 1, true, null);
    // 時刻を AI に任せても、公開待ちに入れる（PR #450 の ai-review の指摘）
    await decide(publishCard(next)!.id, "approve", undefined, { publishAt: "ai", funNote: "面白い" });
    const p = getProject(next)!;
    assert.equal(p.stage, "lp");
    assert.equal(p.publish_at_by, "human-ai");
    assert.ok(p.publish_at_reason?.startsWith(NEXT_WORK_HOLD));
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'publish-scheduled'").pluck().get(next) as string, new RegExp(`元の作品 #${parent} が落ち始めたら、その日の19時（落ち始めたと分かったのが17時以降なら次の日の19時）に公開します`));
    // 感想は承認でも残す（公開待ちなので「公開した」ではなく「公開を承認した」。PR #450 の ai-review の指摘）
    assert.match(db().prepare("SELECT fact FROM lessons WHERE project_id = ?").pluck().get(next) as string, /公開を承認した$/);
  } finally {
    saveSettings({ fullAuto: s.fullAuto });
  }
});

test("承認の画面: 当たりの次の作品の初めての公開には、元の作品の番号を渡す（承認しても落ち始めた夜まで待つと出す）", async () => {
  const { pendingApprovals } = await import("../src/lib/views");
  const parent = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('元', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread')").run().lastInsertRowid);
  const next = add({ reason: `#${parent} のシリーズ。捕手` });
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', '公開', 'r', '{}')").run(next);
  const other = add();
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'publish', '公開', 'r', '{}')").run(other);
  const views = pendingApprovals(undefined, true);
  assert.equal(views.find((v) => v.project.id === next)?.nextWorkOf, parent);
  assert.equal(views.find((v) => v.project.id === other)?.nextWorkOf, undefined);
  assert.ok(views.find((v) => v.project.id === next)?.funCheck);
});

test("修正の指示には、遊んでみた感想を直す理由として添える。作り直しが途中で失敗しても、感想は教訓に残る（12/16 に運営者が決めた・PR #450 の ai-review の指摘）", async () => {
  assert.equal(withFunNote("送球のゲージを捕手らしく", "緊張がない"), "送球のゲージを捕手らしく\n（運営者が遊んでみた感想。直す理由として読む: 緊張がない）");
  assert.equal(withFunNote("指示だけ", null), "指示だけ");
  const s = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const id = add({ title: "直す遊び" });
    await continueAfterReview(id, 1, true, null);
    // テストでは AI のキーがないので、作り直しは途中で失敗することがある
    await decide(publishCard(id)!.id, "revise", "送球のゲージを捕手らしく", { funNote: "緊張がない" }).catch(() => undefined);
    assert.equal(db().prepare("SELECT interpretation FROM lessons WHERE project_id = ?").pluck().get(id), "運営者の感想: 緊張がない");
  } finally {
    saveSettings({ fullAuto: s.fullAuto });
  }
});
