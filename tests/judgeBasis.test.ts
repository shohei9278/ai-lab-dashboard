import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings, type ProjectRow } from "../src/lib/db";
import { aimBasis, aimJudgeLine, capacityBasis, judgeBasis, judgeVisitsFor, parseJudgeAdjust } from "../src/lib/judgeBasis";
import { SETTING_TITLE, addSettingProposals, medianOf, settingsReviewText } from "../src/lib/settingsReview";
import { EXACT_TITLE_PREFIX } from "../src/lib/voices";

// 判断に入る基準をねらいごとにする（11/26 に運営者が決めた）。案件ごとの調整は公開の前だけ。見直しはAIが提案し、運営者が決める
// 訪問の人数は、ねらいごとの設定をやめて、目標の率から決める（12/5 に運営者が決めた。目標どおりなら6人が使う訪問）

const keep = getSettings();
const reset = () => saveSettings({
  judgeMinVisits: 100, judgeAfterDays: 7, targetUseRate: 0.3, targetSignupRate: 0.03,
  judgeVisitsSpread: 0, judgeDaysSpread: 0, judgeVisitsUseful: 0, judgeDaysUseful: 0, judgeVisitsReturn: 0, judgeDaysReturn: 0, judgeVisitsDemand: 0, judgeDaysDemand: 0,
});
const restore = () => saveSettings({
  judgeMinVisits: keep.judgeMinVisits, judgeAfterDays: keep.judgeAfterDays, targetUseRate: keep.targetUseRate, targetSignupRate: keep.targetSignupRate,
  judgeVisitsSpread: keep.judgeVisitsSpread, judgeDaysSpread: keep.judgeDaysSpread, judgeVisitsUseful: keep.judgeVisitsUseful, judgeDaysUseful: keep.judgeDaysUseful,
  judgeVisitsReturn: keep.judgeVisitsReturn, judgeDaysReturn: keep.judgeDaysReturn, judgeVisitsDemand: keep.judgeVisitsDemand, judgeDaysDemand: keep.judgeDaysDemand,
});
const row = (o: Partial<ProjectRow>) => ({ aim: null, kind: "tool", judge_visits: null, judge_days: null, judge_reason: null, ...o }) as Pick<ProjectRow, "aim" | "kind" | "judge_visits" | "judge_days" | "judge_reason">;

test("判断の基準: 訪問は目標の率から決まり（ツール30%なら20人、LP 3%なら200人）、日数はねらいごとの値がなければ一括の値。ねらいのない古い案件は、ツールなら「役に立つ」、LP なら「需要を確かめる」の基準", () => {
  reset();
  // 前のねらいごとの訪問の設定が残っていても使わない
  saveSettings({ judgeVisitsReturn: 60, judgeDaysReturn: 14, judgeVisitsDemand: 150 });
  const s = getSettings();
  assert.deepEqual(aimBasis("spread", s), { visits: 20, days: 7, own: false });
  assert.deepEqual(aimBasis("return", s), { visits: 20, days: 14, own: true });
  assert.deepEqual(aimBasis("demand", s), { visits: 200, days: 7, own: false });
  assert.equal(judgeBasis(row({ aim: "return" }), s).days, 14);
  assert.equal(judgeBasis(row({ aim: null, kind: "lp" }), s).visits, 200);
  assert.equal(judgeBasis(row({ aim: null, kind: "tool" }), s).visits, 20);
  // 小数の誤差で1人増えない（6 ÷ 0.3 は 20.000000000000004）
  assert.equal(judgeVisitsFor("tool", { targetUseRate: 0.3, targetSignupRate: 0.03 }), 20);
  assert.equal(judgeVisitsFor("lp", { targetUseRate: 0.3, targetSignupRate: 0.05 }), 120);
  assert.equal(judgeVisitsFor("tool", { targetUseRate: 0.25, targetSignupRate: 0.03 }), 24);
  assert.match(aimJudgeLine(s), /広がる 公開から3日で遊んだ人20人かシェア3件か、訪問20人以上で利用率30%以上（当たらなくても利用率が目標の半分以上ならAIが判断。当たったあとは 訪問20人か7日） \/ 役に立つ 訪問20人か7日（利用が0か利用率が目標の半分未満なら3日。公開から7日で訪問10人・14日で20人に届かなければ撤退） \/ また来てもらう 訪問20人か14日（利用が0か利用率が目標の半分未満なら3日。公開から7日で訪問10人・14日で20人に届かなければ撤退） \/ 需要を確かめる 訪問200人か7日（登録が0か登録率が目標の半分未満なら3日。公開から7日で訪問10人・14日で20人に届かなければ撤退）/);
  // 案件ごとに調整した日数があれば、それを使う。前に調整した訪問の人数は使わない
  const adj = judgeBasis(row({ aim: "return", judge_visits: 40, judge_days: 21, judge_reason: "週に1回しか使わない" }), s);
  assert.deepEqual([adj.visits, adj.days, adj.adjusted, adj.reason], [20, 21, true, "週に1回しか使わない"]);
  // 訪問だけを調整していた案件は、調整なしとして見る
  const onlyVisits = judgeBasis(row({ aim: "return", judge_visits: 40, judge_reason: "対象が狭い" }), s);
  assert.deepEqual([onlyVisits.visits, onlyVisits.days, onlyVisits.adjusted, onlyVisits.reason], [20, 14, false, null]);
  // あとでねらいの基準と同じ値になっても、案件の値が残っていれば「調整した」と分かる（PR #209 の ai-review の指摘）
  assert.equal(judgeBasis(row({ aim: "return", judge_days: 14, judge_reason: "r" }), s).adjusted, true);
  restore();
});

test("判断の基準: 案件ごとの調整は日数だけで、理由があるときだけ、ねらいの基準の半分〜1.5倍に収める", () => {
  const base = { days: 10 };
  assert.deepEqual(parseJudgeAdjust({ visits: 300, days: 2, why: "季節もので数日しか需要がない" }, base), { days: 5, reason: "季節もので数日しか需要がない" });
  // 訪問の人数は目標の率から決まるので、書いてきても調整しない
  assert.equal(parseJudgeAdjust({ visits: 80, why: "対象が狭い" }, base), null);
  // 本物の数でない値は、調整なし
  assert.equal(parseJudgeAdjust({ days: "20", why: "x" }, base), null);
  assert.equal(parseJudgeAdjust({ days: 5 }, base), null); // 理由がなければ調整しない
  assert.equal(parseJudgeAdjust({ days: 10, why: "同じ" }, base), null); // 基準と同じなら調整しない
  assert.equal(parseJudgeAdjust(null, base), null);
  // 幅は、下限を切り上げ・上限を切り捨て（7日の1.5倍は10日まで。1日なら1日のまま。PR #209 の ai-review の指摘）
  assert.equal(parseJudgeAdjust({ days: 30, why: "長い" }, { days: 7 })?.days, 10);
  assert.equal(parseJudgeAdjust({ days: 3, why: "長い" }, { days: 1 }), null);
});

test("判断の基準: 今の流入で育てられる案件の数は、「広がる」を除いて、ねらいの配分で重み付けした基準で見る", () => {
  reset();
  saveSettings({ judgeDaysUseful: 10, aimSpread: 4, aimUseful: 1, aimReturn: 1, aimDemand: 2 });
  // 訪問: 役に立つ20人・また来てもらう20人・需要を確かめる200人を 1:1:2 で → 110人。日数: 10・7・7 を 1:1:2 で → 8日
  assert.deepEqual(capacityBasis(getSettings()), { visits: 110, days: 8 });
  saveSettings({ aimSpread: keep.aimSpread, aimUseful: keep.aimUseful, aimReturn: keep.aimReturn, aimDemand: keep.aimDemand });
  restore();
});

test("設定の見直し: 定例会議の案は、物差しの項目だけ・範囲の内・今と違う値・週2件まで・同じ項目は14日に1回、運営者あてに提案箱へ入れる", () => {
  reset();
  db().exec("DELETE FROM plan_requests");
  const s = getSettings();
  assert.match(settingsReviewText(s), /judgeDaysReturn（「また来てもらう」の訪問が少なくても判断する日数）: 0（0 は一括の値を使う）/);
  assert.match(settingsReviewText(s), /- また来てもらう: 基準 訪問20人（目標の率から決まる）か7日（日数は一括の値）/);
  // 訪問の人数は目標の率から決まるので、見直しの項目に出さない
  assert.doesNotMatch(settingsReviewText(s), /judgeVisits|judgeMinVisits/);
  const n = addSettingProposals([
    { raw: { key: "monthlyBudgetJpy", value: 99999, why: "予算を増やしたい" }, proposer: "gpt" }, // お金の項目は受け付けない
    { raw: { key: "judgeDaysReturn", value: 99, why: "範囲の外" }, proposer: "gpt" },
    { raw: { key: "judgeMinVisits", value: 50, why: "訪問の人数は見直しの項目でない" }, proposer: "gpt" },
    { raw: { key: "judgeDaysReturn", value: 14, why: "再訪の判定に7日は短い。直近60日のまた来てもらう3件は、7日で再訪0人" }, proposer: "claude" },
    { raw: { key: "targetUseRate", value: 0.2, why: "利用率の中央値が12%で、30%に届いた案件がない" }, proposer: "gemini" },
    { raw: { key: "maxAutoImprove", value: 3, why: "3件目" }, proposer: "gpt" },
  ], null, s);
  assert.equal(n, 2);
  const rows = db().prepare("SELECT title, how, target FROM plan_requests ORDER BY id").all() as { title: string; how: string; target: string }[];
  assert.deepEqual(rows.map((r) => r.target), ["human", "human"]);
  assert.equal(rows[0].title, "設定の見直し: 「また来てもらう」の訪問が少なくても判断する日数");
  assert.match(rows[0].how, /judgeDaysReturn）を 0 から 14 にする。変えるかは運営者が決める/);
  assert.match(rows[1].how, /利用率の目標」（targetUseRate）を 30% から 20% にする/);
  // 同じ項目は14日のあいだ出さない
  assert.equal(addSettingProposals([{ raw: { key: "judgeDaysReturn", value: 21, why: "もう一度" }, proposer: "gpt" }], null, s), 0);
  // 週2件は、同じ週に会議を開き直しても超えない（直近7日に入った分も数える。PR #209 の ai-review の指摘）
  assert.equal(addSettingProposals([{ raw: { key: "maxAutoImprove", value: 3, why: "開き直した会議" }, proposer: "gpt" }], null, s), 0);
  db().exec("DELETE FROM plan_requests");
  // 登録していない項目名（継承した名前）・本物の数でない値・画面で保てない刻みは受け付けない
  assert.equal(addSettingProposals([
    { raw: { key: "constructor", value: 1, why: "x" }, proposer: "gpt" },
    { raw: { key: "judgeVisitsReturn", value: null, why: "x" }, proposer: "gpt" },
    { raw: { key: "judgeVisitsReturn", value: "60", why: "x" }, proposer: "gpt" },
    { raw: { key: "targetUseRate", value: 0.005, why: "x" }, proposer: "gpt" },
    { raw: { key: "judgeDaysReturn", value: 10.5, why: "x" }, proposer: "gpt" },
  ], null, s), 0);
  db().exec("DELETE FROM plan_requests");
  restore();
});

test("設定の見直し: 項目だけが違う設定の見直しどうしは、似た提案としてまとめない（ほかの提案ともまとめない）", async () => {
  const { mergeSimilarOpen } = await import("../src/lib/voices");
  reset();
  db().exec("DELETE FROM plan_requests");
  const s = getSettings();
  addSettingProposals([
    { raw: { key: "judgeDaysReturn", value: 14, why: "再訪の判定に7日は短い" }, proposer: "claude" },
    { raw: { key: "judgeDaysUseful", value: 10, why: "使われるかの判定に7日は短い" }, proposer: "gpt" },
  ], null, s);
  mergeSimilarOpen(true);
  assert.equal(SETTING_TITLE, EXACT_TITLE_PREFIX);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE status = 'open'").get() as { n: number }).n, 2);
  db().exec("DELETE FROM plan_requests");
  restore();
});

test("設定の見直し: 訪問の中央値は、全部の訪問を足した値から出し、件数が偶数なら真ん中2つの平均（PR #209 の ai-review の指摘）", () => {
  assert.equal(medianOf([500, 20, 80]), 80);
  assert.equal(medianOf([500, 20, 80, 120]), 100);
  assert.equal(medianOf([]), 0);
});

test("設定の見直しの材料: 届いたかは、ねらいの基準で、版ごとの訪問で見る。届くまでの日数は日本時間の日付どうしで比べる（PR #209 の ai-review の指摘）", () => {
  reset();
  const s = getSettings();
  db().exec("DELETE FROM metrics");
  // 公開日は今日から10日前（日本時間18時。テストを走らせる日に関係なく、直近60日に入るように。PR #209 の ai-review の指摘）
  const jst = (t: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(t));
  const pubDay = jst(Date.now() - 10 * 86_400_000);
  const pub = `${pubDay} 09:00:00`;
  const after = (n: number) => jst(Date.parse(`${pubDay}T00:00:00Z`) + n * 86_400_000);
  const add = (title: string, judgeDays: number | null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, judge_days, published_at) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'useful', ?, ?)").run(title, judgeDays, pub).lastInsertRowid);
  const m = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source, lp_version) VALUES (?, ?, ?, 0, 'real', ?)");
  // 版をまたぐと22人だが、どの版も20人に届いていない → 届いていない
  const a = add("版をまたぐ", null);
  m.run(a, after(1), 14, 1);
  m.run(a, after(2), 8, 2);
  // 日数を調整した案件。訪問は20人に届いていない → 届いていない（調整した案件として数える）
  const b = add("調整した", 14);
  m.run(b, after(1), 14, 1);
  // 公開（日本時間 18時）の翌日に届いた → 1日
  const c = add("翌日に届いた", null);
  m.run(c, after(1), 24, 1);
  const text = settingsReviewText(s);
  assert.match(text, /- 役に立つ: 基準 訪問20人（目標の率から決まる）か7日（日数は一括の値）・直近60日に公開した3件のうち、1つの版の訪問で基準に届いたのは1件（届くまで平均1日）・訪問の中央値22人・撤退0件・うち1件は案件ごとに基準を調整している/);
  db().exec("DELETE FROM metrics");
  db().prepare("DELETE FROM projects WHERE id IN (?, ?, ?)").run(a, b, c);
  restore();
});

test("判断の基準の文: 「広がる」は、実際の判定と同じく、決めた日数の遊んだ人・シェアと利用率で書き、設定を変えると文も変わる（提案箱 #107）", async () => {
  const { judgedByVisits } = await import("../src/lib/judgeBasis");
  reset();
  const k = getSettings();
  saveSettings({ spreadJudgeDays: 5, spreadHitPlays: 30, spreadHitShares: 4, spreadMinVisits: 25 });
  assert.match(aimJudgeLine(getSettings()), /^広がる 公開から5日で遊んだ人30人かシェア4件か、訪問25人以上で利用率30%以上（当たらなくても利用率が目標の半分以上ならAIが判断。当たったあとは 訪問20人か7日） \/ 役に立つ 訪問20人か7日/);
  assert.match(settingsReviewText(getSettings()), /- 広がる: 当たりの判定 公開から5日で遊んだ人30人かシェア4件か、訪問25人以上で利用率30%以上（当たらなくても利用率が目標の半分以上ならAIが判断。訪問25人に届かなければ1回延ばす。延ばしたのは\d+件。提案箱 #106）・当たったのは\d+件（外れ\d+件）・当たったあとの基準 訪問20人（目標の率から決まる）か7日/);
  saveSettings({ spreadJudgeDays: k.spreadJudgeDays, spreadHitPlays: k.spreadHitPlays, spreadHitShares: k.spreadHitShares, spreadMinVisits: k.spreadMinVisits });
  // 育てる段階の前の「広がる」は、訪問の基準では数えない
  assert.equal(judgedByVisits({ aim: "spread", growth_phase: 0 }), false);
  assert.equal(judgedByVisits({ aim: "spread", growth_phase: 1 }), true);
  assert.equal(judgedByVisits({ aim: "useful", growth_phase: 0 }), true);
  restore();
});

test("設定の見直しの材料: 「広がる」の訪問の基準に届いた件数は、育てる段階に入った案件だけで数える（外れた案件・判定前の案件は入れない。PR #210 の ai-review の指摘）", () => {
  reset();
  const s = getSettings();
  db().exec("DELETE FROM metrics");
  const jst = (t: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(t));
  const pubDay = jst(Date.now() - 10 * 86_400_000);
  const add = (title: string, hit: number | null, growth: number) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, spread_hit, growth_phase, published_at) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', ?, ?, ?)").run(title, hit, growth, `${pubDay} 09:00:00`).lastInsertRowid);
  const m = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source, lp_version) VALUES (?, ?, ?, 0, 'real', 1)");
  const miss = add("外れたが訪問は多い", 0, 0);
  m.run(miss, jst(Date.parse(`${pubDay}T00:00:00Z`) + 86_400_000), 150);
  const grown = add("当たって育てる段階", 1, 1);
  m.run(grown, jst(Date.parse(`${pubDay}T00:00:00Z`) + 2 * 86_400_000), 120);
  const line = settingsReviewText(s).split("\n").find((l) => l.startsWith("- 広がる:"))!;
  assert.match(line, /当たったのは1件（外れ1件）/);
  assert.match(line, /直近60日に公開した2件（訪問の基準で判断するのは、育てる段階に入った1件）のうち、1つの版の訪問で基準に届いたのは1件（届くまで平均2日）・訪問の中央値120人/);
  db().exec("DELETE FROM metrics");
  db().prepare("DELETE FROM projects WHERE id IN (?, ?)").run(miss, grown);
  restore();
});

test("判断に入る訪問は、人が増えたら自動で上がる（1件あたりの最近の1日の訪問の3日分。上限は30人が使う訪問。12/5 に運営者が決めた）", async () => {
  const { judgeTrafficPerDay, updateJudgeTraffic } = await import("../src/lib/loop");
  const rates = { targetUseRate: 0.3, targetSignupRate: 0.03 };
  // 人が少ないうちは下限（6人が使う訪問）のまま
  assert.equal(judgeVisitsFor("tool", { ...rates, judgeTrafficPerDay: 2 }), 20);
  // 1件に1日10人来るなら、3日分の30人
  assert.equal(judgeVisitsFor("tool", { ...rates, judgeTrafficPerDay: 10 }), 30);
  // 上限は30人が使う訪問（ツールは100人、LP は1000人）
  assert.equal(judgeVisitsFor("tool", { ...rates, judgeTrafficPerDay: 500 }), 100);
  assert.equal(judgeVisitsFor("lp", { ...rates, judgeTrafficPerDay: 100 }), 300);
  assert.equal(judgeVisitsFor("lp", { ...rates, judgeTrafficPerDay: 1000 }), 1000);
  // 途中で丸めない（7日間で3件に計220人なら、1日 10.47…人の3日分で31人。先に10.5人に丸めると32人になる。PR #321 の ai-review の指摘）
  assert.equal(judgeVisitsFor("tool", { ...rates, judgeTrafficPerDay: 220 / 3 / 7 }), 31);
  // 集客できる数の見積もりは、流入で上げない下限で見る（今の件数をもとに見積もりが動き続けないように）
  reset();
  saveSettings({ aimSpread: 0, aimUseful: 1, aimReturn: 0, aimDemand: 0, judgeTrafficPerDay: 50 });
  assert.equal(capacityBasis(getSettings()).visits, 20);
  assert.equal(judgeBasis(row({ aim: "useful" }), getSettings()).visits, 100);
  // 流入は、昨日までの7日間の本物の訪問を、訪問があった案件の数と7日で割る（今日・8日前・シミュレーション・デモは入れない）
  db().exec("DELETE FROM metrics");
  const jst = (n: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(Date.now() - n * 86_400_000));
  const add = (demo = 0) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?)").run(demo).lastInsertRowid);
  const m = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source, lp_version) VALUES (?, ?, ?, 0, ?, 1)");
  const a = add(), b = add(), d = add(1);
  m.run(a, jst(1), 100, "real");
  m.run(b, jst(7), 40, "real");
  m.run(a, jst(0), 1000, "real");
  m.run(a, jst(8), 1000, "real");
  m.run(b, jst(2), 1000, "simulated");
  m.run(d, jst(3), 1000, "real");
  // 140人 ÷ 2件 ÷ 7日 = 10人
  assert.equal(judgeTrafficPerDay(jst(0)), 10);
  // 丸めずに持つ
  m.run(b, jst(3), 10, "real");
  assert.equal(judgeTrafficPerDay(jst(0)), 150 / 2 / 7);
  db().prepare("DELETE FROM metrics WHERE project_id = ? AND day = ?").run(b, jst(3));
  updateJudgeTraffic();
  assert.equal(getSettings().judgeTrafficPerDay, 10);
  db().exec("DELETE FROM metrics");
  db().prepare("DELETE FROM projects WHERE id IN (?, ?, ?)").run(a, b, d);
  saveSettings({ judgeTrafficPerDay: 0, aimSpread: keep.aimSpread, aimUseful: keep.aimUseful, aimReturn: keep.aimReturn, aimDemand: keep.aimDemand });
  restore();
});
