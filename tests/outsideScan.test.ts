import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { maybeOutsideScan, outsideScanRunning, runOutsideScan, type Call } from "../src/lib/outsideScan";
import { declineLowProvisional, unscoredProposals } from "../src/lib/provisionalScore";
import { nextAutoAsk } from "../src/lib/autoAsk";
import { scoringExisting } from "../src/lib/weekly";

// 週の外の調べもの（12/10 に運営者が決めた）: 日曜の夜に、宣伝のやり方と仕組みの改善を外で調べ、運営者宛ての提案を最大2件入れる

process.env.ANTHROPIC_API_KEY ??= "test-dummy";

const Q = { question: "問い", why: "なぜ", how: "どう" };
const draft = (title: string, what = "試すこと", measure = "来訪", stop = "2週で来訪0なら") => ({ proposal: { title, what, why: "根拠", cost: "無料", account: "要る（運営者が作る）", measure, stop } });
// 問いを立てる・案を書くAIの代わり。purpose で答えを変え、呼ばれた順を残す
const fakeCall = (calls: string[], proposals: Record<string, unknown>[]): Call => (async (o: { purpose: string; user: string; validate: (v: unknown) => boolean }) => {
  calls.push(o.purpose);
  const v = o.purpose.endsWith("（問い）") ? { promo: Q, system: Q } : proposals.shift();
  assert.ok(o.validate(v), `${o.purpose} の形`);
  return v;
}) as never;
// 調べもののAIの代わり。answered か unknown にする
const fakeRun = (status: "answered" | "unknown") => async (id: number) => {
  db().prepare("UPDATE research SET status = ?, summary = 's', findings = ?, done_at = datetime('now') WHERE id = ?")
    .run(status, JSON.stringify(status === "answered" ? [{ point: "p", url: "https://example.com/a", title: "t" }] : []), id);
};
const reset = () => db().exec("DELETE FROM plan_requests; DELETE FROM research; DELETE FROM events");

test("外の調べもの: 宣伝と仕組みを1つずつ調べ、運営者宛て（source outside）の提案を入れる。出典と、費用・アカウント・測り方・やめる基準を書く", async () => {
  reset();
  const calls: string[] = [];
  const out = await runOutsideScan({ call: fakeCall(calls, [draft("ゲームの投稿サイトに出す", "unityroom などの投稿サイトに、遊べるツールを1本ずつ載せて反応を見る"), draft("朝会の材料に外の例を足す", "毎朝の計画に、外で伸びた宣伝の手順の要約を3行だけ渡す", "計画が外の例を根拠に使った回数", "4週で使われなければ")]), run: fakeRun("answered") });
  assert.deepEqual(calls, ["週の外の調べもの（問い）", "週の外の調べもの（案）", "週の外の調べもの（案）"]);
  assert.ok(out?.promo && out?.system);
  const rows = db().prepare("SELECT * FROM plan_requests ORDER BY id").all() as { title: string; target: string; source: string; scene: string; how: string; why: string; ref_id: number }[];
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.target, r.source, r.scene]), [["human", "outside", "外の調べもの（宣伝）"], ["human", "outside", "外の調べもの（仕組み）"]]);
  assert.match(rows[0].how, /測り方: 来訪\nやめる: 2週で来訪0なら/);
  assert.match(rows[0].why, /費用: 無料 \/ アカウント・契約: 要る/);
  assert.match(rows[0].why, /出典: https:\/\/example\.com\/a/);
  const qs = db().prepare("SELECT question FROM research ORDER BY id").all() as { question: string }[];
  assert.deepEqual(qs.map((q) => q.question), ["問い（週の外の調べもの: 宣伝のやり方）", "問い（週の外の調べもの: 仕組みの改善）"]);
});

test("外の調べもの: 分からなかった調べものと、AIが「案なし」と答えたものは、提案箱に入れない", async () => {
  reset();
  const calls: string[] = [];
  await runOutsideScan({ call: fakeCall(calls, []), run: fakeRun("unknown") });
  assert.deepEqual(calls, ["週の外の調べもの（問い）"]);
  reset();
  await runOutsideScan({ call: fakeCall(calls, [{ proposal: null }, { proposal: null }]), run: fakeRun("answered") });
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests").get() as { n: number }).n, 0);
});

test("外の調べものの提案は、朝会の仮の採点・定例会議の採点・点による自動の見送りと依頼に入れない（通すかは運営者が決める）", async () => {
  reset();
  await runOutsideScan({ call: fakeCall([], [draft("ゲームの投稿サイトに出す"), { proposal: null }]), run: fakeRun("answered") });
  const id = (db().prepare("SELECT id FROM plan_requests WHERE source = 'outside'").get() as { id: number }).id;
  assert.ok(!scoringExisting().some((r) => r.id === id));
  assert.ok(!unscoredProposals().some((r) => r.id === id));
  db().prepare("UPDATE plan_requests SET score = 3, score_provisional = 1 WHERE id = ?").run(id);
  assert.equal(declineLowProvisional(), 0);
  db().prepare("UPDATE plan_requests SET score = 9, score_provisional = 0, created_at = datetime('now', '-3 days') WHERE id = ?").run(id);
  assert.equal(nextAutoAsk(), null);
});

test("外の調べもの: 日曜の21時（日本時間）より後に、週に1回だけ自動で動く。手で動かした回は数えない", async () => {
  reset();
  const sun = (h: number) => Date.UTC(2026, 11, 13, h - 9); // 2026-12-13 は日曜
  const opts = { call: fakeCall([], [{ proposal: null }, { proposal: null }, { proposal: null }, { proposal: null }]), run: fakeRun("answered") };
  const done = async () => { while (outsideScanRunning()) await new Promise((r) => setImmediate(r)); };
  assert.equal(maybeOutsideScan(sun(20), opts), false, "20時はまだ");
  assert.equal(maybeOutsideScan(sun(12) + 86_400_000, opts), false, "月曜は動かない");
  // 手で動かした回があっても、日曜の自動の回は動く
  await runOutsideScan({ ...opts, manual: true });
  assert.equal(maybeOutsideScan(sun(21), opts), true);
  await done();
  assert.equal(maybeOutsideScan(sun(23), opts), false, "同じ週の2回目は動かない");
});
