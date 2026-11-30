import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { db } from "../src/lib/db";
import { getProject, insertProject, type Idea } from "../src/lib/loop";
import { advanceMissing, markMissingWorkDone, missingBuildTitle, missingHolds, missingLinksView, missingPrepTitle, missingTitle, missingWaitersByProposal, readMissingPr } from "../src/lib/missingWait";
import { NEEDS_WAIT_SQL, needsOf } from "../src/lib/needs";
import { mergeSimilarOpen } from "../src/lib/voices";

// 仕組み待ちの第4段（docs/design-idea-free.md）: 仕組みができたら人の作業待ちに移す・14日で見送る

const choice = { mode: "manual" as const, why: "設定", confidence: null };
const camera = { what: "カメラで撮った写真を AI に見せる", why: "自分の部屋で遊べるので見せたくなる", how: "ページでカメラを開き、公開サイトのサーバーが AI に送る", human: "なし" };
const mail = { what: "毎朝メールを送る", why: "また来たくなる", how: "メールを送るサービスとつなぐ", human: "メールを送るサービスの契約と鍵" };
const idea = (title: string, missing: unknown[]) => ({ title, target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread", deep: "作り込む", missing }) as unknown as Idea;
const reset = () => db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
// GitHub の PR を返すふり（番号ごとの説明文）
const github = (bodies: Record<number, string>, calls: string[] = []) => async (url: string) => {
  calls.push(url);
  const n = Number(url.split("/").pop());
  return bodies[n] === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify({ number: n, body: bodies[n] }), { status: 200 });
};
const merge = (proposalId: number, pr: number) => db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now', '-2 hours'), ai_fix_pr = ?, ai_fix_pr_state = 'merged', status = 'done', decided_at = datetime('now') WHERE id = ?").run(pr, proposalId);

test("PR の説明文から、要るものの種類と、マージのあとの運営者の作業を読む", () => {
  assert.deepEqual(readMissingPr("## 何を\nx\n\n要るものの種類: camera\n"), { kind: "camera", work: false });
  assert.deepEqual(readMissingPr("要るものの種類：`camera`"), { kind: "camera", work: false });
  assert.deepEqual(readMissingPr("要るものの種類: なし"), { kind: "", work: false });
  assert.deepEqual(readMissingPr(null), { kind: "", work: false });
  assert.deepEqual(readMissingPr("要るものの種類: camera\n\n## マージのあとに運営者の作業が要ること\n- Supabase で SQL を流す\n\n## 確かめたこと\n- x"), { kind: "camera", work: true });
  assert.deepEqual(readMissingPr("## マージのあとに運営者の作業が要ること\nなし\n\n## 確かめたこと\n- x"), { kind: "", work: false });
  assert.deepEqual(readMissingPr("## マージのあとに運営者の作業が要ること\n- なし。\n"), { kind: "", work: false });
  // 作業の節の「なし」のすぐあとに種類の行を書いても、作業ありとしない（PR #261 の ai-review の指摘）
  assert.deepEqual(readMissingPr("## マージのあとに運営者の作業が要ること\nなし\n\n要るものの種類: store\n"), { kind: "store", work: false });
});

test("運営者が用意して、仕組みの PR がマージされ、作業も終えたら、足りない仕組みを要るものに置き換えて人の作業待ちに移す", async () => {
  reset();
  const id = insertProject(idea("写真とメールの遊び", [camera, mail]), "", choice, "manual", "claude-opus-5-5", true);
  // 人の作業が要るものは、運営者への頼み（題を分ける）
  const prep = db().prepare("SELECT id, target, title FROM plan_requests WHERE title = ?").get(missingPrepTitle(mail)) as { id: number; target: string };
  assert.equal(prep.target, "human");
  const cam = (db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id;
  // 運営者が「やった」にすると、作る提案を入れてつなぎ直す（印も付ける）
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now') WHERE id = ?").run(prep.id);
  await advanceMissing(github({}), true);
  const build = db().prepare("SELECT id, target, human_merge, source FROM plan_requests WHERE title = ?").get(missingTitle(mail)) as { id: number; target: string; human_merge: number; source: string };
  assert.deepEqual([build.target, build.human_merge, build.source], ["system", 1, "missing"]);
  assert.deepEqual(missingLinksView(id).map((l) => [l.proposalId, l.prepared]), [[cam, false], [build.id, true]]);
  assert.deepEqual(missingWaitersByProposal().get(build.id), [{ id, title: "写真とメールの遊び" }]);
  // 2つの PR がマージされる。カメラのほうは、マージのあとに運営者の作業が要る
  merge(cam, 301);
  merge(build.id, 302);
  const calls: string[] = [];
  await advanceMissing(github({ 301: "要るものの種類: store\n\n## マージのあとに運営者の作業が要ること\n- Supabase で SQL を流す", 302: "要るものの種類: other" }, calls), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(missingLinksView(id).map((l) => [l.pr, l.work, l.done]), [[301, true, false], [302, false, true]]);
  assert.equal(missingHolds(getProject(id)!), true); // 作業が終わるまで待つ
  assert.equal(getProject(id)!.missing_done_at, null);
  // もう一度回しても、読んだ PR は読み直さない
  await advanceMissing(github({}, calls), true);
  assert.equal(calls.length, 2);
  // 運営者が「作業を終えた」にすると、全部できたので、人の作業待ちに移す
  assert.throws(() => markMissingWorkDone(id, 1), /作業を待っている/);
  markMissingWorkDone(id, 0);
  const p = getProject(id)!;
  assert.equal(missingHolds(p), false);
  assert.ok(p.missing_done_at);
  assert.deepEqual(needsOf(JSON.parse(p.needs!)).map((n) => [n.kind, n.what]), [["store", `${camera.what}（PR #301 で足した仕組み）`], ["other", `${mail.what}（PR #302 で足した仕組み）`]]);
  assert.ok(db().prepare(`SELECT 1 FROM projects p WHERE p.id = ? AND ${NEEDS_WAIT_SQL}`).get(id));
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'missing-ready'").get(id));
});

test("PR に書いた種類が今の版にないときは、新しい版が出るのを1日待ってから「そのほか」にする。書いていなければ「そのほか」", async () => {
  reset();
  const id = insertProject(idea("新しい種類", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  const cam = (db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id;
  merge(cam, 401);
  await advanceMissing(github({ 401: "要るものの種類: camera" }), true);
  assert.deepEqual(missingLinksView(id).map((l) => [l.pr, l.done]), [[401, false]]);
  db().prepare("UPDATE missing_links SET merged_seen_at = datetime('now', '-2 days')").run();
  await advanceMissing(github({}), true);
  assert.equal(needsOf(JSON.parse(getProject(id)!.needs!))[0].kind, "other");
  // 種類を書いていない PR
  reset();
  const id2 = insertProject(idea("書いていない", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 402);
  await advanceMissing(github({ 402: "直した" }), true);
  assert.equal(needsOf(JSON.parse(getProject(id2)!.needs!))[0].kind, "other");
});

test("PR を読めなくても止まらず、次の回に読む", async () => {
  reset();
  const id = insertProject(idea("読めない", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 501);
  await advanceMissing(github({}), true); // 404
  assert.equal(missingLinksView(id)[0].pr, null);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE kind = 'missing-sync-error'").get());
  await advanceMissing(github({ 501: "要るものの種類: store" }), true);
  assert.equal(missingLinksView(id)[0].done, true);
});

test("仕組みが全部できないまま14日たった案件は見送る。数え始めは、第4段が入って最初に見たとき", async () => {
  reset();
  const id = insertProject(idea("待ちきれない", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  const old = insertProject(idea("第4段の前から", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("UPDATE projects SET missing_since = NULL WHERE id = ?").run(old);
  db().prepare("UPDATE projects SET created_at = datetime('now', '-30 days') WHERE id = ?").run(old);
  db().prepare("UPDATE projects SET missing_since = datetime('now', '-15 days') WHERE id = ?").run(id);
  await advanceMissing(github({}), true);
  assert.equal(getProject(id)!.stage, "rejected");
  assert.equal(getProject(old)!.stage, "idea"); // 作られたのは30日前でも、数え始めたのは今
  assert.ok(getProject(old)!.missing_since);
});

test("似た提案のまとめは、人の承認が要る印のある提案を消さない（出どころが missing でなくても）", () => {
  reset();
  const how = "提案箱の一覧に、待っている案件の番号と題を並べて出す";
  const marked = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, score, scene, human_merge) VALUES (?, ?, 'w', 'meeting', 'system', 1, '会議', 1)").run("提案箱に待っている案件を出す", how).lastInsertRowid);
  const other = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, score, scene, created_at) VALUES (?, ?, 'w', 'meeting', 'system', 9, '会議', datetime('now', '-3 days'))").run("提案箱に待っている案件を出す", how).lastInsertRowid);
  mergeSimilarOpen(true);
  assert.ok(db().prepare("SELECT 1 FROM plan_requests WHERE id = ?").get(marked));
  assert.ok(db().prepare("SELECT 1 FROM plan_requests WHERE id = ?").get(other));
});

test("仕組み待ちの案にも、じっくり案件の直近7日の上限を、枠を使う前に当てる（PR #259 の ai-review の指摘）", () => {
  const loop = fs.readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  const branch = loop.slice(loop.indexOf("if (missingDeclared(c.idea.missing"), loop.indexOf("// 「広がる」は今回案件にしてよい件数まで"));
  assert.ok(branch.indexOf("deepLeft <= 0") > 0 && branch.indexOf("deepLeft <= 0") < branch.indexOf("deepLeft--"));
});

test("読めない PR があっても、同じ回のほかの PR は読む（PR #261 の ai-review の指摘）", async () => {
  reset();
  const a = insertProject(idea("読めない PR を待つ", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  const b = insertProject(idea("読める PR を待つ", [mail]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("UPDATE plan_requests SET target = 'system' WHERE title = ?").run(missingPrepTitle(mail)); // 用意済みで作る提案になったものと同じ形
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 601);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingPrepTitle(mail)) as { id: number }).id, 602);
  await advanceMissing(github({ 602: "要るものの種類: store" }), true); // 601 は 404
  assert.equal(missingLinksView(a)[0].pr, null);
  assert.equal(missingLinksView(b)[0].done, true);
  assert.ok(getProject(b)!.missing_done_at);
});

test("第3段の運営者への頼み（作る提案と同じ題）を「やった」にしても、作る提案を別の題で入れてつなぐ。入れられなければ、次の回に入れ直す（PR #261 の ai-review の指摘）", async () => {
  reset();
  db().exec("DELETE FROM events WHERE kind = 'missing-prepared-error'");
  const id = insertProject(idea("第3段の頼み", [mail]), "", choice, "manual", "claude-opus-5-5", true);
  const prep = (db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingPrepTitle(mail)) as { id: number }).id;
  db().prepare("UPDATE plan_requests SET title = ?, status = 'done', decided_at = datetime('now') WHERE id = ?").run(missingTitle(mail), prep); // 第3段の題
  // 作る提案の題が、最近見送られている（入れられない）
  const blocked = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status, decided_at) VALUES (?, 'h', 'w', 'missing', 'system', 'declined', datetime('now'))").run(missingBuildTitle(mail)).lastInsertRowid);
  await advanceMissing(github({}), true);
  await advanceMissing(github({}), true);
  assert.deepEqual(missingLinksView(id).map((l) => [l.proposalId, l.prepared, l.prepareError]), [[prep, false, true]]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'missing-prepared-error'").get() as { n: number }).n, 1); // 記録は1回だけ
  // 見送りが消えると、次の回に入れ直してつなぐ
  db().prepare("DELETE FROM plan_requests WHERE id = ?").run(blocked);
  await advanceMissing(github({}), true);
  const build = db().prepare("SELECT id, target, human_merge FROM plan_requests WHERE title = ?").get(missingBuildTitle(mail)) as { id: number; target: string; human_merge: number };
  assert.deepEqual([build.target, build.human_merge], ["system", 1]);
  assert.deepEqual(missingLinksView(id).map((l) => [l.proposalId, l.prepared, l.prepareError]), [[build.id, true, false]]);
});

test("14日を過ぎた・見送った案件では「作業を終えた」を受け付けず、見回りも見送りを先にする（PR #261 の ai-review の指摘）", async () => {
  reset();
  const late = insertProject(idea("期限すぎ", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 701);
  await advanceMissing(github({ 701: "要るものの種類: store\n\n## マージのあとに運営者の作業が要ること\n- SQL を流す" }), true);
  db().prepare("UPDATE projects SET missing_since = datetime('now', '-15 days') WHERE id = ?").run(late);
  assert.throws(() => markMissingWorkDone(late, 0), /期限/);
  assert.equal(getProject(late)!.missing_done_at, null);
  await advanceMissing(github({}), true);
  assert.equal(getProject(late)!.stage, "rejected");
  assert.throws(() => markMissingWorkDone(late, 0), /期限|仕組み待ちの案件ではない/);
  // 最後の仕組みがそろったのが期限の後なら、人の作業待ちに移さずに見送る
  reset();
  const edge = insertProject(idea("ぎりぎり", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 702);
  db().prepare("UPDATE projects SET missing_since = datetime('now', '-15 days') WHERE id = ?").run(edge);
  await advanceMissing(github({ 702: "要るものの種類: store" }), true);
  assert.equal(getProject(edge)!.stage, "rejected");
  assert.equal(getProject(edge)!.missing_done_at, null);
});

test("期限を過ぎた案件は、別の案件の「作業を終えた」や、見回りの途中で期限をまたいでも、人の作業待ちに移さない（PR #261 の ai-review の指摘）", async () => {
  reset();
  const a = insertProject(idea("期限すぎ（まだ見送られていない）", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  const b = insertProject(idea("期限の内", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 801);
  await advanceMissing(github({ 801: "要るものの種類: store\n\n## マージのあとに運営者の作業が要ること\n- SQL を流す" }), true);
  // a の作業も終えたことにして、期限を過ぎた状態にする（次の見回りまでは、見送られずに残っている）
  db().prepare("UPDATE missing_links SET work = 0 WHERE project_id = ?").run(a);
  db().prepare("UPDATE projects SET missing_since = datetime('now', '-15 days') WHERE id = ?").run(a);
  markMissingWorkDone(b, 0);
  assert.ok(getProject(b)!.missing_done_at);
  assert.equal(getProject(a)!.missing_done_at, null);
  assert.equal(missingLinksView(a)[0].done, false);
  // GitHub を読んでいる間に期限をまたいだ案件も、その回に移さない
  reset();
  const c = insertProject(idea("読んでいる間に期限", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 802);
  await advanceMissing(async () => {
    db().prepare("UPDATE projects SET missing_since = datetime('now', '-15 days') WHERE id = ?").run(c);
    return new Response(JSON.stringify({ body: "要るものの種類: store" }), { status: 200 });
  }, true);
  assert.equal(getProject(c)!.missing_done_at, null);
  await advanceMissing(github({}), true);
  assert.equal(getProject(c)!.stage, "rejected");
});

test("見送った案件のつながりでは、作る提案を入れず、PR も読まない（PR #261 の ai-review の指摘）", async () => {
  reset();
  const id = insertProject(idea("見送った", [camera, mail]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("UPDATE projects SET stage = 'rejected' WHERE id = ?").run(id);
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now') WHERE title = ?").run(missingPrepTitle(mail));
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 901);
  const calls: string[] = [];
  await advanceMissing(github({ 901: "要るものの種類: store" }, calls), true);
  assert.equal(calls.length, 0);
  assert.equal(db().prepare("SELECT 1 FROM plan_requests WHERE title = ?").get(missingTitle(mail)), undefined);
  assert.deepEqual(missingLinksView(id).map((l) => [l.pr, l.prepared]), [[null, false], [null, false]]);
});

test("第3段の題と第4段の題の作る提案は、開いていれば同じ仕組みとしてつなぐ（PR #261 の ai-review の指摘）", async () => {
  reset();
  // 第3段の頼み（作る提案と同じ題）を「やった」にして、「足りない仕組みを作る:」の提案ができる
  const old = insertProject(idea("第3段の頼み", [mail]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("UPDATE plan_requests SET title = ?, status = 'done', decided_at = datetime('now') WHERE title = ?").run(missingTitle(mail), missingPrepTitle(mail));
  await advanceMissing(github({}), true);
  const build = (db().prepare("SELECT id FROM plan_requests WHERE title = ? AND status = 'open'").get(missingBuildTitle(mail)) as { id: number }).id;
  assert.equal(missingLinksView(old)[0].proposalId, build);
  // 第4段の頼みを「やった」にしても、開いている「足りない仕組みを作る:」の提案につなぐ
  const next = insertProject(idea("第4段の頼み", [mail]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("UPDATE plan_requests SET status = 'done', decided_at = datetime('now') WHERE title = ? AND status = 'open'").run(missingPrepTitle(mail));
  await advanceMissing(github({}), true);
  assert.equal(missingLinksView(next)[0].proposalId, build);
  // 人の作業が要らない形で同じ仕組みが要る案件も、同じ提案につなぐ
  const plain = insertProject(idea("人の作業なしの同じ仕組み", [{ ...mail, human: "なし" }]), "", choice, "manual", "claude-opus-5-5", true);
  assert.equal(missingLinksView(plain)[0].proposalId, build);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE status = 'open' AND target = 'system'").get() as { n: number }).n, 1);
});

test("1日待って「そのほか」にした種類は保存し、あとでその種類の版が出ても変えない（PR #261 の ai-review の指摘）", async () => {
  reset();
  const id = insertProject(idea("知らない種類", [camera, { ...mail, human: "なし" }]), "", choice, "manual", "claude-opus-5-5", true);
  merge((db().prepare("SELECT id FROM plan_requests WHERE title = ?").get(missingTitle(camera)) as { id: number }).id, 1001);
  await advanceMissing(github({ 1001: "要るものの種類: camera" }), true);
  db().prepare("UPDATE missing_links SET merged_seen_at = datetime('now', '-2 days') WHERE project_id = ? AND idx = 0").run(id);
  await advanceMissing(github({}), true);
  assert.equal((db().prepare("SELECT need_kind FROM missing_links WHERE project_id = ? AND idx = 0").get(id) as { need_kind: string }).need_kind, "other");
});
