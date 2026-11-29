import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { getProject, insertProject, resumeStuck, type Idea } from "../src/lib/loop";
import { MISSING_WAIT_SQL, missingLinksView, missingPending, missingWaiting, needsHumanWork } from "../src/lib/missingWait";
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
});

test("実験枠の案で足りない仕組みがあれば、仕組み待ちにし、提案箱に入れて人の承認が要る印を付ける", () => {
  db().exec("DELETE FROM missing_links; DELETE FROM plan_requests");
  const id = insertProject(idea("写真を見せる遊び", [camera, mail]), "", choice, "manual", "claude-opus-5-5", true);
  const p = getProject(id)!;
  assert.deepEqual(JSON.parse(p.missing!).map((m: { what: string }) => m.what), [camera.what, mail.what]);
  assert.equal(missingPending(id), true);
  assert.equal(missingWaiting(), 1);
  const rows = db().prepare("SELECT id, title, source, target, human_merge FROM plan_requests ORDER BY id").all() as { id: number; title: string; source: string; target: string; human_merge: number }[];
  assert.deepEqual(rows.map((r) => [r.title, r.source, r.target, r.human_merge]), [
    [`足りない仕組み: ${camera.what}`, "missing", "system", 1],
    [`足りない仕組み: ${mail.what}`, "missing", "human", 1], // 人の作業が要るものは、運営者への頼み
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
