import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { EXPLORE_MANUAL, exploreDone, exploreMissingDone, exploreMissingPlan, exploreStats, missingDeclared, missingOf, normalizeIdeaMissing } from "../src/lib/explore";
import { EXPLORE_FREE_RULE, getProject, reviveIdea } from "../src/lib/loop";
import { missingHolds } from "../src/lib/missingWait";

// 実験枠を枠なしにする第2段（docs/design-idea-free.md）

const cand = (explore: number, payload: Record<string, unknown>, o: { practice?: number; ago?: string } = {}) =>
  Number(db().prepare("INSERT INTO idea_candidates (at, batch_id, label, author_model, title, payload, practice, explore) VALUES (datetime('now', ?), 'b', 'A', 'claude-opus-5-5', ?, ?, ?, ?)")
    .run(o.ago ?? "-1 hours", String(payload.title ?? "案"), JSON.stringify(payload), o.practice ?? 0, explore).lastInsertRowid);
const miss = [{ what: "カメラで撮った写真を AI に見せる", why: "自分の部屋で遊べるので見せたくなる", how: "ページでカメラを開き、公開サイトのサーバーが AI に送る", human: "なし" }];

test("足りない仕組みの形: 何が要るか・なぜ・どう作るかがそろったものだけ、3つまで。人の作業がなければ「なし」", () => {
  assert.deepEqual(missingOf(miss), miss);
  assert.deepEqual(missingOf([{ what: " メール ", why: "毎朝来る", how: "送る仕組み" }]), [{ what: "メール", why: "毎朝来る", how: "送る仕組み", human: "なし" }]);
  for (const bad of [null, "x", [{}], [{ what: "a", why: "b" }], [{ what: "", why: "b", how: "c" }], [1]]) assert.deepEqual(missingOf(bad), [], JSON.stringify(bad));
  assert.equal(missingOf(Array.from({ length: 5 }, () => miss[0])).length, 3);
});

test("実験枠の半分: 直近7日の中身で数え、1件ごとに少ないほうを頼む（同じなら今ない仕組みを使う案）", () => {
  assert.deepEqual(exploreMissingPlan(1, { withMissing: 0, without: 0 }), [true]);
  assert.deepEqual(exploreMissingPlan(2, { withMissing: 0, without: 0 }), [true, false]);
  // 偏っていたら、2件とも少ないほうを頼む（交互にしない。PR #256 の ai-review の指摘）
  assert.deepEqual(exploreMissingPlan(2, { withMissing: 3, without: 1 }), [false, false]);
  assert.deepEqual(exploreMissingPlan(3, { withMissing: 1, without: 3 }), [true, true, true]);
  assert.deepEqual(exploreMissingPlan(0), []);
  // 数えるのは、頼んだ区分ではなく、案の中身（missing が1件以上あるか）。見るだけ・古い・ふつうの枠の案は数えない
  db().exec("DELETE FROM idea_candidates");
  cand(1, { title: "a", missing: miss });
  cand(1, { title: "b", missing: [] }); // 今ない仕組みを頼んだが、書かなかった案
  cand(EXPLORE_MANUAL, { title: "c", missing: miss }); // 手で出した実験枠の案も、実験枠の中の割合には数える
  cand(1, { title: "d", missing: miss }, { practice: 1 });
  cand(1, { title: "e", missing: miss }, { ago: "-8 days" });
  cand(0, { title: "f", missing: miss });
  assert.deepEqual(exploreMissingDone(), { withMissing: 2, without: 1 });
});

test("手で出した実験枠の案は、自動の1割の数え方に入れない。成績では実験枠として数える", () => {
  db().exec("DELETE FROM idea_candidates");
  cand(0, { title: "ふつう1" });
  cand(0, { title: "ふつう2" });
  cand(1, { title: "自動の実験枠" });
  cand(EXPLORE_MANUAL, { title: "手の実験枠1" });
  cand(EXPLORE_MANUAL, { title: "手の実験枠2" });
  assert.deepEqual(exploreDone(), { ideas: 3, explore: 1 });
  assert.equal(exploreStats().explore.ideas, 3);
  assert.equal(exploreStats().normal.ideas, 2);
});

test("今ない仕組みが要る案を人が案件にすると、実験枠の案なら仕組み待ちの案件になり、ふつうの枠の案なら断る（敗者復活でも。仕組み待ちが入ったので、11/30 から）", async () => {
  db().exec("DELETE FROM idea_candidates; DELETE FROM missing_links");
  const idea = { title: "写真を見せる遊び", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread", missing: miss };
  const normal = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(cand(0, idea)).lastInsertRowid);
  await assert.rejects(reviveIdea(normal), /今ない仕組みが要りますが/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM projects WHERE title = '写真を見せる遊び'").get() as { n: number }).n, 0);
  const req = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(cand(1, idea)).lastInsertRowid);
  const id = await reviveIdea(req);
  assert.ok(getProject(id)!.missing);
  assert.equal(missingHolds(getProject(id)!), true); // 作り始めない
  await new Promise((r) => setTimeout(r, 50));
});

test("指示と採点: 実験枠だけ仕組みの枠を外し、「本当に作れるか」では採点しない", () => {
  assert.match(EXPLORE_FREE_RULE, /今の仕組みにないもの/);
  assert.match(EXPLORE_FREE_RULE, /missing に書く/);
  const loop = fs.readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.doesNotMatch(loop, /tool なら本当に作れるか|tool なら、本当に作れるか/);
  assert.match(loop, /今ある仕組みで作れるかでは減点しない/);
  assert.match(loop, /今ない仕組みが要ること自体では減点しない/);
  // 足りない仕組みのある案は、案件にしないで候補として残す（acceptOne）
  assert.match(loop, /kind: "missing-skipped"|"missing-skipped"/);
});

test("書きかけの足りない仕組みも、書いてあれば案件にしない・敗者復活にしない（PR #258 の ai-review の指摘）", async () => {
  for (const v of [[{ what: "ログイン", why: "続きから遊ぶ" }], [{ what: "ログイン" }], ["ログインが要る"], [{ how: "x" }]]) {
    assert.equal(missingDeclared(v), true, JSON.stringify(v));
    assert.equal(missingOf(v).length, 0); // 形としては正しくないが
  }
  for (const v of [undefined, null, [], "", [{}], [{ what: " " }], {}, [[], {}], [{ what: [] }]]) assert.equal(missingDeclared(v), false, JSON.stringify(v));
  // 入れ子・数など、文字でない書き方も、書いてあるとみなす（PR #258 の ai-review の指摘）
  for (const v of [[{ what: ["ログイン"] }], [{ what: { name: "ログイン" } }], [1], { what: "ログイン" }, "ログイン", 0, true]) assert.equal(missingDeclared(v), true, JSON.stringify(v));
  assert.equal(missingDeclared(undefined, true), true);
  db().exec("DELETE FROM idea_candidates");
  const idea = { title: "ログインして続きから遊ぶ", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "return", missing: [{ what: "ログイン", why: "続きから遊ぶ" }] };
  const req = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(cand(1, idea)).lastInsertRowid);
  await assert.rejects(reviveIdea(req), /今ない仕組みが要りますが/);
});

test("手で出した実験枠の案を敗者復活させても、実験枠の案件として数える（PR #258 の ai-review の指摘）", async () => {
  db().exec("DELETE FROM idea_candidates");
  const idea = { title: "手で出した実験枠の案", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread" };
  const req = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(cand(EXPLORE_MANUAL, idea)).lastInsertRowid);
  const id = await reviveIdea(req);
  assert.equal(getProject(id)!.explore, 1);
  await new Promise((r) => setTimeout(r, 50)); // 作り始め（裏で失敗する）を待つ
});

test("答えの見本の missing の欄は、実験枠のときだけ見せる（PR #258 の ai-review の指摘）", () => {
  const loop = fs.readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /\$\{explore \? `"missing":\[\{"what":/);
  assert.doesNotMatch(loop, /（実験枠の案で、今ない仕組みが要るときだけ。ふつうは書かない）/);
});

test("保存する前に足りない仕組みを整え、何か書いてあったかを印で残す（PR #258 の ai-review の指摘）", async () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ ...miss[0], what: `仕組み${i}` }));
  const n = normalizeIdeaMissing({ title: "t", missing: [...many, { what: "書きかけ" }] });
  assert.equal((n.missing as unknown[]).length, 3);
  assert.equal(n.missing_declared, true);
  // 形が正しいものが1つもなくても、印は残る
  const broken = normalizeIdeaMissing({ title: "t", missing: [{ what: ["ログイン"] }] });
  assert.deepEqual(broken.missing, []);
  assert.equal(broken.missing_declared, true);
  assert.equal(missingDeclared(broken.missing, broken.missing_declared), true);
  // 何も書いていなければ、欄ごと外す
  const empty: { title: string; missing?: unknown } = { title: "t", missing: [] };
  const none: { title: string; missing?: unknown } = { title: "t" };
  assert.deepEqual(normalizeIdeaMissing(empty), { title: "t" });
  assert.deepEqual(normalizeIdeaMissing(none), { title: "t" });
  // 印だけが残った案も、敗者復活で案件にしない
  db().exec("DELETE FROM idea_candidates");
  const idea = { ...broken, title: "印だけの案", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread" };
  const req = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, ref_id) VALUES ('敗者復活', 'h', 'w', 'revival', 'human', ?)").run(cand(1, idea)).lastInsertRowid);
  await assert.rejects(reviveIdea(req), /今ない仕組みが要りますが/);
});
