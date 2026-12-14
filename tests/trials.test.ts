import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addTrials, applyTrialResults, openTrials, parseBranches, settleDueTrials, startTrials, trialBranches, trialStartDay, trialStats, trialsText, trialWindow, keptPostOnlyText, keptSplitText, keptStats, type TrialRow } from "../src/lib/trials";
import { attributePosts, jstDay } from "../src/lib/sns";

// 試し: 朝会が決める「何を変えて、いつ・何の数字で判断するか」（運営者が決めた）

const live = (title: string, signups = 0) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, published_at, public_slug) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', datetime('now'), ?)").run(title, `trial-${title}-${Math.random().toString(36).slice(2, 8)}`).lastInsertRowid);
  if (signups) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, '2026-01-01', 30, ?, 'real')").run(id, signups);
  return id;
};
// 朝会の予定（同じ案件の投稿か直しがない試しは入らない）
const promo = (...ids: number[]) => ids.map((project_id) => ({ kind: "promo", project_id }));
const row = (id: number) => db().prepare("SELECT * FROM plan_trials WHERE id = ?").get(id) as TrialRow;
const H = 3_600_000;
// 結果ごとの次の手（始める前に決める。ない試しは入らない）
const BR = [{ if: "登録・利用が3以上", then: "同じ見せ方を別の題材でも試す" }, { if: "登録・利用が0〜2", then: "最初の画面に使い方の例を出す" }];
// 決まった時刻（11/28 08:03 日本時間）。時計を「変更が届いた時」から動かすので、時刻で結果が変わらないように決めておく
const S = Date.parse("2026-11-27T23:03:00Z");
const DAY0 = "2026-11-28";
const utcText = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 19);
// 朝会の予定（宣伝の投稿・直し）が済んだ（変えたことが届いた）ことにする
const deliver = (planId: number, projectId: number, at: number, opts: { kind?: string; status?: string; day?: string } = {}) => {
  db().prepare("INSERT OR IGNORE INTO daily_plans (id, day, model_id, content) VALUES (?, ?, 'test', ?)").run(planId, opts.day ?? `test-${planId}`, JSON.stringify({ goals: [], focus: "", bottleneck: "other" }));
  return db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status, done_at) VALUES (?, '09:00', ?, ?, ?, ?)")
    .run(planId, opts.kind ?? "promo", projectId, opts.status ?? "done", (opts.status ?? "done") === "done" ? utcText(at) : null);
};
const visits = (projectId: number, day: string, v: number, c = 0) => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, ?, ?, 'real')").run(projectId, day, v, c);

test("試し: 判定日時・見る数字・下限を決まりの範囲にそろえて入れ、同時に3件まで・1回に2件まで・同じ案件には重ねない", () => {
  db().exec("DELETE FROM plan_trials");
  const a = live("雪玉"), b = live("餃子"), c = live("編み図"), d = live("影");
  const set = new Set([a, b, c, d]);
  const now = Date.now();
  const n = addTrials(1, [
    { project_id: a, question: "動画のほうが使われるか", change: "静止画と短い動画で紹介する", metric: "conversions", judge_after_hours: 1000, min_visits: 1, branches: BR },
    { project_id: a, question: "重ねる", change: "x", branches: BR }, // 同じ案件
    { project_id: 9999, question: "公開していない", change: "x", branches: BR },
    { project_id: b, question: "", change: "x", branches: BR }, // 問いがない
    { project_id: c, question: "朝の投稿", change: "時間帯を朝にする", branches: BR },
    { project_id: d, question: "3件目は今日は入れない", change: "x", branches: BR },
  ], { live: set, model: "claude-opus-5-5", tasks: promo(a, b, c, d), focusNeed: null, now });
  assert.equal(n, 2);
  const [ta, tc] = openTrials();
  assert.deepEqual([ta.project_id, ta.metric, ta.hours, ta.min_visits], [a, "conversions", 168, 5], "範囲の外は、範囲の端にそろえる");
  assert.deepEqual([tc.project_id, tc.metric, tc.hours, tc.min_visits], [c, "visits", 48, 20], "省いたものは決まりの値");
  // 次の日: 同時に3件までなので、あと1件だけ
  assert.equal(addTrials(2, [{ project_id: b, question: "q", change: "c", branches: BR }, { project_id: d, question: "q", change: "c", branches: BR }], { live: set, model: "gpt-6.2-sol", tasks: promo(b, d), focusNeed: null }), 1);
  assert.equal(openTrials().length, 3);
});

test("試し: その朝会の予定に、同じ案件の投稿か直しがない試しは入れない（何も変えない期間の数字で判定しない。PR #172 の ai-review の指摘）", () => {
  db().exec("DELETE FROM plan_trials");
  const a = live("予定あり"), b = live("予定なし");
  const n = addTrials(1, [{ project_id: a, question: "q", change: "c", branches: BR }, { project_id: b, question: "q", change: "c", branches: BR }], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: [...promo(a), { kind: "plain", project_id: null }], focusNeed: null });
  assert.equal(n, 1);
  assert.deepEqual(openTrials().map((t) => t.project_id), [a]);
});

test("試し: 既存の案件の集客の実験（focus）は、登録・利用が出た案件だけ", () => {
  db().exec("DELETE FROM plan_trials");
  const used = live("使われた", 3), none = live("まだ0");
  addTrials(1, [{ project_id: used, question: "q", change: "c", focus: true, branches: BR }, { project_id: none, question: "q", change: "c", focus: true, branches: BR }], { live: new Set([used, none]), model: "claude-opus-5-5", tasks: promo(used, none), focusNeed: "promo" });
  const t = openTrials();
  assert.deepEqual(t.map((x) => [x.project_id, x.focus]), [[used, 1], [none, 0]]);
  // ネックが reach / use で新しい案件を休む朝会でなければ、印があってもふつうの試し（PR #172 の ai-review の指摘）
  db().exec("DELETE FROM plan_trials");
  addTrials(1, [{ project_id: used, question: "q", change: "c", focus: true, branches: BR }], { live: new Set([used]), model: "claude-opus-5-5", tasks: promo(used), focusNeed: null });
  assert.equal(openTrials()[0].focus, 0);
  // ネックが use（訪問はあるが使われない）なら、直し（improve）の予定があるときだけ
  db().exec("DELETE FROM plan_trials");
  addTrials(1, [{ project_id: used, question: "q", change: "c", focus: true, branches: BR }], { live: new Set([used]), model: "claude-opus-5-5", tasks: promo(used), focusNeed: "improve" });
  assert.equal(openTrials()[0].focus, 0);
});

test("試し: 判定日時の前は結論を出させず、下限に届かなければ1回だけ延ばし、それでも届かなければ判断できなかったとして閉じる", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("少ない");
  const start = S;
  addTrials(1, [{ project_id: a, question: "切り口を変える", change: "使い方の例を見せる", judge_after_hours: 24, min_visits: 10, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: start });
  deliver(1, a, start + H);
  const id = openTrials()[0].id;
  // 判定日時（数える日 11/28 が終わる 11/29 0時）の前: 結論を出す対象にしない。材料でも「まだ結論を出さない」に並ぶ
  assert.deepEqual(settleDueTrials(start + 10 * H), []);
  assert.match(trialsText([], start + 10 * H), /判定日時が来ていない試し[^]*切り口を変える[^]*数える日 2026-11-28〜2026-11-28/);
  // 判定日時: 訪問が下限に届かないので、保留して延ばす（同じ日数＝1日）
  visits(a, DAY0, 4);
  assert.deepEqual(settleDueTrials(start + 25 * H), []);
  assert.equal(row(id).extended, 1);
  assert.equal(row(id).status, "open");
  // 延ばしても届かなければ、閉じる（結論は出さない）
  assert.deepEqual(settleDueTrials(start + 50 * H), []);
  assert.deepEqual([row(id).status, row(id).verdict], ["expired", null]);
  assert.equal(row(id).final_visits, 4);
  // 朝会が止まっていて、延ばした先ももう過ぎているときは、その場で閉じる（PR #172 の ai-review の指摘）
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  addTrials(1, [{ project_id: a, question: "遅れた", change: "c", judge_after_hours: 24, min_visits: 10, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: start });
  deliver(1, a, start + H);
  const late = openTrials()[0].id;
  assert.deepEqual(settleDueTrials(start + 60 * H), []);
  // 延ばした期間で数え直しても届かないので、閉じる（延ばしたことは残る。PR #275 の ai-review の指摘）
  assert.deepEqual([row(late).status, row(late).extended], ["expired", 1]);
});

test("試し: 数字がそろったら朝会のAIに結論を出させ、判定日時が来た試しの結論だけを入れる", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("足りた"), b = live("まだ");
  const start = S;
  addTrials(1, [{ project_id: a, question: "動画で紹介", change: "短い動画", judge_after_hours: 24, min_visits: 5, branches: BR }, { project_id: b, question: "まだの試し", change: "c", judge_after_hours: 72, branches: BR }], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: promo(a, b), focusNeed: null, now: start });
  deliver(1, a, start + H);
  deliver(1, b, start + H);
  startTrials(start + 2 * H);
  visits(a, DAY0, 12, 3);
  // 宣伝の投稿の試しなので、投稿の専用リンクからの訪問がないと win にならない（PR #320 の ai-review の指摘）
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 5, 1, 'ai', '短い動画')").run(a, `settle-${a}`, utcText(start + H));
  assert.equal(trialStats(openTrials()[0]).visits, 12);
  const due = settleDueTrials(start + 25 * H);
  assert.deepEqual(due.map((t) => t.project_id), [a]);
  assert.match(trialsText(due, start + 25 * H), /判定日時が来た試し[^]*動画で紹介[^]*訪問12・登録\/利用3/);
  const [ta, tb] = openTrials();
  // 判定日時が来ていない試しの結論・知らない番号・形の合わない結論は入れない
  assert.equal(applyTrialResults([{ id: tb.id, verdict: "win", result: "早すぎる" }, { id: 9999, verdict: "win", result: "x" }, { id: ta.id, verdict: "great", result: "x" }, { id: ta.id, verdict: "win", result: "動画の投稿から12訪問・3利用" }], due, "gpt-6.2-sol"), 1);
  assert.deepEqual([row(ta.id).status, row(ta.id).verdict, row(ta.id).decided_by], ["decided", "win", "gpt-6.2-sol"]);
  // 判定したときの数字を残す（終わったあとの流入を足さない。PR #172 の ai-review の指摘）
  visits(a, DAY0, 50, 5);
  assert.deepEqual([row(ta.id).final_visits, row(ta.id).final_conversions], [12, 3]);
  assert.equal(row(tb.id).status, "open");
});

test("朝会: 判定日時が来た試しを材料に渡して結論を入れさせ、新しい試しを入れる", async () => {
  const { createPlan } = await import("../src/lib/plan");
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks; DELETE FROM daily_plans");
  const a = live("朝会で決着", 2);
  // 直し（improve）を予定に入れられる案件（自動で任せる事前登録のページ）
  db().prepare("UPDATE projects SET kind = 'lp', mode = 'auto' WHERE id = ?").run(a);
  // 2日あまり前に入れて届いた試し（届いたのが午後でも、判定日時は届いてから36時間以内に来る）
  const sent = Date.now() - 50 * H;
  addTrials(9001, [{ project_id: a, question: "比べる", change: "c", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: sent - H });
  deliver(9001, a, sent);
  visits(a, trialStartDay(utcText(sent)), 25, 2);
  const due = openTrials()[0];
  let planUser = "";
  const ask = async <T,>(o: { purpose: string; user: string; validate: (v: unknown) => v is T }): Promise<T> => {
    let v: unknown;
    if (o.purpose === "毎日の計画") {
      planUser = o.user;
      v = { bottleneck: "use", evidence: "e", certainty: "low", review: "r", focus: "f", goals: [], pause_new: true, idea_note: "", research: null,
        // 判定した試しは、数字（訪問25・利用2）に合う条件2を選び、その次の手を同じ案件の直しとして今日の予定に入れる
        tasks: [{ time: "23:59", kind: "improve", project_id: a, angle: "最初の画面に使い方の例を出す", reason: "先に決めた条件2（登録・利用が0〜2）に当たった" }],
        trial_results: [{ id: due.id, verdict: "lose", branch: 2, result: "訪問25で利用2。前と変わらない" }],
        trials: [{ project_id: a, question: "使い方の例を出すと使われるか", change: "最初の画面に使い方の例を出す", metric: "conversions", judge_after_hours: 48, min_visits: 20, focus: true, branches: BR }] };
    } else if (o.purpose === "朝会（意見）") v = { opinion: "意見" };
    else if (o.purpose === "投稿の切り口の分類") v = { types: [] };
    else throw new Error(`想定していない呼び出し: ${o.purpose}`);
    assert.ok(o.validate(v), o.purpose);
    return v as T;
  };
  const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => (process.env[k] = "test-dummy"));
  try {
    await createPlan({ force: true, ask: ask as never, weather: async () => [] });
  } finally {
    keys.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i])));
  }
  assert.match(planUser, /判定日時が来た試し[^]*比べる/);
  assert.deepEqual([row(due.id).status, row(due.id).verdict, row(due.id).matched_branch], ["decided", "lose", 2]);
  assert.match(planUser, /先に決めた次の手: 1\. 登録・利用が3以上 → 同じ見せ方を別の題材でも試す \/ 2\. 登録・利用が0〜2 → 最初の画面に使い方の例を出す/);
  // 当たった条件の次の手が、今日の予定に残る（AIの答えを決めて渡したときの、保存の流れの確かめ。実際のAIが正しい条件を選ぶかは、ここでは確かめない）
  const plan = db().prepare("SELECT id FROM daily_plans ORDER BY id DESC LIMIT 1").get() as { id: number };
  assert.deepEqual(db().prepare("SELECT kind, project_id, angle FROM plan_tasks WHERE plan_id = ?").all(plan.id), [{ kind: "improve", project_id: a, angle: "最初の画面に使い方の例を出す" }]);
  const started = openTrials();
  // 新しく始めた試しも、選んだ次の手と同じ変更を記録する
  assert.deepEqual(started.map((t) => [t.project_id, t.metric, t.focus, t.change]), [[a, "conversions", 1, "最初の画面に使い方の例を出す"]]);
});

test("試し: 結果ごとの次の手を始める前に決め（ない試しは入れない）、判定ではどの条件に当たったかを残す", () => {
  db().exec("DELETE FROM plan_trials");
  // 次の手の読み方: 2〜3個で、どれも条件と次の手の両方があるときだけ受け取る
  assert.equal(parseBranches(undefined), null);
  assert.equal(parseBranches([{ if: "a", then: "b" }]), null);
  // そろった2件に、欠けたもの・形の違うものが1件でも混ざれば、試し全体を入れない（黙って落とさない。PR #190 の ai-review の指摘）
  assert.equal(parseBranches([{ if: "a", then: "b" }, { if: "c", then: "d" }, { if: "e", then: "" }]), null);
  assert.equal(parseBranches([{ if: "a", then: "b" }, { if: "c", then: "d" }, "x"]), null);
  // 4件以上も、黙って3件に切らずに入れない
  assert.equal(parseBranches([{ if: "a", then: "b" }, { if: "c", then: "d" }, { if: "e", then: "f" }, { if: "g", then: "h" }]), null);
  assert.deepEqual(parseBranches([{ if: " a ", then: "b" }, { if: "c", then: " d " }, { if: "e", then: "f" }]), [{ if: "a", then: "b" }, { if: "c", then: "d" }, { if: "e", then: "f" }]);
  db().exec("DELETE FROM plan_tasks");
  const a = live("次の手なし"), b = live("次の手あり"), c = live("当たらない"), d = live("番号の外");
  const start = S;
  const n = addTrials(1, [
    { project_id: a, question: "次の手を決めていない", change: "c", judge_after_hours: 24, min_visits: 5 },
    { project_id: b, question: "次の手を決めた", change: "c", judge_after_hours: 24, min_visits: 5, branches: BR },
  ], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: promo(a, b), focusNeed: null, now: start });
  assert.equal(n, 1);
  const tb = openTrials()[0];
  assert.deepEqual([tb.project_id, trialBranches(tb)], [b, BR]);
  addTrials(2, [{ project_id: c, question: "q", change: "c", judge_after_hours: 24, min_visits: 5, branches: BR }, { project_id: d, question: "q", change: "c", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([c, d]), model: "claude-opus-5-5", tasks: promo(c, d), focusNeed: null, now: start });
  deliver(1, b, start + H);
  deliver(2, c, start + H);
  deliver(2, d, start + H);
  for (const p of [b, c, d]) visits(p, DAY0, 10, 1);
  const due = settleDueTrials(start + 25 * H);
  assert.equal(due.length, 3);
  // 判定の材料に、先に決めた次の手を出す
  assert.match(trialsText(due, start + 25 * H), /先に決めた次の手: 1\. 登録・利用が3以上 → 同じ見せ方を別の題材でも試す/);
  const id = (p: number) => due.find((t) => t.project_id === p)!.id;
  assert.equal(applyTrialResults([
    { id: id(b), verdict: "lose", branch: 2, result: "訪問10で利用1" },
    { id: id(c), verdict: "unclear", branch: 0, result: "どの条件にも当たらない" },
    { id: id(d), verdict: "lose", branch: 5, result: "番号の外" },
  ], due, "gemini-3.1-pro-preview"), 3);
  assert.deepEqual([row(id(b)).matched_branch, row(id(c)).matched_branch, row(id(d)).matched_branch], [2, 0, null]);
  // 終わった試しの材料にも、当たった条件と決めていた次の手を出す
  assert.match(trialsText([], start + 26 * H), /当たった条件: 登録・利用が0〜2 → 決めていた次の手: 最初の画面に使い方の例を出す/);
  assert.match(trialsText([], start + 26 * H), /先に決めた条件のどれにも当たらなかった/);
  // 数でない答え（null・空の文字・true・数の文字）は、選んでいないとして空のまま（明らかな 0 とは分ける。PR #190 の ai-review の指摘）
  const more = [live("null"), live("空"), live("true")];
  // 1回の朝会で始めるのは2件までなので、2回に分けて入れる
  for (const [plan, ps] of [[3, more.slice(0, 2)], [4, more.slice(2)]] as const) {
    addTrials(plan, ps.map((p) => ({ project_id: p, question: "q", change: "c", judge_after_hours: 24, min_visits: 5, branches: BR })), { live: new Set(more), model: "claude-opus-5-5", tasks: promo(...more), focusNeed: null, now: start });
    for (const p of ps) deliver(plan, p, start + H);
  }
  for (const p of more) visits(p, DAY0, 10, 0);
  const due2 = settleDueTrials(start + 25 * H);
  const id2 = (p: number) => due2.find((t) => t.project_id === p)!.id;
  assert.equal(applyTrialResults([
    { id: id2(more[0]), verdict: "unclear", branch: null, result: "r" },
    { id: id2(more[1]), verdict: "unclear", branch: "", result: "r" },
    { id: id2(more[2]), verdict: "unclear", branch: true, result: "r" },
  ], due2, "gemini-3.1-pro-preview"), 3);
  assert.deepEqual(more.map((p) => row(id2(p)).matched_branch), [null, null, null]);
});

test("試し（提案箱 #105）: 「広がる」の判定の日時より後に判定日時が来る試しは入れない", () => {
  db().exec("DELETE FROM plan_trials");
  const a = live("広がる・判定が近い"), b = live("広がる・判定が遠い"), c = live("ほかのねらい");
  const now = Date.now();
  const spreadJudgeAt = new Map([[a, now + 24 * H], [b, now + 72 * H]]);
  const n = addTrials(1, [
    { project_id: a, question: "q", change: "c", judge_after_hours: 72, branches: BR },
    { project_id: b, question: "q", change: "c", judge_after_hours: 48, branches: BR },
    { project_id: c, question: "q", change: "c", judge_after_hours: 168, branches: BR },
  ], { live: new Set([a, b, c]), model: "claude-opus-5-5", tasks: promo(a, b, c), focusNeed: null, spreadJudgeAt, now });
  assert.equal(n, 2);
  assert.deepEqual(openTrials().map((t) => t.project_id), [b, c]);
});

test("試し: 朝会のAIのあとに入って朝に届いた試し（08:03・48時間）は、2日分を数えて2日後の 08:00 の朝会で判定する。3日分の試しは待つ（提案箱 #121）", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("数分"), b = live("まだ先");
  const created = Date.parse("2026-11-27T23:03:00Z"); // 11/28 08:03（日本時間）
  addTrials(1, [{ project_id: a, question: "数分遅れ", change: "c", judge_after_hours: 48, min_visits: 5, branches: BR }, { project_id: b, question: "余裕より先", change: "c", judge_after_hours: 49, min_visits: 5, branches: BR }], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: promo(a, b), focusNeed: null, now: created });
  deliver(1, a, created);
  deliver(1, b, created);
  visits(a, jstDay(new Date(created)), 30, 1);
  visits(b, jstDay(new Date(created)), 30, 1);
  const morning = Date.parse("2026-11-29T23:00:00Z"); // 11/30 08:00
  const due = settleDueTrials(morning);
  assert.deepEqual(due.map((t) => t.project_id), [a]);
  const text = trialsText(due, morning);
  assert.match(text, /判定日時が来ていない試し[^]*余裕より先/);
  assert.doesNotMatch(text.split("判定日時が来ていない試し")[1], /数分遅れ/);
});

test("試しの時計（運営者が決めた。12/1）: 変えたことが届くまでは開始待ちで数えず、届いた時から決まった日数だけを数える。期間の前後の訪問は入れない", () => {
  // この試し専用の計画（11/28 の朝会）を使う（前のテストの行に頼らない。PR #275 の ai-review の指摘）
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks; DELETE FROM daily_plans WHERE id = 41");
  const a = live("届くまで待つ");
  addTrials(41, [{ project_id: a, question: "夜の投稿", change: "夜に投稿する", judge_after_hours: 48, min_visits: 5, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  const id = openTrials()[0].id;
  // 予定はまだ実行を待っている（今日の予定）: 開始待ち。数えず、判定もしない
  deliver(41, a, 0, { status: "pending", day: DAY0 });
  visits(a, DAY0, 40, 4); // 届く前の訪問
  startTrials(S + H);
  assert.equal(row(id).started_at, null);
  assert.deepEqual(trialStats(row(id)).visits, 0);
  assert.deepEqual(settleDueTrials(S + 2 * H), [], "届いていない試しは判定しない");
  assert.equal(row(id).status, "open");
  assert.match(trialsText([], S + 2 * H), /夜の投稿[^]*開始待ち/);
  // 朝会の材料でも、まだ数えていないことを0と分けて渡す（PR #275 の ai-review の指摘）
  assert.match(trialsText([], S + 2 * H), /夜の投稿[^]*今の数字: まだ数えていない（0ではない）/);
  assert.doesNotMatch(trialsText([], S + 2 * H).split("夜の投稿")[1], /訪問0・登録\/利用0/);
  // 午後（15:00）に届いた: 翌日から2日分（11/29・11/30）を数え、12/1 0時に判定する
  db().exec("DELETE FROM plan_tasks");
  const at = Date.parse("2026-11-28T06:00:00Z"); // 11/28 15:00（日本時間）
  deliver(41, a, at);
  startTrials(at + H);
  const t = row(id);
  assert.equal(t.started_at, utcText(at));
  assert.deepEqual(trialWindow(t), { from: "2026-11-29", to: "2026-11-30" });
  assert.equal(t.judge_at, "2026-11-30 15:00:00");
  visits(a, "2026-11-29", 6, 1);
  visits(a, "2026-11-30", 7, 1);
  visits(a, "2026-12-01", 100, 10); // 期間のあと
  assert.deepEqual([trialStats(t).visits, trialStats(t).conversions], [13, 2]);
  // 判定は、期間が終わった日の朝会（12/1 08:00）。期間のあとの訪問は入れずに、判定のときの数字を残す
  const due = settleDueTrials(Date.parse("2026-11-30T23:00:00Z"));
  assert.deepEqual(due.map((x) => x.id), [id]);
  applyTrialResults([{ id, verdict: "win", result: "13訪問・2利用" }], due, "claude-opus-5-5");
  assert.deepEqual([row(id).final_visits, row(id).final_conversions], [13, 2]);
});

test("試しの時計: 午前に届いたらその日から数える。延ばすときは同じ日数を足す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("午前に届く");
  addTrials(1, [{ project_id: a, question: "朝の投稿", change: "c", judge_after_hours: 30, min_visits: 50, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H); // 11/28 09:03
  startTrials(S + 2 * H);
  const id = openTrials()[0].id;
  // 30時間は2日に切り上げる（11/28・11/29）
  assert.deepEqual(trialWindow(row(id)), { from: DAY0, to: "2026-11-29" });
  visits(a, DAY0, 10);
  // 下限（50）に届かないので、同じ2日を延ばす（11/30・12/1 まで）
  assert.deepEqual(settleDueTrials(Date.parse("2026-11-29T23:00:00Z")), []);
  assert.equal(row(id).extended, 1);
  assert.deepEqual(trialWindow(row(id)), { from: DAY0, to: "2026-12-01" });
});

test("試しの時計: その朝会の投稿・直しがどれも届かずに終わったら（見送り・失敗・承認待ち）、始めずに閉じる。前の日の待ちの予定は、待っているものに数えない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks; DELETE FROM daily_plans WHERE id IN (31, 32, 41)");
  const a = live("見送られた"), b = live("承認待ち"), c = live("前の日の待ち");
  addTrials(31, [{ project_id: a, question: "qa", change: "c", branches: BR }, { project_id: b, question: "qb", change: "c", branches: BR }], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: promo(a, b), focusNeed: null, now: S });
  addTrials(32, [{ project_id: c, question: "qc", change: "c", branches: BR }], { live: new Set([c]), model: "claude-opus-5-5", tasks: promo(c), focusNeed: null, now: S });
  deliver(31, a, 0, { status: "skipped", day: DAY0 });
  deliver(31, b, 0, { kind: "improve", status: "held", day: DAY0 });
  deliver(32, c, 0, { status: "pending", day: "2026-11-27" });
  startTrials(S + H);
  const byProject = (p: number) => db().prepare("SELECT * FROM plan_trials WHERE project_id = ?").get(p) as TrialRow;
  for (const p of [a, b, c]) {
    assert.equal(byProject(p).status, "expired", String(p));
    assert.match(byProject(p).result ?? "", /届かなかった/);
    assert.equal(byProject(p).started_at, null);
  }
});

test("試しの時計（PR #275 の ai-review の指摘）: 朝会が遅れて延ばした期間も終わっていたら、延ばした期間で数え直して判定に回す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("延長で届く");
  addTrials(1, [{ project_id: a, question: "遅れた朝会", change: "c", judge_after_hours: 24, min_visits: 10, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H); // 11/28 から1日分、11/29 0時に判定
  visits(a, DAY0, 4);
  visits(a, "2026-11-29", 10); // 延ばした日
  // 朝会が 11/30 の夜まで止まっていた: 延ばした先（11/30 0時）も過ぎているので、延ばした期間（11/28〜11/29）で数え直す
  const due = settleDueTrials(Date.parse("2026-11-30T12:00:00Z"));
  assert.equal(due.length, 1);
  assert.deepEqual(trialWindow(due[0]), { from: DAY0, to: "2026-11-29" });
  assert.equal(trialStats(due[0]).visits, 14);
  assert.equal(row(due[0].id).extended, 1);
  assert.equal(applyTrialResults([{ id: due[0].id, verdict: "unclear", result: "14訪問" }], due, "claude-opus-5-5"), 1);
  assert.equal(row(due[0].id).final_visits, 14);
});

test("試しの時計（PR #275 の ai-review の指摘）: 新しい試しは判定日時（0時）を過ぎるまで判定しない。期間が終わった試しには、投稿ごとの累計の数字を渡さない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("夜の作り直し");
  addTrials(1, [{ project_id: a, question: "0時まで待つ", change: "c", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  visits(a, DAY0, 5);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', 'trial-post-1', 't', 'posted', ?, 99, 9, 'ai', '短い動画')").run(a, utcText(S + H));
  // 11/28 23:45（日本時間）: 最後の日がまだ終わっていないので、余裕があっても判定しない
  assert.deepEqual(settleDueTrials(Date.parse("2026-11-28T14:45:00Z")), []);
  assert.match(trialsText([], Date.parse("2026-11-28T14:45:00Z")), /短い動画」訪問99・成果9（今までの累計）/);
  const due = settleDueTrials(Date.parse("2026-11-28T23:00:00Z"));
  assert.equal(due.length, 1);
  const text = trialsText(due, Date.parse("2026-11-28T23:00:00Z"));
  assert.match(text, /この間の投稿: x「短い動画」/);
  assert.doesNotMatch(text, /短い動画」訪問99/, "投稿ごとの累計は渡さない（投稿分の合計は、判定の時点の数字として渡す。提案箱 #161）");
});

test("試しの時計（PR #275 の ai-review の指摘）: 前からある試し（入れた時刻から数えていたもの）は、午後に入れても入れた日から数え、判定の余裕も残す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("前からの試し");
  const created = "2026-11-28 06:00:00"; // 11/28 15:00（日本時間）
  // started_at を足したときに、入れた時刻と前からある試しの印を入れたもの
  const id = Number(db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, branches, started_at, legacy_clock) VALUES (1, ?, ?, 'q', 'c', 'visits', '2026-11-30 06:00:00', 48, 5, ?, ?, 1)").run(a, created, JSON.stringify(BR), created).lastInsertRowid);
  assert.deepEqual(trialWindow(row(id)), { from: DAY0, to: "2026-11-30" });
  visits(a, DAY0, 6);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', 'trial-post-legacy', 't', 'posted', ?, 77, 7, 'ai', '前からの投稿')").run(a, "2026-11-28 07:00:00");
  // 判定日時（11/30 15:00）の数分前の朝会でも判定する（前からある試しの余裕）。判定に回したので、投稿ごとの累計は渡さない
  const at = Date.parse("2026-11-30T05:50:00Z");
  const due = settleDueTrials(at);
  assert.deepEqual(due.map((t) => t.id), [id]);
  const text = trialsText(due, at);
  assert.match(text, /x「前からの投稿」/);
  assert.doesNotMatch(text, /前からの投稿」訪問77/, "投稿ごとの累計は渡さない（投稿分の合計は、判定の時点の数字として渡す。提案箱 #161）");
});

test("試しの時計（PR #275 の ai-review の指摘）: 新しい試しは、入れた時刻と届いた時刻が同じ秒でも、前からある試しとは見なさない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("同じ秒");
  const at = Date.parse("2026-11-28T06:00:00Z"); // 11/28 15:00（日本時間）
  addTrials(1, [{ project_id: a, question: "同じ秒", change: "c", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: at });
  deliver(1, a, at);
  startTrials(at);
  const t = openTrials()[0];
  assert.equal(t.started_at, t.created_at);
  assert.equal(t.legacy_clock, 0);
  // 午後に届いたので翌日から数え、0時（12/1 0時ではなく 11/30 0時）を過ぎるまで判定しない
  assert.deepEqual(trialWindow(t), { from: "2026-11-29", to: "2026-11-29" });
  visits(a, "2026-11-29", 6); // 下限は5人（決まりの範囲の端）
  assert.deepEqual(settleDueTrials(Date.parse("2026-11-29T14:45:00Z")), []);
  assert.equal(settleDueTrials(Date.parse("2026-11-29T15:00:00Z")).length, 1);
});

test("試しの時計（PR #275 の ai-review の指摘）: 投稿・直しが見送りで終わったら、その場で試しを見て、ほかに待つ予定がなければ閉じる", async () => {
  const { runPlanTasks } = await import("../src/lib/plan");
  const { saveSettings, getSettings } = await import("../src/lib/db");
  const before = { dailyPlan: getSettings().dailyPlan, killSwitch: getSettings().killSwitch };
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const today = jstDay();
  const old = db().prepare("SELECT id FROM daily_plans WHERE day = ?").get(today) as { id: number } | undefined;
  const planId = old?.id ?? Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', ?)").run(today, JSON.stringify({ goals: [], focus: "", bottleneck: "other" })).lastInsertRowid);
  // 人が保留にした案件: 予定は AI を呼ばずに見送りになる
  const a = live("保留にした");
  db().prepare("UPDATE projects SET stage = 'hold' WHERE id = ?").run(a);
  addTrials(planId, [{ project_id: a, question: "見送りで終わる", change: "c", branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null });
  db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, project_id, status) VALUES (?, '00:00', 'improve', ?, 'pending')").run(planId, a);
  saveSettings({ dailyPlan: true, killSwitch: false });
  try {
    await runPlanTasks();
  } finally {
    saveSettings(before);
  }
  const t = db().prepare("SELECT * FROM plan_trials WHERE project_id = ?").get(a) as TrialRow;
  assert.equal(t.status, "expired");
  assert.match(t.result ?? "", /届かなかった/);
});

test("試しの時計（PR #275 の ai-review の指摘）: 列を足すときに、今ある試しを入れた時刻から数える前からある試しにする。もう一度動かしても変わらない", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { SCHEMA, addColumns } = await import("../src/lib/db");
  const conn = new Database(":memory:");
  conn.exec(SCHEMA);
  // 前の形（started_at・legacy_clock がない）の試し
  conn.prepare("INSERT INTO projects (id, title, target, problem, solution, hypothesis, ai_reason, stage, model_id) VALUES (1, 't', 't', 'p', 's', 'h', 'r', 'live', 'claude')").run();
  conn.prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits) VALUES (1, 1, '2026-11-28 06:00:00', 'q', 'c', 'visits', '2026-11-30 06:00:00', 48, 5)").run();
  addColumns(conn);
  const r = () => conn.prepare("SELECT started_at, legacy_clock FROM plan_trials").get();
  assert.deepEqual(r(), { started_at: "2026-11-28 06:00:00", legacy_clock: 1 });
  addColumns(conn);
  assert.deepEqual(r(), { started_at: "2026-11-28 06:00:00", legacy_clock: 1 });
  // 新しく入る試しは、開始待ち・新しい決まり
  conn.prepare("INSERT INTO plan_trials (plan_id, project_id, question, change, metric, judge_at, hours, min_visits) VALUES (2, 1, 'q2', 'c', 'visits', '2026-12-01 06:00:00', 24, 5)").run();
  assert.deepEqual(conn.prepare("SELECT started_at, legacy_clock FROM plan_trials WHERE question = 'q2'").get(), { started_at: null, legacy_clock: 0 });
  conn.close();
});

test("試し（提案箱 #161）: 投稿の専用リンクから来た分と、それ以外を分けて数え、判定に回した時点の投稿分を残す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("内訳");
  addTrials(1, [{ project_id: a, question: "投稿から来る人の利用が出るか", change: "実画面を見せる投稿", metric: "conversions", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  visits(a, DAY0, 15, 15);
  const ins = db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, ?, ?, 'ai', ?)");
  ins.run(a, `split-1-${a}`, utcText(S + H), 2, 0, "実画面1");
  ins.run(a, `split-2-${a}`, utcText(S + 2 * H), 1, 0, "実画面2");
  startTrials(S + 2 * H);
  const [t] = openTrials();
  const s = trialStats(t);
  assert.deepEqual([s.visits, s.conversions, s.postVisits, s.postConversions, s.otherVisits, s.otherConversions], [15, 15, 3, 0, 12, 15]);
  // 判定に回すと、その時点の投稿分を残す。そのあと投稿の累計が増えても、判定の材料は判定の時点の数字のまま
  const now = Date.parse("2026-11-28T23:00:00Z");
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  assert.deepEqual([row(t.id).final_post_visits, row(t.id).final_post_conversions], [3, 0]);
  db().prepare("UPDATE sns_posts SET visits = 9, conversions = 4 WHERE code = ?").run(`split-1-${a}`);
  const text = trialsText(due, now);
  // 投稿は日ごとの数がまだない（取り込み前）ので累計で数え、数える日の中の分を確定できないので「それ以外」は出さない（PR #426 のレビューの指摘）
  assert.match(text, /今の数字: 訪問15・登録\/利用15（うち、この間の投稿の専用リンクから: 訪問3・利用0（判定の時点）（日ごとの数がまだない投稿の今までの累計を含む。数える日の外も入りうるので、それ以外は出さない））/);
  assert.doesNotMatch(text, /」訪問\d+・成果\d+（今までの累計）/, "判定に回した試しには、投稿ごとの累計は出さない");
  // 結論を入れても、判定に回した時点の投稿分は変えない
  assert.equal(applyTrialResults([{ id: t.id, verdict: "unclear", branch: 0, result: "投稿から来た利用が0" }], due, "claude-opus-5-5"), 1);
  assert.deepEqual([row(t.id).final_post_visits, row(t.id).final_post_conversions], [3, 0]);
});

test("試し（提案箱 #161）: 延ばしても下限に届かずに閉じた試しにも、閉じた時点の投稿分を残す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("内訳・閉じる");
  addTrials(1, [{ project_id: a, question: "q", change: "c", judge_after_hours: 24, min_visits: 50, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  visits(a, DAY0, 4, 1);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 6, 1, 'ai', 'a')").run(a, `split-close-${a}`, utcText(S + H));
  startTrials(S + 2 * H);
  const [t] = openTrials();
  assert.equal(trialStats(t).otherVisits, 0, "投稿分が全体より多くても、残りは0より下にしない");
  settleDueTrials(Date.parse("2026-11-28T23:00:00Z"));
  assert.deepEqual(settleDueTrials(Date.parse("2026-11-29T23:00:00Z")), []);
  const r = row(t.id);
  assert.equal(r.status, "expired");
  assert.deepEqual([r.final_post_visits, r.final_post_conversions], [6, 1]);
});

test("試し（PR #320 の ai-review の指摘）: 宣伝の投稿の試しで、見る数字の投稿分が0なら、AIが win と答えても unclear にして残す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("win拒否"), b = live("win通す"), c = live("直しだけ");
  const now = Date.parse("2026-11-28T23:00:00Z");
  addTrials(1, [
    { project_id: a, question: "投稿で使われるか", change: "実画面の投稿", metric: "conversions", judge_after_hours: 24, min_visits: 5, branches: BR },
    { project_id: b, question: "投稿で人が来るか", change: "朝の投稿", metric: "visits", judge_after_hours: 24, min_visits: 5, branches: BR },
  ], { live: new Set([a, b]), model: "claude-opus-5-5", tasks: promo(a, b), focusNeed: null, now: S });
  addTrials(2, [{ project_id: c, question: "最初の画面で使われるか", change: "最初の画面に例を出す", metric: "conversions", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([c]), model: "claude-opus-5-5", tasks: [{ kind: "improve", project_id: c }], focusNeed: null, now: S });
  deliver(1, a, S + H);
  deliver(1, b, S + H);
  deliver(2, c, S + H, { kind: "improve" });
  for (const p of [a, b, c]) visits(p, DAY0, 20, 5);
  const ins = db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, ?, ?, 'ai', 'a')");
  ins.run(a, `nowin-a-${a}`, utcText(S + H), 4, 0); // 利用を見る試しで、投稿からの利用が0
  ins.run(b, `nowin-b-${b}`, utcText(S + H), 4, 0); // 訪問を見る試しで、投稿からの訪問は4（利用は0でも win は通す）
  startTrials(S + 2 * H);
  const due = settleDueTrials(now);
  assert.equal(due.length, 3);
  const id = (p: number) => due.find((t) => t.project_id === p)!.id;
  assert.deepEqual([a, b, c].map((p) => row(id(p)).promo_trial), [1, 1, 0], "宣伝の投稿の試しかを、判定に回したときに残す");
  assert.equal(applyTrialResults([a, b, c].map((p) => ({ id: id(p), verdict: "win", branch: 1, result: "全体の利用が5" })), due, "claude-opus-5-5"), 3);
  assert.equal(row(id(a)).verdict, "unclear");
  assert.match(row(id(a)).result ?? "", /決まりで win を「はっきりしない」にした.*全体の利用が5/);
  assert.equal(row(id(b)).verdict, "win", "見る数字（訪問）の投稿分があれば、win のまま");
  assert.equal(row(id(c)).verdict, "win", "直しだけの試しは、投稿分が0でも win のまま");
  // 効いたかの物差し: 宣伝の投稿の試しで、見る数字の投稿分が0なのに win の試しは0件
  const bad = db().prepare("SELECT COUNT(*) AS n FROM plan_trials WHERE promo_trial = 1 AND verdict = 'win' AND (CASE metric WHEN 'conversions' THEN final_post_conversions ELSE final_post_visits END) = 0").get() as { n: number };
  assert.equal(bad.n, 0);
});

test("試し（PR #320 の ai-review の指摘）: 判定に回したまま翌朝に持ち越した試しは、数字が訂正されて下限を割っても、閉じたり延ばしたりせず、残した投稿分も変えない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("持ち越し");
  addTrials(1, [{ project_id: a, question: "q", change: "c", metric: "conversions", judge_after_hours: 24, min_visits: 10, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  visits(a, DAY0, 12, 2);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 3, 1, 'ai', 'a')").run(a, `carry-${a}`, utcText(S + H));
  startTrials(S + 2 * H);
  const [t] = openTrials();
  assert.equal(settleDueTrials(Date.parse("2026-11-28T23:00:00Z")).length, 1);
  // 朝会が結論を出さなかった。翌朝までに期間の数字が訂正されて下限を割り、投稿の累計も増えた
  db().prepare("UPDATE metrics SET visits = 4 WHERE project_id = ? AND day = ?").run(a, DAY0);
  db().prepare("UPDATE sns_posts SET visits = 9, conversions = 5 WHERE code = ?").run(`carry-${a}`);
  const due = settleDueTrials(Date.parse("2026-11-29T23:00:00Z"));
  assert.deepEqual(due.map((d) => d.id), [t.id], "下限を見直さずに、判定に回す");
  const r = row(t.id);
  assert.deepEqual([r.status, r.extended, r.judge_at], ["open", 0, t.judge_at], "延ばしも閉じもしない");
  assert.deepEqual([r.final_post_visits, r.final_post_conversions], [3, 1]);
  // 下限を確かめたときの全体の数字（訪問12）を残し、判定の材料と最終結果にも、訂正後の数字（訪問4）ではなくその数字を使う（PR #320 の ai-review の指摘）
  assert.deepEqual([r.final_visits, r.final_conversions], [12, 2]);
  const text = trialsText(due, Date.parse("2026-11-29T23:00:00Z"));
  // 投稿は日ごとの数がまだない（取り込み前）ので、累計を含むと書いて「それ以外」は出さない（PR #426 のレビューの指摘）
  assert.match(text, /今の数字: 訪問12・登録\/利用2（うち、この間の投稿の専用リンクから: 訪問3・利用1（判定の時点）（日ごとの数がまだない投稿の今までの累計を含む。/);
  assert.doesNotMatch(text, /訪問4・/);
  assert.equal(applyTrialResults([{ id: t.id, verdict: "win", branch: 1, result: "利用が2" }], due, "claude-opus-5-5"), 1);
  const d = row(t.id);
  assert.deepEqual([d.status, d.verdict, d.final_visits, d.final_conversions, d.final_post_visits, d.final_post_conversions], ["decided", "win", 12, 2, 3, 1]);
});

test("試し（提案箱 #221）: 夜に投稿した当日の投稿分は、数える日の外として別に出し、「それ以外」を0に押しつぶさない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("夜の投稿");
  addTrials(1, [{ project_id: a, question: "夜の投稿から利用が出るか", change: "夜に実画面を見せる投稿", metric: "conversions", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  const night = S + 13 * H; // 11/28 21:03（日本時間）。昼以降なので、翌日から数える
  deliver(1, a, night);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', '夜の実画面')").run(a, `night-${a}`, utcText(night));
  startTrials(night + H);
  const [t] = openTrials();
  const w = trialWindow(t)!;
  assert.equal(w.from, "2026-11-29");
  // 全体は数える日だけ（当日の訪問は metrics にあっても数えない）
  visits(a, DAY0, 4, 1);
  visits(a, w.from, 6, 1);
  const views = [
    { visitor_id: "a", day: DAY0, source: `night-${a}` },
    { visitor_id: "b", day: DAY0, source: `night-${a}` },
    { visitor_id: "c", day: DAY0, source: `night-${a}` },
    { visitor_id: "d", day: w.from, source: `night-${a}` },
    { visitor_id: "e", day: w.from, source: `night-${a}` },
    { visitor_id: "f", day: "2026-12-31", source: `night-${a}` }, // 数える日のあと（判定のあと）の訪問も数えない
  ];
  attributePosts(a, views, [{ visitor_id: "a", day: DAY0 }]);
  assert.deepEqual(db().prepare("SELECT visits, conversions FROM sns_posts WHERE code = ?").get(`night-${a}`), { visits: 6, conversions: 1 }, "投稿ごとの累計はこれまでどおり");
  const s = trialStats(t);
  assert.deepEqual([s.visits, s.postVisits, s.otherVisits, s.sameDayVisits], [6, 2, 4, 3], "当日の3人を投稿分に入れると、それ以外が 6−5=1 になる（前は累計6人で0に切り上げていた）");
  assert.deepEqual([s.conversions, s.postConversions, s.otherConversions, s.sameDayConversions], [1, 0, 1, 1]);
  // 取り込むたびに作り直す（同じ日の行がぶつからない）
  attributePosts(a, views, [{ visitor_id: "a", day: DAY0 }]);
  assert.equal(trialStats(t).sameDayVisits, 3);
  // 判定に回す前の朝会の材料: 投稿ごとの数字も数える日の中の分（判定のあとの f は入らない。PR #426 のレビューの指摘）
  assert.match(trialsText([], Date.parse(t.judge_at.replace(" ", "T") + "Z") - 2 * 24 * H), /x「夜の実画面」訪問2・成果0（数える日の中）/);

  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  const text = trialsText(due, now);
  assert.match(text, /うち、この間の投稿の専用リンクから: 訪問2・利用0（判定の時点）／それ以外: 訪問4・利用1／投稿の当日（数える日の外）: 訪問3・利用1/);
  assert.deepEqual([row(t.id).final_same_visits, row(t.id).final_same_conversions], [3, 1], "当日の分も判定に回した時点で残す");
  // 判定に回したあと（持ち越すあいだ）に取り込み直して当日の利用が消えても、残した当日の分で見る（PR #426 のレビューの指摘）
  attributePosts(a, views, []);
  assert.equal(trialStats(t).sameDayConversions, 0);
  assert.match(trialsText(due, now), /投稿の当日（数える日の外）: 訪問3・利用1/);
  // 数える日の中の投稿分の利用が0でも、当日の利用があれば、win は今までどおり残す（勝ちの判定を前より厳しくしない）
  assert.equal(applyTrialResults([{ id: t.id, verdict: "win", branch: 1, result: "投稿から利用が出た" }], due, "claude-opus-5-5"), 1);
  assert.equal(row(t.id).verdict, "win");
});

test("試し（PR #426 のレビューの指摘）: 前の形で残した投稿分（当日も含む累計）は、それ以外と当日の分を出さず、NO_POST_WIN も残した累計で見る", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("前の形");
  addTrials(1, [{ project_id: a, question: "前の形の試し", change: "投稿", metric: "visits", judge_after_hours: 24, min_visits: 5, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  const night = S + 13 * H;
  deliver(1, a, night);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', '前の形')").run(a, `old-${a}`, utcText(night));
  startTrials(night + H);
  const [t] = openTrials();
  // 判定に回した時点で、前の形（当日も含む累計）で残した（final_same_* は空）
  db().prepare("UPDATE plan_trials SET final_visits = 6, final_conversions = 1, final_post_visits = 5, final_post_conversions = 1, promo_trial = 1 WHERE id = ?").run(t.id);
  attributePosts(a, [{ visitor_id: "a", day: DAY0, source: `old-${a}` }, { visitor_id: "b", day: trialWindow(t)!.from, source: `old-${a}` }], []);
  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  const text = trialsText(due, now);
  assert.match(text, /うち、この間の投稿の専用リンクから: 訪問5・利用1（判定の時点の今までの累計。数える日の外も含むので、それ以外は出さない）/);
  assert.doesNotMatch(text, /それ以外: 訪問/);
  assert.doesNotMatch(text, /投稿の当日/);
  assert.equal(applyTrialResults([{ id: t.id, verdict: "win", branch: 1, result: "投稿から来た" }], due, "claude-opus-5-5"), 1);
  const d = row(t.id);
  assert.deepEqual([d.verdict, d.final_post_visits, d.final_same_visits], ["win", 5, null], "前の形の行に、あとから今の当日の分を足さない");
});

test("試し（PR #426 のレビューの指摘）: 複数の投稿を踏んだ人の同じ利用は1回だけ数え、投稿に来る前の利用は投稿分に入れない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("2つの投稿");
  addTrials(1, [{ project_id: a, question: "2つの投稿から利用が出るか", change: "投稿2つ", metric: "conversions", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  const morning = S + H; // 11/28 9:03（日本時間）。昼より前なので、当日から数える
  deliver(1, a, morning);
  for (const c of ["p1", "p2"]) db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', ?)").run(a, `${c}-${a}`, utcText(morning), c);
  startTrials(morning + H);
  const [t] = openTrials();
  const w = trialWindow(t)!;
  assert.equal(w.from, DAY0);
  // 全体: 訪問3（x が2つの投稿から・z が p1 から）、利用2（x の1回と、投稿を踏んでいない y の1回）
  visits(a, DAY0, 3, 2);
  const views = [
    { visitor_id: "x", day: DAY0, source: `p1-${a}` },
    { visitor_id: "x", day: DAY0, source: `p2-${a}` },
    { visitor_id: "z", day: DAY0, source: `p1-${a}` },
  ];
  // z は、投稿の前の日に利用していた（前からの利用者）
  attributePosts(a, views, [{ visitor_id: "x", day: DAY0 }, { visitor_id: "y", day: DAY0 }, { visitor_id: "z", day: "2026-11-20" }]);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM sns_post_hits WHERE day < ?").get(DAY0) as { n: number }).n, 0, "投稿に来る前の利用は入れない");
  const s = trialStats(t);
  assert.deepEqual([s.postVisits, s.otherVisits], [3, 0]);
  assert.deepEqual([s.postConversions, s.otherConversions, s.sameDayConversions], [1, 1, 0], "x の1回の利用を2つの投稿で2回数えない");
  assert.deepEqual(s.posts.map((p) => [p.angle, p.visits, p.conversions, p.cumulative]), [["p1", 2, 1, false], ["p2", 1, 1, false]], "投稿ごとの数字は、それぞれの投稿の分");
});

test("試し（PR #426 のレビューの指摘）: 午前に届いて当日から数える試しでは、試しを作った前の日の投稿分を「投稿の当日」に入れず、それだけで win を通さない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("翌朝に届く");
  addTrials(1, [{ project_id: a, question: "翌朝に届いた変更で利用が出るか", change: "投稿と直し", metric: "conversions", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  // 試しを作った日（11/28）の夜に同じ案件の投稿が出て、変更が届いたのは翌朝（11/29 9:03。昼より前なので、11/29 から数える）
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', '前の日の投稿')").run(a, `prev-${a}`, utcText(S + 13 * H));
  const next = S + 25 * H;
  deliver(1, a, next);
  startTrials(next + H);
  const [t] = openTrials();
  const w = trialWindow(t)!;
  assert.equal(w.from, "2026-11-29");
  visits(a, w.from, 5, 0);
  // 前の日（11/28）の利用は、数える日にも投稿の当日にも入らない
  attributePosts(a, [{ visitor_id: "a", day: DAY0, source: `prev-${a}` }, { visitor_id: "b", day: w.from, source: `prev-${a}` }], [{ visitor_id: "a", day: DAY0 }]);
  const s = trialStats(t);
  assert.deepEqual([s.postVisits, s.postConversions, s.sameDayVisits, s.sameDayConversions], [1, 0, 0, 0]);
  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  assert.doesNotMatch(trialsText(due, now), /投稿の当日/);
  assert.equal(applyTrialResults([{ id: t.id, verdict: "win", branch: 1, result: "利用が出た" }], due, "claude-opus-5-5"), 1);
  assert.equal(row(t.id).verdict, "unclear", "前の日の利用だけで NO_POST_WIN を避けない");
});

test("試し（PR #426 のレビューの指摘）: 全体の数字を残す前の形で投稿分だけ残した試しは、残した投稿分で NO_POST_WIN を見る", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("投稿分だけ残した");
  addTrials(1, [{ project_id: a, question: "投稿分だけ残した試し", change: "投稿", metric: "conversions", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  const night = S + 13 * H;
  deliver(1, a, night);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', '投稿分だけ')").run(a, `postonly-${a}`, utcText(night));
  startTrials(night + H);
  const [t] = openTrials();
  // 判定に回した時点で、投稿分だけを残した（final_visits と final_same_* は空。提案箱 #161 の形）。そのあとの取り込みで投稿からの利用は0になった
  db().prepare("UPDATE plan_trials SET final_post_visits = 2, final_post_conversions = 1 WHERE id = ?").run(t.id);
  attributePosts(a, [{ visitor_id: "a", day: trialWindow(t)!.from, source: `postonly-${a}` }], []);
  assert.equal(trialStats(t).postConversions, 0);
  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  assert.equal(applyTrialResults([{ id: t.id, verdict: "win", branch: 1, result: "投稿から利用が出た" }], due, "claude-opus-5-5"), 1);
  const d = row(t.id);
  assert.deepEqual([d.verdict, d.final_post_conversions, d.final_same_conversions], ["win", 1, null], "残した投稿の利用1件で見て、前の形に当日の分を足さない");
});

test("試し（PR #426 のレビューの指摘）: 投稿分だけ残した前の形は、/plan と朝会で残した投稿分と累計の注記だけを書き、それ以外と当日の分を書かない", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("投稿分だけ・表示");
  addTrials(1, [{ project_id: a, question: "投稿分だけ残した試しの表示", change: "投稿", metric: "visits", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 'ai', '表示')").run(a, `postonly-view-${a}`, utcText(S + H));
  startTrials(S + 2 * H);
  const [t] = openTrials();
  visits(a, DAY0, 6, 0);
  db().prepare("UPDATE plan_trials SET final_post_visits = 4, final_post_conversions = 1 WHERE id = ?").run(t.id);
  const r = row(t.id);
  assert.equal(keptStats(r), null, "全体の数字がないので keptStats は使えない");
  const want = "うち、この間の投稿の専用リンクから: 訪問4・利用1（判定の時点の今までの累計。数える日の外も含むので、それ以外は出さない）";
  assert.equal(keptPostOnlyText(r), want);
  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  const text = trialsText(due, now);
  assert.ok(text.includes(want), "朝会にも残した投稿分を書く");
  assert.doesNotMatch(text, /それ以外: 訪問|投稿の当日/);
  // 全体の数字も残した新しい形には使わない
  db().prepare("UPDATE plan_trials SET final_visits = 6 WHERE id = ?").run(t.id);
  assert.equal(keptPostOnlyText(row(t.id)), null);
});

test("試し（PR #426 のレビューの指摘）: 日ごとの数がまだない投稿の累計を含めたときは、それ以外を出さず、判定に回すときに含めたことも残す", () => {
  db().exec("DELETE FROM plan_trials; DELETE FROM plan_tasks");
  const a = live("累計を含む");
  addTrials(1, [{ project_id: a, question: "累計を含む試し", change: "投稿", metric: "visits", judge_after_hours: 24, min_visits: 1, branches: BR }], { live: new Set([a]), model: "claude-opus-5-5", tasks: promo(a), focusNeed: null, now: S });
  deliver(1, a, S + H);
  // 取り込み前の投稿（日ごとの数がない）。累計の3人は、数える日の外の訪問かもしれない。期間内の全体は6人
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, visits, conversions, author, angle) VALUES (?, 'x', ?, 't', 'posted', ?, 3, 0, 'ai', '取り込み前')").run(a, `cum-${a}`, utcText(S + H));
  startTrials(S + 2 * H);
  const [t] = openTrials();
  visits(a, DAY0, 6, 0);
  const s = trialStats(t);
  assert.deepEqual([s.postVisits, s.cumulative], [3, true], "NO_POST_WIN のために累計は投稿分に残す");
  const now = Date.parse(t.judge_at.replace(" ", "T") + "Z") + H;
  const due = settleDueTrials(now);
  assert.equal(due.length, 1);
  assert.equal(row(t.id).final_post_cumulative, 1, "累計を含めたことを残す");
  // そのあと取り込んで、期間の中の投稿からの訪問は0だった。残した内訳は、累計を含むと書いたまま
  attributePosts(a, [{ visitor_id: "x", day: "2026-11-20", source: `cum-${a}` }], []);
  assert.equal(trialStats(t).cumulative, false);
  const text = trialsText(due, now);
  assert.match(text, /訪問3・利用0（判定の時点）（日ごとの数がまだない投稿の今までの累計を含む。数える日の外も入りうるので、それ以外は出さない）/);
  assert.doesNotMatch(text, /それ以外: 訪問/);
  assert.equal(applyTrialResults([{ id: t.id, verdict: "unclear", branch: 0, result: "分からない" }], due, "claude-opus-5-5"), 1);
  const k = keptStats(row(t.id))!;
  assert.equal(k.cumulative, true);
  assert.doesNotMatch(keptSplitText(k), /それ以外: 訪問/, "/plan にも「それ以外」を出さない");
});
