import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { diaryPrompt } from "../src/lib/diary";
import { pauseRuleFor, recordPauseProjects, recordPauseRule, type PlanRow } from "../src/lib/plan";
import { jstDay } from "../src/lib/sns";

// 日報の材料: 朝会が新しい案件づくりを休んだ日も、「広がる」は別の枠で作る決まり（12/2 に運営者が決めた）と、今日作った案件のねらいを渡す（提案箱 #167）
// 12/4 の日報は、決まりどおりに作った「広がる」の2件を「休む方針なのに作った」と失敗に書いた

const plan = (pause: boolean, extra: Record<string, unknown> = {}) => {
  const day = `diary-${Math.random().toString(36).slice(2, 8)}`;
  const content = { focus: "今ある案件の集客", bottleneck: "reach", goals: [], pause_reason: pause ? "届かない案件を増やさない" : "", ...extra };
  const id = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content, pause_new) VALUES (?, 'm', ?, ?)").run(day, JSON.stringify(content), pause ? 1 : 0).lastInsertRowid);
  return db().prepare("SELECT * FROM daily_plans WHERE id = ?").get(id) as PlanRow;
};
const noRule = () => db().prepare("DELETE FROM settings WHERE key = 'pauseRules'").run();
const rule = (spread: boolean, hot = false, reason = "届かない案件を増やさない") => {
  noRule();
  recordPauseRule({ reason, spread_on_pause: spread, hot, passed: spread && !hot }, jstDay());
};
const project = (title: string, aim: string | null, published: boolean) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, aim, published_at) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)")
    .run(title, aim, published ? new Date().toISOString().replace("T", " ").slice(0, 19) : null).lastInsertRowid);

test("日報: 休む日に「広がる」の案件を作ったら、休む理由・「広がる」は別の枠で作る決まり・作った案件のねらいがプロンプトに入る", () => {
  const id = project("雪だるま診断", "spread", true);
  rule(true);
  const { system, user } = diaryPrompt(jstDay(), plan(true));
  assert.match(user, /新しい案件づくり: 休む（届かない案件を増やさない）/);
  assert.match(user, /休む日も「広がる」の案件は別の枠で、枠が空いていれば作る（当たりの兆しで集中する日は作らない。12\/2 に運営者が決めた）/);
  assert.match(user, new RegExp(`#${id}「雪だるま診断」ねらい: 広がる（作成・公開）`));
  assert.match(system, /運営者が決めた決まりどおりに動いたこと.*失敗や方針違いとして書かない。決まりを変える提案を tomorrow に書かない/);
});

test("日報: まだ公開していない案件は、番号と題名を渡さず、ねらいごとの件数だけ渡す（案件を作った出来事からも題名が出ない）", () => {
  const id = project("ひみつの占い", "spread", false);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'ai', 'idea', ?)").run(id, "アイデアを提案: ひみつの占い（ツール・広がる・通常モード）");
  noRule();
  const { system, user } = diaryPrompt(jstDay(), plan(true));
  assert.doesNotMatch(system + user, /ひみつの占い/);
  assert.doesNotMatch(user, new RegExp(`#${id}「`));
  assert.match(user, /まだ公開していない案件 \d+件 ねらい: 広がる（作成。題名はまだ出さない）/);
});

test("日報: 決まりは、毎日の自動実行が可否を決めた時点の記録を使う（記録でオフなら書かず、記録がなければ書かない）。休まない日は「休まない」と書く", () => {
  rule(false);
  assert.doesNotMatch(diaryPrompt(jstDay(), plan(true)).user, /別の枠で/);
  noRule();
  assert.doesNotMatch(diaryPrompt(jstDay(), plan(true)).user, /別の枠で/);
  const { user } = diaryPrompt(jstDay(), plan(false));
  assert.match(user, /新しい案件づくり: 休まない/);
  assert.doesNotMatch(user, /別の枠で/);
});

test("日報: 当たりの兆しで集中する日だったと記録されていれば、「広がる」も休むと書く", () => {
  rule(true, true);
  const { user } = diaryPrompt(jstDay(), plan(true));
  assert.match(user, /今日は当たりの兆しで集中する日なので「広がる」も休む/);
});

test("日報: 決まりを記録したあとに今日の計画を作り直しても（休む理由が変わる・休まなくなる）、実行時の休む理由と決まりを渡す", () => {
  rule(true, false, "実行した時点の理由");
  // 作り直した計画: 中身が置き換わり、休まない計画になった
  const { user } = diaryPrompt(jstDay(), plan(false, { pause_reason: "" }));
  assert.match(user, /新しい案件づくり: 休む（実行した時点の理由）/);
  assert.match(user, /休む日も「広がる」の案件は別の枠で/);
});

test("日報: 設定オンで「広がる」を作ったあと、設定オフ（または当たりの兆し）で同じ日に動き直して止まっても、作ったときの決まりを渡す", () => {
  for (const later of [{ spread_on_pause: false, hot: false }, { spread_on_pause: true, hot: true }]) {
    noRule();
    const id = project("朝の広がる", "spread", true);
    const first = { reason: "届かない案件を増やさない", spread_on_pause: true, hot: false };
    recordPauseRule({ ...first, passed: true }, jstDay());
    recordPauseProjects([id], first, jstDay());
    // あとの実行: 休む判断で止まる
    recordPauseRule({ reason: "届かない案件を増やさない", ...later, passed: false }, jstDay());
    const { user } = diaryPrompt(jstDay(), plan(true));
    assert.match(user, /休む日も「広がる」の案件は別の枠で、枠が空いていれば作る/);
    assert.doesNotMatch(user, /今日は当たりの兆しで集中する日なので/);
    assert.match(user, new RegExp(`#${id}「朝の広がる」ねらい: 広がる（作成・公開。作ったとき: 休む日（届かない案件を増やさない）の「広がる」は別の枠で作る決まりで作成）`));
  }
});

test("日報: 日付の記録が上書きされても（休まない実行のあと）、案件ごとの作成時の決まりを渡す", () => {
  noRule();
  const id = project("昼の広がる", "spread", false);
  const pausedRule = { reason: "届かない案件を増やさない", spread_on_pause: true, hot: false };
  recordPauseRule({ ...pausedRule, passed: true }, jstDay());
  recordPauseProjects([id], pausedRule, jstDay());
  recordPauseRule({ reason: null, spread_on_pause: false, hot: false, passed: true }, jstDay());
  const { user } = diaryPrompt(jstDay(), plan(true));
  assert.match(user, /新しい案件づくり: 休まない/);
  assert.match(user, /休む日も「広がる」の案件は別の枠で/);
  assert.match(user, /まだ公開していない案件 1件 ねらい: 広がる（作成。作ったとき: 休む日（届かない案件を増やさない）の「広がる」は別の枠で作る決まりで作成。題名はまだ出さない）/);
  noRule();
});

test("日報: 休んで止まったあと、計画を休まないに作り直して進んだら「休まない」。休まずに進んだあと、休む計画で止まっても「休まない」のまま", () => {
  noRule();
  recordPauseRule({ reason: "朝の理由", spread_on_pause: false, hot: false, passed: false }, jstDay());
  recordPauseRule({ reason: null, spread_on_pause: false, hot: false, passed: true }, jstDay());
  assert.match(diaryPrompt(jstDay(), plan(true)).user, /新しい案件づくり: 休まない/);
  noRule();
  recordPauseRule({ reason: null, spread_on_pause: true, hot: false, passed: true }, jstDay());
  recordPauseRule({ reason: "作り直した計画の理由", spread_on_pause: true, hot: false, passed: true }, jstDay());
  recordPauseRule({ reason: "作り直した計画の理由", spread_on_pause: false, hot: false, passed: false }, jstDay());
  const { user } = diaryPrompt(jstDay(), plan(true));
  assert.match(user, /新しい案件づくり: 休まない/);
  assert.doesNotMatch(user, /作り直した計画の理由/);
  noRule();
});

test("計画: recordPauseRule は日付ごとに残し、同じ日は同じか強い記録で上書きし（止まった実行は進んだ実行を上書きしない）、14日分だけ残す", () => {
  noRule();
  for (let i = 1; i <= 15; i++) recordPauseRule({ reason: `r${i}`, spread_on_pause: true, hot: false, passed: false }, `2000-01-${String(i).padStart(2, "0")}`);
  recordPauseRule({ reason: "r15b", spread_on_pause: false, hot: true, passed: false }, "2000-01-15");
  assert.equal(pauseRuleFor("2000-01-01"), null);
  assert.deepEqual(pauseRuleFor("2000-01-02"), { reason: "r2", spread_on_pause: true, hot: false, passed: false });
  assert.deepEqual(pauseRuleFor("2000-01-15"), { reason: "r15b", spread_on_pause: false, hot: true, passed: false });
  recordPauseRule({ reason: "r14p", spread_on_pause: true, hot: false, passed: true }, "2000-01-14");
  recordPauseRule({ reason: "r14s", spread_on_pause: false, hot: false, passed: false }, "2000-01-14");
  assert.deepEqual(pauseRuleFor("2000-01-14"), { reason: "r14p", spread_on_pause: true, hot: false, passed: true });
  noRule();
});
