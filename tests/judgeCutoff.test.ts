import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { EARLY_CUTOFF_DAYS, JUDGE_CUTOFF_DAYS, aimJudgeLine, cutoffLineFor, unreachedVisits } from "../src/lib/judgeBasis";
import { cutoffDeclined, cutoffDue, getProject, maybeAutoJudge } from "../src/lib/loop";

// 打ち切り（12/7 に運営者が決めた）: 広がる以外は、公開から7日で線の半分・14日で「届かなかった」線に届かなければ、AI の判断を待たずに撤退にする
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const add = (o: { aim?: string | null; kind?: string; days: number; visits?: number; mode?: string; growth?: number; resumedDaysAgo?: number; judgedDaysAgo?: number }) => {
  const now = Date.now();
  const id = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, lp, lp_version, public_slug, published_at, growth_phase, resumed_at, judged_at) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)",
  ).run(
    o.kind ?? "tool", o.mode ?? "auto", o.aim === undefined ? "useful" : o.aim, JSON.stringify({ tool: { html: "<div>ok</div>" } }), `c-${Math.random().toString(36).slice(2)}`,
    utc(now - o.days * 86_400_000), o.growth ?? 0,
    o.resumedDaysAgo === undefined ? null : utc(now - o.resumedDaysAgo * 86_400_000),
    o.judgedDaysAgo === undefined ? null : utc(now - o.judgedDaysAgo * 86_400_000),
  ).lastInsertRowid);
  if (o.visits) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, lp_version, source) VALUES (?, '2026-11-01', ?, 1, 0, 1, 'real')").run(id, o.visits);
  return id;
};
const kinds = (id: number) => (db().prepare("SELECT kind FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string }[]).map((r) => r.kind);

test("届かなかった線は、ツールでも LP でも20人。7日目はその半分", () => {
  const s = { ...getSettings(), judgeTrafficPerDay: 0 };
  assert.equal(unreachedVisits(s), 20);
  assert.equal(cutoffLineFor(s, EARLY_CUTOFF_DAYS - 0.1), null);
  assert.deepEqual(cutoffLineFor(s, EARLY_CUTOFF_DAYS), { days: EARLY_CUTOFF_DAYS, visits: 10 });
  assert.deepEqual(cutoffLineFor(s, JUDGE_CUTOFF_DAYS - 0.1), { days: EARLY_CUTOFF_DAYS, visits: 10 });
  assert.deepEqual(cutoffLineFor(s, JUDGE_CUTOFF_DAYS), { days: JUDGE_CUTOFF_DAYS, visits: 20 });
  // 人が増えたら、ツールの判断に入る訪問の3割まで上がる
  assert.equal(unreachedVisits({ ...s, judgeTrafficPerDay: 30 }), 27);
  // AI に渡す基準の文にも出る（広がる以外の3つ。広がるの文には出さない）
  const line = aimJudgeLine(s);
  assert.equal(line.split(`公開から${EARLY_CUTOFF_DAYS}日で訪問10人・${JUDGE_CUTOFF_DAYS}日で20人に届かなければ撤退`).length - 1, 3);
  assert.doesNotMatch(line.split(" / ")[0], /撤退）/);
});

test("打ち切りの日か: 広がる以外・育てる段階の前で、最初の公開から7日で線の半分、14日で線に届かないものだけ", () => {
  const old = (o: Partial<Parameters<typeof add>[0]> = {}) => getProject(add({ days: JUDGE_CUTOFF_DAYS + 1, visits: 5, ...o }))!;
  assert.deepEqual(cutoffDue(old()), { days: JUDGE_CUTOFF_DAYS, visits: 20 });
  // ねらいのない古い案件も（ツール・LP）
  assert.ok(cutoffDue(old({ aim: null })));
  assert.ok(cutoffDue(old({ aim: null, kind: "lp", visits: 19 })));
  // 集客を再開した・前に判断したものも、最初の公開から数える
  assert.ok(cutoffDue(old({ resumedDaysAgo: 2, judgedDaysAgo: 1 })));
  // 7日〜14日は、線の半分（ツール10人）で見る
  const mid = (visits: number) => cutoffDue(getProject(add({ days: EARLY_CUTOFF_DAYS + 1, visits }))!);
  assert.deepEqual(mid(9), { days: EARLY_CUTOFF_DAYS, visits: 10 });
  assert.equal(mid(10), null);
  // 公開から日が浅い・訪問が線に届いた・広がる・育てる段階は、打ち切らない
  assert.equal(cutoffDue(getProject(add({ days: EARLY_CUTOFF_DAYS - 1, visits: 0 }))!), null);
  assert.equal(cutoffDue(old({ visits: 20 })), null);
  assert.equal(cutoffDue(old({ kind: "lp", aim: "demand", visits: 20 })), null);
  assert.equal(cutoffDue(old({ aim: "spread" })), null);
  assert.equal(cutoffDue(old({ growth: 1 })), null);
});

test("打ち切り: 全自動の案件は AI を呼ばずに撤退にし、そうでない案件は撤退の判断を人に回す", async () => {
  const keep = getSettings();
  saveSettings({ fullAuto: true });
  try {
    const auto = add({ days: JUDGE_CUTOFF_DAYS + 3, visits: 4, resumedDaysAgo: 1 });
    assert.equal(await maybeAutoJudge(auto), true);
    assert.equal(getProject(auto)!.stage, "killed");
    assert.equal(getProject(auto)!.end_reason, "unreached");
    assert.ok(kinds(auto).includes("conclude"));
    // 判断の AI は呼ばない（判断の記録も、判断の承認待ちもない）
    assert.ok(!kinds(auto).includes("judge"));
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM approvals WHERE project_id = ?").get(auto) as { n: number }).n, 0);

    const manual = add({ days: JUDGE_CUTOFF_DAYS + 3, visits: 4, mode: "manual" });
    assert.equal(await maybeAutoJudge(manual), true);
    const ap = db().prepare("SELECT kind, status, payload FROM approvals WHERE project_id = ?").all(manual) as { kind: string; status: string; payload: string }[];
    assert.equal(ap.length, 1);
    assert.equal(ap[0].status, "pending");
    assert.match(ap[0].payload, /"decision":"kill"/);
    assert.match(ap[0].payload, /打ち切り/);
    // 承認待ちがある間は、重ねない
    assert.equal(await maybeAutoJudge(manual), false);

    // 日が浅いものは打ち切らない（ほかの判断の条件にも当たらないので、何もしない）
    const fresh = add({ days: 1, visits: 4 });
    assert.equal(await maybeAutoJudge(fresh), false);
    assert.equal(getProject(fresh)!.stage, "live");

    // 試しが開いている間は、判定日時が過ぎるまで打ち切らない
    const trial = add({ days: JUDGE_CUTOFF_DAYS + 3, visits: 4, judgedDaysAgo: 0 });
    db().prepare("INSERT INTO plan_trials (plan_id, project_id, question, change, metric, judge_at, hours, min_visits, status) VALUES (0, ?, 'q', 'c', 'visits', ?, 48, 10, 'open')").run(trial, utc(Date.now() + 86_400_000));
    assert.equal(await maybeAutoJudge(trial), false);
    assert.equal(getProject(trial)!.stage, "live");
  } finally {
    saveSettings({ fullAuto: keep.fullAuto });
  }
});

test("打ち切り: 人が見送った段では頼み直さず、次の段では改めて頼む（PR #345 の ai-review の指摘）", async () => {
  const keep = getSettings();
  saveSettings({ fullAuto: true });
  try {
    // 7日の段（訪問5人 < 10人）。前に判断したばかりなので、ふだんの判断には入らない
    const id = add({ days: EARLY_CUTOFF_DAYS + 1, visits: 5, mode: "manual", judgedDaysAgo: 0 });
    const asks = () => db().prepare("SELECT status, json_extract(payload, '$.cutoff') AS cutoff FROM approvals WHERE project_id = ? ORDER BY id").all(id) as { status: string; cutoff: number }[];
    const decline = () => {
      db().prepare("UPDATE approvals SET status = 'rejected' WHERE project_id = ? AND status = 'pending'").run(id);
      db().prepare("UPDATE projects SET stage = 'live' WHERE id = ?").run(id);
    };
    assert.equal(await maybeAutoJudge(id), true);
    assert.deepEqual(asks(), [{ status: "pending", cutoff: EARLY_CUTOFF_DAYS }]);
    decline();
    assert.equal(cutoffDeclined(id, EARLY_CUTOFF_DAYS), true);
    assert.equal(cutoffDeclined(id, JUDGE_CUTOFF_DAYS), false);
    // 同じ段では頼み直さない（ふだんの判断の流れに戻る）
    assert.equal(await maybeAutoJudge(id), false);
    assert.equal(asks().length, 1);
    // 14日の段になったら、改めて頼む
    db().prepare("UPDATE projects SET published_at = datetime('now', ?) WHERE id = ?").run(`-${JUDGE_CUTOFF_DAYS + 1} days`, id);
    assert.equal(await maybeAutoJudge(id), true);
    assert.deepEqual(asks(), [{ status: "rejected", cutoff: EARLY_CUTOFF_DAYS }, { status: "pending", cutoff: JUDGE_CUTOFF_DAYS }]);
  } finally {
    saveSettings({ fullAuto: keep.fullAuto });
  }
});
