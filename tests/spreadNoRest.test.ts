import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { SPREAD_MAX_LIVE_DAYS, getProject, maybeAutoJudge, spreadLiveResult, spreadOverdueDays } from "../src/lib/loop";
import { SPREAD_REST_ENDED_AT, applyHoldRule, liveRoom, undecidedHolds } from "../src/lib/holdReview";

// 「広がる」の自動のお休みをやめて撤退にまとめ、集客に出てから7日で当たりの線に届かなければ撤退にし、集客中の上限をなくした（12/20 に運営者が決めた）
// #90 は公開から14日・訪問70人で、判断のたびに判定の起点が新しくなり、集客中のままだった。#82・#83 は、お休みの見直しで戻されてまたお休みになっていた

const add = (o: { publishedDaysAgo: number; judgedDaysAgo?: number; resumedDaysAgo?: number; stage?: string; aim?: string }) =>
  Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, judged_at, resumed_at)
    VALUES ('遊び', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'auto', ?, datetime('now', ?), ${o.judgedDaysAgo === undefined ? "NULL" : `datetime('now', '-${o.judgedDaysAgo} days')`}, ${o.resumedDaysAgo === undefined ? "NULL" : `datetime('now', '-${o.resumedDaysAgo} days')`})`)
    .run(o.stage ?? "live", o.aim ?? "spread", `-${o.publishedDaysAgo} days`).lastInsertRowid);
// daysAgo: 何日前（日本時間）の数字か
const metrics = (id: number, visits: number, plays: number, daysAgo = 0) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, date('now', '+9 hours', ?), ?, ?, 0, 0, 'real', 1)").run(id, `-${daysAgo} days`, visits, plays);
const concluded = (id: number) => (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'conclude' ORDER BY id DESC LIMIT 1").pluck().get(id) as string | undefined) ?? "";

test("「広がる」: 集客に出てから7日たって当たりの線に届かなければ、判断で起点が新しくなっていても撤退にする（#90）", async () => {
  const keep = getSettings();
  saveSettings({ fullAuto: true, spreadHitPlays: 300, spreadHitShares: 0 });
  try {
    // 公開から8日。前日に判断して起点が新しくなっている（ふつうの判定の日はまだ先）
    const late = add({ publishedDaysAgo: SPREAD_MAX_LIVE_DAYS + 1, judgedDaysAgo: 1 });
    metrics(late, 30, 5);
    assert.equal(spreadOverdueDays(getProject(late)!), SPREAD_MAX_LIVE_DAYS + 1);
    assert.equal(await maybeAutoJudge(late), true);
    assert.equal(getProject(late)!.stage, "killed");
    assert.equal(getProject(late)!.spread_hit, 0); // 訪問が判定に要る数に届いているので外れに数える
    assert.match(concluded(late), /集客に出てから8日で、訪問30人・遊んだ人5人.*当たりの線（遊んだ人300人以上）に届かなかった/);
    // 外れに数えるかと撤退理由は、集客に出てからの数字で見る（途中の判断のあとの訪問が少なくても。PR #492 の ai-review の指摘）
    const judged = add({ publishedDaysAgo: SPREAD_MAX_LIVE_DAYS + 1, judgedDaysAgo: 1 });
    metrics(judged, 25, 3, 5);
    metrics(judged, 2, 0);
    assert.equal(await maybeAutoJudge(judged), true);
    assert.deepEqual([getProject(judged)!.stage, getProject(judged)!.spread_hit], ["killed", 0]);
    assert.match(concluded(judged), /訪問27人・遊んだ人3人/);
    // 訪問が少なければ、外れとは数えない
    const few = add({ publishedDaysAgo: SPREAD_MAX_LIVE_DAYS, judgedDaysAgo: 1 });
    metrics(few, 5, 1);
    assert.equal(await maybeAutoJudge(few), true);
    assert.deepEqual([getProject(few)!.stage, getProject(few)!.spread_hit], ["killed", null]);
    // 撤退から集客に戻した作品は、戻した日から数える
    const revived = add({ publishedDaysAgo: 30, resumedDaysAgo: 2, stage: "live" });
    metrics(revived, 5, 1);
    assert.equal(spreadOverdueDays(getProject(revived)!), null);
    assert.equal(await maybeAutoJudge(revived), false);
    assert.equal(getProject(revived)!.stage, "live");
    // 6日目までは上限に当たらない
    assert.equal(spreadOverdueDays(getProject(add({ publishedDaysAgo: SPREAD_MAX_LIVE_DAYS - 1 }))!), null);
    // シェアの線が1以上のときは、訪問が下限以上で利用率が目標以上なら当たりなので、7日の撤退にしない（ふだんの判定と同じ。PR #492 の ai-review の指摘）
    saveSettings({ spreadHitShares: 3 });
    const rated = add({ publishedDaysAgo: SPREAD_MAX_LIVE_DAYS + 1, judgedDaysAgo: 1 });
    metrics(rated, 30, 15, 3);
    assert.equal(spreadLiveResult(getProject(rated)!).hit, true);
    await maybeAutoJudge(rated).catch(() => undefined);
    assert.notEqual(getProject(rated)!.stage, "killed");
  } finally {
    saveSettings({ fullAuto: keep.fullAuto, spreadHitPlays: keep.spreadHitPlays, spreadHitShares: keep.spreadHitShares });
  }
});

test("お休みの見直し: 12/20（日本時間）より前からある「広がる」の再開日のないお休みは、日数を待たずに撤退にする。あとから運営者が手で休ませたもの・「広がる」以外は、ふだんの見直しのまま", async () => {
  const keep = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const held = (aim: string, heldAt: string) => {
      const id = add({ publishedDaysAgo: 20, stage: "hold", aim });
      db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'human', 'hold', 'm', ?)").run(id, heldAt);
      metrics(id, 3, 2);
      return id;
    };
    const old = held("spread", "2026-12-14 12:10:31");
    // 境目: 日本時間の 12/19 23:59:59 はやめる前、12/20 0:00 からはあと（DB の時刻は UTC）
    const edge = held("spread", "2026-12-19 14:59:59");
    const fresh = held("spread", "2026-12-19 15:00:00");
    const other = held("useful", "2026-12-14 12:10:31");
    assert.ok("2026-12-14 12:10:31" < SPREAD_REST_ENDED_AT);
    const row = (id: number) => undecidedHolds().find((r) => r.id === id)!;
    const now = Date.parse("2026-12-20T13:00:00Z");
    assert.equal(await applyHoldRule(row(old), now), "kill");
    assert.equal(getProject(old)!.stage, "killed");
    assert.match(concluded(old), /「広がる」の作品を集客お休みにする決まりをやめた/);
    assert.equal(await applyHoldRule(row(edge), now), "kill");
    assert.equal(await applyHoldRule(row(fresh), now), null);
    assert.equal(getProject(fresh)!.stage, "hold");
    assert.equal(await applyHoldRule(row(other), now), null);
    assert.equal(getProject(other)!.stage, "hold");
  } finally {
    saveSettings({ fullAuto: keep.fullAuto });
  }
});

test("集客中の空き: 「広がる」には上限がない", () => {
  assert.equal(liveRoom({ aim: "spread" }).room, Number.POSITIVE_INFINITY);
  assert.ok(Number.isFinite(liveRoom({ aim: "useful" }).room));
});
