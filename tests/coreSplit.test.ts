import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { coreEditBlock, coreSplitBlock, hitCore, holdParentOf, setHitCore } from "../src/lib/hitSeries";
import { NEXT_WORK_HOLD, decide, getProject, splitCore } from "../src/lib/loop";
import { fromDbTime, spreadPublishAt, toDbTime } from "../src/lib/publishSchedule";

// 公開の時刻・枠を見るテスト。公開の前の動画の確かめは、videoBeforePublish.test.ts で見る（12/29）
saveSettings({ videoBeforePublish: false });

// シリーズの作品の芯を分ける（12/27 に運営者が決めた。#125 は #117 のシリーズとして作ったが、直しで遊び方が大きく変わった）
// - 分けた作品は、元の当たりの芯を引き継がず、自分の芯を持つ（そのシリーズも、分けた作品の芯を使う）
// - 公開は、元の作品が落ち始めるのを待たない

const JST = 9 * 3_600_000;
const add = (o: { reason?: string; stage?: string; published?: boolean } = {}) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, lp_version, published_at)
    VALUES ('遊び', 't', 'p', 's', 'h', ?, ?, 'claude', 'tool', 'auto', 'spread', 1, ${o.published === false ? "NULL" : "datetime('now', '-5 days')"})`)
    .run(o.reason ?? "r", o.stage ?? "live").lastInsertRowid);
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try {
    for (const t of ["approvals", "lessons", "events", "projects"]) db().prepare(`DELETE FROM ${t}`).run();
  } finally {
    db().pragma("foreign_keys = ON");
  }
};

test("芯を分ける: 分けたシリーズの作品は、元の当たりの芯を引き継がず、自分の芯を持つ。そのシリーズも分けた作品の芯を使う", () => {
  reset();
  const root = add();
  setHitCore(root, "屋台の手技を、指ひとつで試せる", "human");
  const child = add({ reason: `#${root} のシリーズ。題材を変えた` });
  const grand = add({ reason: `#${child} のシリーズ。さらに題材を変えた` });
  assert.equal(hitCore(child)?.id, root);
  assert.equal(holdParentOf(getProject(child)!), root);
  assert.equal(coreSplitBlock(getProject(root)!), "芯を分けられるのは、シリーズの作品だけです");
  assert.equal(coreSplitBlock(getProject(child)!), null);

  splitCore(child);
  assert.ok(getProject(child)!.core_own_at);
  assert.equal(coreSplitBlock(getProject(child)!), "もう芯を分けています");
  assert.throws(() => splitCore(child), /もう芯を分けています/);
  // まだ芯がない（当たったら AI が書く）。元の当たりの芯は使わない
  assert.equal(hitCore(child), null);
  assert.equal(hitCore(grand), null);
  assert.equal(holdParentOf(getProject(child)!), null);
  // 当たって AI が芯を書くと、その作品とそのシリーズで使う（運営者が確かめるまで待つ印は by: ai）
  assert.equal(setHitCore(child, "焼いた皮で金魚をすくう", "ai"), true);
  assert.deepEqual(hitCore(child), { id: child, text: "焼いた皮で金魚をすくう", by: "ai", via: "own" });
  assert.deepEqual(hitCore(grand), { id: child, text: "焼いた皮で金魚をすくう", by: "ai", via: "series" });
  // 芯は分けた作品の画面で直す（シリーズの作品は、分けた作品の画面へ案内する）
  assert.equal(coreEditBlock(getProject(child)!, true), null);
  assert.equal(coreEditBlock(getProject(grand)!, false), `シリーズの芯は、元の当たり #${child} の画面で直してください`);
  // 元の当たりの芯は変わらない
  assert.equal(hitCore(root)?.text, "屋台の手技を、指ひとつで試せる");
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'core-split'").pluck().get(child) as string, new RegExp(`元の当たり #${root} の芯を引き継がず`));
  // 11世代下のシリーズも、分けた作品の芯を使う
  let last = grand;
  for (let i = 0; i < 11; i++) last = add({ reason: `#${last} のシリーズ。題材を変えた` });
  assert.equal(hitCore(last)?.id, child);
  // 元の作品が見つからないシリーズの作品は、分けていなければ芯を書けない
  const orphan = add({ reason: "#999999 のシリーズ。題材を変えた" });
  assert.equal(coreEditBlock(getProject(orphan)!, true), "シリーズの元の作品が見つからないので、芯を書けません");
});

test("芯を分ける: もう当たっている作品を分けたら、芯を画面で書くよう記録に残し、書けるようにする", () => {
  reset();
  const root = add();
  setHitCore(root, "屋台の手技を、指ひとつで試せる", "human");
  const child = add({ reason: `#${root} のシリーズ。題材を変えた` });
  db().prepare("UPDATE projects SET spread_hit = 1, growth_phase = 1 WHERE id = ?").run(child);
  splitCore(child);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'core-split'").pluck().get(child) as string, /もう当たっているので、この作品の芯を案件の画面で書いてください/);
  assert.equal(coreEditBlock(getProject(child)!, true), null);
});

test("芯を分ける: 元の作品が落ち始めるのを待つ公開待ちに入っていたら、待たずにふだんの19時に入れ直す", () => {
  reset();
  const root = add();
  const child = add({ reason: `#${root} のシリーズ。題材を変えた`, stage: "lp", published: false });
  db().prepare("UPDATE projects SET publish_at = ?, publish_at_by = 'human-ai', publish_at_reason = ? WHERE id = ?")
    .run(toDbTime(Date.now() + 7 * 86_400_000), `${NEXT_WORK_HOLD}元の作品 #${root} が落ち始めるか、7日目まで公開を待つ`, child);
  // 日本時間の10時に分けた: その日の19時
  const d = new Date(Date.now() + JST).toISOString().slice(0, 10);
  const now = Date.parse(`${d}T10:00:00+09:00`);
  splitCore(child, now);
  const p = getProject(child)!;
  assert.equal(fromDbTime(p.publish_at!), spreadPublishAt(now));
  assert.equal(p.publish_at_by, "human-ai");
  assert.ok(!p.publish_at_reason?.startsWith(NEXT_WORK_HOLD));
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'publish-time'").pluck().get(child) as string, /待たずに/);
});

test("芯を分ける: 分けた作品の公開を、時刻を任せて承認すると、元の作品を待たずに19時の枠に入る（分けていなければ公開待ち）", async () => {
  reset();
  const root = add();
  const approve = async (split: boolean) => {
    const child = add({ reason: `#${root} のシリーズ。題材を変えた`, stage: "lp", published: false });
    if (split) splitCore(child);
    const a = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, lp_version) VALUES (?, 'publish', 'このツールを公開する', 'r', 1)").run(child).lastInsertRowid);
    await decide(a, "approve", undefined, { publishAt: "ai" });
    return getProject(child)!;
  };
  const held = await approve(false);
  assert.ok(held.publish_at_reason?.startsWith(NEXT_WORK_HOLD));
  const own = await approve(true);
  assert.ok(own.publish_at);
  assert.ok(!own.publish_at_reason?.startsWith(NEXT_WORK_HOLD));
  assert.equal(new Date(fromDbTime(own.publish_at!) + JST).getUTCHours(), 19);
});
