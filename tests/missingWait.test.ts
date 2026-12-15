import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { getProject, insertProject, resumeStuck, type Idea } from "../src/lib/loop";
import { MISSING_WAIT_SQL, missingHolds, missingLinksView, missingWaiting, needsHumanWork } from "../src/lib/missingWait";
import { addProposal, mergeSimilarOpen } from "../src/lib/voices";
import fs from "node:fs";
import { proposalNeedsHumanMerge } from "../src/lib/codeReview";
import { nextAutoAsk } from "../src/lib/autoAsk";

// 仕組み待ち（docs/design-idea-free.md の第3段）

const choice = { mode: "manual" as const, why: "設定", confidence: null };
const camera = { what: "カメラで撮った写真を AI に見せる", why: "自分の部屋で遊べるので見せたくなる", how: "ページでカメラを開き、公開サイトのサーバーが AI に送る", human: "なし" };
const mail = { what: "毎朝メールを送る", why: "また来たくなる", how: "メールを送るサービスとつなぐ", human: "メールを送るサービスの契約と鍵" };
const idea = (title: string, missing: unknown[]) => ({ title, target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", aim: "spread", deep: "作り込む", missing }) as unknown as Idea;

test("人の作業が要るかは、「なし」などのときだけ要らない", () => {
  assert.equal(needsHumanWork(camera), false);
  assert.equal(needsHumanWork({ ...camera, human: "不要。" }), false);
  assert.equal(needsHumanWork(mail), true);
  // 「なし」のあとに説明が続いても、なしと読む（案件 #81 で AI が書いた形）
  assert.equal(needsHumanWork({ human: "なし（サーバーの窓口と保存期間の決まりを作る作業だけ）" }), false);
  assert.equal(needsHumanWork({ human: "なし。コードの変更だけで済む" }), false);
  assert.equal(needsHumanWork({ human: "特になし、ルーティンが作れる" }), false);
  // 説明に人の作業らしい言葉があれば、人の作業が要るとみなす。「なし」で始まらない書き方も要る
  assert.equal(needsHumanWork({ human: "なし（ただし外部サービスの契約と鍵が要る）" }), true);
  assert.equal(needsHumanWork({ human: "ないけれど、審査が要るかもしれない" }), true);
  assert.equal(needsHumanWork({ human: "なしで済むかは不明" }), true);
  assert.equal(needsHumanWork({ human: "Supabase に表を足す" }), true);
  // 「ただし」や、運営者の手の作業が書いてあるものも、運営者に回す（PR #265 の ai-review の指摘）
  assert.equal(needsHumanWork({ human: "なし。ただし運営者が管理画面で設定を変更する" }), true);
  assert.equal(needsHumanWork({ human: "なし（マージのあと Supabase で SQL を流す）" }), true);
  assert.equal(needsHumanWork({ human: "なし（Railway の変数を1つ足す）" }), true);
});

test("実験枠の案で足りない仕組みがあれば、仕組み待ちにし、提案箱に入れて人の承認が要る印を付ける", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  const id = insertProject(idea("写真を見せる遊び", [camera, mail]), "", choice, "manual", "claude-opus-5-5", true);
  const p = getProject(id)!;
  assert.deepEqual(JSON.parse(p.missing!).map((m: { what: string }) => m.what), [camera.what, mail.what]);
  assert.equal(missingHolds(getProject(id)!), true);
  assert.equal(missingWaiting(), 1);
  const rows = db().prepare("SELECT id, title, source, target, human_merge FROM plan_requests ORDER BY id").all() as { id: number; title: string; source: string; target: string; human_merge: number }[];
  assert.deepEqual(rows.map((r) => [r.title, r.source, r.target, r.human_merge]), [
    [`足りない仕組み: ${camera.what}`, "missing", "system", 1],
    [`足りない仕組みの用意: ${mail.what}`, "missing", "human", 1], // 人の作業が要るものは、運営者への頼み（作る提案と題を分ける。第4段）
  ]);
  for (const r of rows) assert.equal(proposalNeedsHumanMerge(r.id), true);
  assert.deepEqual(missingLinksView(id).map((l) => [l.what, l.human, l.proposalId, l.proposalStatus]), [[camera.what, false, rows[0].id, "open"], [mail.what, true, rows[1].id, "open"]]);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'missing-wait'").get(id));
  // 同じ仕組みが要る次の案件は、開いている提案につなぐ（新しく入れない）
  const id2 = insertProject(idea("写真で占う", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests").get() as { n: number }).n, 2);
  assert.equal(missingLinksView(id2)[0].proposalId, rows[0].id);
  assert.equal(missingWaiting(), 2);
  // 止まった案件の一覧から外す条件に当たる
  assert.equal((db().prepare(`SELECT COUNT(*) AS n FROM projects p WHERE ${MISSING_WAIT_SQL}`).get() as { n: number }).n, 2);
});

test("ふつうの枠の案・足りない仕組みの形が正しくない案は、仕組み待ちにしない", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  const normal = insertProject(idea("ふつうの枠", [camera]), "", choice, "manual", "claude-opus-5-5", false);
  assert.equal(getProject(normal)!.missing, null);
  const broken = insertProject(idea("書きかけ", [{ what: "ログイン" }]), "", choice, "manual", "claude-opus-5-5", true);
  assert.equal(getProject(broken)!.missing, null);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests").get() as { n: number }).n, 0);
});

test("足りない仕組みの提案は、運営者が書いた提案と同じく1時間待ってから自動で頼む（人の作業が要るものは頼まない）", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests; DELETE FROM events");
  saveSettings({ autoAskReview: true });
  insertProject(idea("写真を見せる遊び", [mail, camera]), "", choice, "manual", "claude-opus-5-5", true);
  assert.equal(nextAutoAsk(), null); // 入ってすぐは頼まない
  db().prepare("UPDATE plan_requests SET created_at = datetime('now', '-2 hours')").run();
  const next = nextAutoAsk();
  assert.equal(next?.row.title, `足りない仕組み: ${camera.what}`); // 人の作業が要るメールは target human なので頼まない
  assert.match(next!.why, /足りない仕組みの提案/);
});

test("仕組み待ちの案件は、案件の画面の「作り直す」（startProject を通らない入口）からも作り始めない", async () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  const id = insertProject(idea("写真を見せる遊び", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  await assert.rejects(resumeStuck(id), /仕組み待ち/);
  assert.equal(getProject(id)!.stage, "idea");
  assert.equal(getProject(id)!.lp, null);
});

test("提案箱とのつながりが書けていない仕組み待ちの案件も、作り始めない（PR #259 の ai-review の指摘）", async () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  const id = insertProject(idea("つながりの切れた案", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  db().prepare("DELETE FROM missing_links WHERE project_id = ?").run(id); // 保存の途中で止まったときと同じ形
  assert.equal(missingHolds(getProject(id)!), true);
  await assert.rejects(resumeStuck(id), /仕組み待ち/);
  assert.equal((db().prepare(`SELECT COUNT(*) AS n FROM projects p WHERE p.id = ? AND ${MISSING_WAIT_SQL}`).get(id) as { n: number }).n, 1);
  assert.equal(missingWaiting() >= 1, true);
});

test("人の承認が要る印のない足りない仕組みの提案は、自動で頼まない（PR #259 の ai-review の指摘）", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests; DELETE FROM events");
  saveSettings({ autoAskReview: true });
  addProposal({ title: "足りない仕組み: 印のない提案", target: "system", source: "missing", scene: "アイデアの実験枠", exact: true, how: "h", why: "w" });
  db().prepare("UPDATE plan_requests SET created_at = datetime('now', '-2 hours')").run();
  assert.equal(nextAutoAsk(), null);
  db().prepare("UPDATE plan_requests SET human_merge = 1").run();
  assert.equal(nextAutoAsk()?.row.title, "足りない仕組み: 印のない提案");
});

test("似た提案のまとめは、足りない仕組みの提案と印のある提案を消さない", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  insertProject(idea("写真を見せる遊び", [camera]), "", choice, "manual", "claude-opus-5-5", true);
  const missingId = (db().prepare("SELECT id FROM plan_requests WHERE source = 'missing'").get() as { id: number }).id;
  // 同じ趣旨のほかの出どころの提案（古い・点が高いので、まとめるなら、こちらが残る）
  const other = Number(db().prepare("INSERT INTO plan_requests (title, how, why, source, target, score, scene, created_at) VALUES (?, ?, ?, 'meeting', 'system', 90, '会議', datetime('now', '-3 days'))")
    .run(`足りない仕組み: ${camera.what}`, db().prepare("SELECT how FROM plan_requests WHERE id = ?").pluck().get(missingId), "w").lastInsertRowid);
  mergeSimilarOpen(true);
  assert.ok(db().prepare("SELECT 1 FROM plan_requests WHERE id = ?").get(missingId));
  assert.ok(db().prepare("SELECT 1 FROM plan_requests WHERE id = ?").get(other));
});

test("仕組み待ちの案も、「広がる」の残り枠を確かめてから使う（PR #259 の ai-review の指摘）", () => {
  const loop = fs.readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  const branch = loop.slice(loop.indexOf("if (missingDeclared(c.idea.missing"), loop.indexOf("// 「広がる」は今回案件にしてよい件数まで"));
  // 残り枠の確かめ（spreadOver）のあとに使う（takeSpread）。落ちてきた当たりのシリーズは、残り枠とは別に通す（hitSeries.ts。12/15 に運営者が決めた）
  assert.ok(branch.indexOf("spreadOver(c)") > 0 && branch.indexOf("spreadOver(c)") < branch.indexOf("takeSpread(c)"));
});

test("印を付けられなかった提案は、入れたばかりなら提案箱から消し、案件とつながない（PR #259 の ai-review の指摘）", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  db().exec("CREATE TEMP TRIGGER no_mark BEFORE UPDATE OF human_merge ON plan_requests BEGIN SELECT RAISE(IGNORE); END");
  try {
    const id = insertProject(idea("印の付かない案", [camera]), "", choice, "manual", "claude-opus-5-5", true);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests").get() as { n: number }).n, 0);
    assert.deepEqual(missingLinksView(id).map((l) => l.proposalId), [null]);
    assert.equal(missingHolds(getProject(id)!), true); // 作り始めない
  } finally { db().exec("DROP TRIGGER no_mark"); }
});
