import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings } from "../src/lib/db";
import { deepAllowance } from "../src/lib/deep";
import { devRequestText, getProject, markNeedsDone, startProject } from "../src/lib/loop";
import { NEED_KINDS } from "../src/lib/needs";
import { needsGroups, needsOf, needsProjects, needsToWait, needsWaiting } from "../src/lib/needs";
import { waitingItems } from "../src/lib/overview";

const add = (needs: unknown, extra: { stage?: string; needs_done?: number; demo?: number } = {}) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_plan, needs, needs_done, demo) VALUES (?, 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 1, '作り込み', ?, ?, ?)",
).run(`案件${Math.random()}`, extra.stage ?? "idea", needs === null ? null : JSON.stringify(needs), extra.needs_done ?? 0, extra.demo ?? 0).lastInsertRowid);

test("人の作業待ち: 要るものは決めた種類だけ、3つまでそろえる。初めの上限は5件", () => {
  assert.deepEqual(needsOf([
    { kind: "store", what: " みんなの投票の結果 ", why: "ランキングを見せる" },
    { kind: "constructor", what: "x" },
    { kind: "ai", what: "" },
    { kind: "api", what: "天気", why: 3 },
    { kind: "asset", what: "効果音" },
    { kind: "other", what: "4つ目" },
  ]), [
    { kind: "store", what: "みんなの投票の結果", why: "ランキングを見せる" },
    // 外部の API は、決まり（api）がなければ、その理由を残す（承認の画面に出す。toolApi.test.ts）
    { kind: "api", what: "天気", why: "", api_error: "API の決まり（api）がありません" },
    { kind: "asset", what: "効果音", why: "" },
  ]);
  assert.deepEqual(needsOf("store"), []);
  assert.equal(getSettings().needsWaitMax, 5);
});

test("人の作業待ち: 数え方・種類ごとのまとめ。止まっている案件や、じっくり案件の週の上限には数えない", () => {
  const before = deepAllowance();
  const a = add([{ kind: "store", what: "みんなの投票", why: "ランキング" }]);
  const b = add([{ kind: "store", what: "みんなの結果" }, { kind: "ai", what: "AIが名前を付ける" }]);
  add([{ kind: "store", what: "済んだもの" }], { needs_done: 1 });
  add([{ kind: "store", what: "デモ" }], { demo: 1 });
  assert.equal(needsWaiting(), 2);
  const groups = needsGroups(needsProjects().filter((p) => !p.demo));
  assert.deepEqual(groups.map((g) => [g.kind, g.projects.map((p) => p.id)]), [["store", [a, b]], ["ai", [b]]]);
  // 「作業が途中で止まった」には入れない
  assert.ok(!waitingItems().some((w) => w.kind === "stuck" && (w.projectId === a || w.projectId === b)));
  // 待っている案件は、じっくり案件の週の上限に数えない（「済み」にして作り始めた1件だけ数える）
  assert.equal(deepAllowance(), Math.max(0, before - 1));
});

test("人の作業待ち（PR #91 の2回目の ai-review の指摘）: 長く待ってから作り始めたものは、作った日ではなく「済み」にした日から週の上限に数える", () => {
  const before = deepAllowance();
  const old = add([{ kind: "asset", what: "効果音" }], { needs_done: 1 });
  db().prepare("UPDATE projects SET created_at = datetime('now', '-20 days'), needs_done_at = datetime('now') WHERE id = ?").run(old);
  assert.equal(deepAllowance(), Math.max(0, before - 1));
  db().prepare("UPDATE projects SET needs_done_at = datetime('now', '-8 days') WHERE id = ?").run(old);
  assert.equal(deepAllowance(), before);
});

test("人の作業待ち（PR #91 の ai-review の指摘）: まだない仕組みが要る案件は、まだ「済み」にできない（11/29 に全部使えるようにしたので、テストの中だけ外部の API をまだない仕組みにする）", () => {
  const api = NEED_KINDS.api as { ready: boolean };
  api.ready = false;
  try {
    const id = add([{ kind: "asset", what: "効果音" }, { kind: "api", what: "天気を読む" }]);
    assert.throws(() => markNeedsDone(id), /まだない仕組み（外部のAPI）が要るため/);
    assert.equal(getProject(id)!.needs_done, 0);
  } finally {
    api.ready = true;
  }
});

test("人の作業待ち: 外部の API が要る案件は、API の決まりを承認するまで「済み」にできない（docs/design-tool-limits.md の ②）", () => {
  assert.equal(NEED_KINDS.api.ready, true);
  const id = add([{ kind: "api", what: "天気を読む" }]);
  assert.throws(() => markNeedsDone(id), /外部の API の決まりを、まだ承認していません/);
  assert.equal(getProject(id)!.needs_done, 0);
});

test("人の作業待ち: 「済み」にすると、毎回承認の設定でもアイデアの承認を挟まずに作り始める。失敗したら人の作業待ちに戻す", async () => {
  const id = add([{ kind: "asset", what: "効果音を用意する" }]);
  db().prepare("UPDATE projects SET mode = 'manual' WHERE id = ?").run(id);
  assert.throws(() => markNeedsDone(add(null)), /人の作業待ちの案件ではありません/);
  // 作り始めると、設計書を書くAIを呼ぶ（テストではキーがないので失敗で終わる）。アイデアの承認は作らない
  const job = markNeedsDone(id);
  assert.equal(getProject(id)!.needs_done, 1);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'needs-done'").get(id));
  await assert.rejects(job);
  assert.equal(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'idea'").get(id), undefined);
  // 失敗したので、人の作業待ちに戻っている（もう一度「済み」にできる）
  assert.equal(getProject(id)!.needs_done, 0);
  assert.equal(getProject(id)!.needs_done_at, null);
  assert.ok(needsProjects().some((p) => p.id === id));
  // 失敗の詳しい内容は、来訪者に伏せられる種類で残す
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'needs-error'").get(id));
});

test("人の作業待ち（PR #91 の3回目の ai-review の指摘）: 「済み」にした要るものは、Claude Code への依頼文に入る", () => {
  const id = add([{ kind: "asset", what: "効果音を3つ", why: "当たりの手ざわり" }], { needs_done: 1 });
  const text = devRequestText(id, "## 一言で\n音が鳴る", null);
  assert.match(text, /## 人が用意したもの/);
  assert.match(text, /素材: 効果音を3つ（当たりの手ざわり）/);
  assert.match(text, /作る前に運営者に聞く/);
  // まだ「済み」でない・要るものがない案件には入れない
  assert.doesNotMatch(devRequestText(add([{ kind: "asset", what: "x" }]), "d", null), /人が用意したもの/);
  assert.doesNotMatch(devRequestText(add(null), "d", null), /人が用意したもの/);
});

test("人の作業待ち（12/3 に運営者が決めた）: 保存の場所・その場で AI・URLで呼び出せる記録だけが要る案件は、止めずに作り始める。API・素材・そのほかは今までどおり止める", async () => {
  assert.deepEqual(needsToWait([{ kind: "store", what: "s", why: "" }, { kind: "ai", what: "a", why: "" }, { kind: "record", what: "r", why: "" }]), []);
  assert.deepEqual(needsToWait([{ kind: "store", what: "s", why: "" }, { kind: "asset", what: "効果音", why: "" }]).map((n) => n.kind), ["asset"]);
  assert.deepEqual(needsToWait([{ kind: "api", what: "天気", why: "" }]).map((n) => n.kind), ["api"]);
  assert.deepEqual(needsToWait([{ kind: "other", what: "x", why: "" }]).map((n) => n.kind), ["other"]);

  // 保存の場所だけ: 済みにして作り始める（毎回承認のモードなので、ここではアイデアの承認に出て止まる。AI は呼ばない）
  const auto = add([{ kind: "store", what: "クリアタイムの匿名の保存", why: "順位を見せる" }]);
  db().prepare("UPDATE projects SET mode = 'manual' WHERE id = ?").run(auto);
  await startProject(auto);
  assert.equal(getProject(auto)!.needs_done, 1);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'needs-auto'").get(auto));
  assert.equal(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'needs-wait'").get(auto), undefined);
  assert.ok(db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'idea' AND status = 'pending'").get(auto));

  // 素材も要る: 今までどおり人の作業待ちで止める
  const wait = add([{ kind: "store", what: "s", why: "" }, { kind: "asset", what: "効果音", why: "" }]);
  await startProject(wait);
  assert.equal(getProject(wait)!.needs_done, 0);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'needs-wait'").get(wait));
});

test("人の作業待ち: 7日を超えたら1回だけ知らせる。要るものが今は止めずに作れる種類なら、「済み」ですぐ作り始めると書く（12/5 に運営者が決めた。#63 が17日止まっていた）", async () => {
  const { remindStaleNeeds } = await import("../src/lib/loop");
  const { NEEDS_REMIND_DAYS } = await import("../src/lib/needs");
  const old = (needs: unknown, days: number, demo = 0) => {
    const id = add(needs, { demo });
    db().prepare("UPDATE projects SET created_at = datetime('now', ?) WHERE id = ?").run(`-${days} days`, id);
    return id;
  };
  const reminds = (id: number) => db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'needs-remind'").all(id) as { message: string }[];
  const free = old([{ kind: "ai", what: "その場で答えるAI", why: "w" }, { kind: "store", what: "最短の説明", why: "w" }], NEEDS_REMIND_DAYS + 10);
  const asset = old([{ kind: "asset", what: "効果音", why: "w" }], NEEDS_REMIND_DAYS + 1);
  const young = old([{ kind: "asset", what: "絵", why: "w" }], NEEDS_REMIND_DAYS - 1);
  const demo = old([{ kind: "asset", what: "絵", why: "w" }], NEEDS_REMIND_DAYS + 3, 1);
  remindStaleNeeds();
  assert.equal(reminds(free).length, 1);
  assert.match(reminds(free)[0].message, /人の作業待ちが17日続いています（その場でAIを呼ぶ: その場で答えるAI \/ 保存の場所: 最短の説明）。要るものはどれも、今は止めずに作れる種類です/);
  assert.equal(reminds(asset).length, 1);
  assert.match(reminds(asset)[0].message, /用意できたら案件の画面で「済み」にしてください/);
  assert.equal(reminds(young).length, 0);
  assert.equal(reminds(demo).length, 0);
  // 2回目は知らせない
  remindStaleNeeds();
  assert.equal(reminds(free).length, 1);
  assert.equal(reminds(asset).length, 1);
  db().prepare("UPDATE projects SET stage = 'rejected' WHERE id IN (?, ?, ?, ?)").run(free, asset, young, demo);
});
