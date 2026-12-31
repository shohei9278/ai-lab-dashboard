import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { buildDigest, diaryFinal, maybeDailyDigest } from "../src/lib/notify";
import { diaryNumbers, diaryPrompt, writeDiaryIfDue, type DiaryContent } from "../src/lib/diary";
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

// 日報は書いた時点の訪問・利用を保存する（12/20 までは22時に書いていた）。夜に公開した作品の訪問は22時以降に集まるので、翌日以降は確定の数字を出し、書いた時点の数字を添える（提案箱 #259。12/17 は日報が195人、確定は566人）
test("日報: 書いたあとに同じ日の訪問が増えたら、翌日以降は確定の数字を出し、書いた時点の数字も添える。今日は保存した数字のまま", () => {
  const day = "2020-03-17";
  const pid = project("夜の公開", "spread", true);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, 195, 10, 'real')").run(pid, day);
  const numbers: DiaryContent["numbers"] = { done: 1, total: 1, visits: 195, conversions: 10, predictedVisits: 180, predictedConversions: null, bottleneck: "届く", at: "2020-03-17T13:05:00.000Z" };
  const row = { day, created_at: "2020-03-17 13:05:00", content: JSON.stringify({ headline: "", did: [], learned: [], failed: [], tomorrow: "", numbers }) };
  // 書いた時点と同じなら、添えない
  assert.deepEqual(diaryNumbers(row, "2020-03-18"), { visits: 195, conversions: 10, written: null });
  // 22時以降に訪問が増えた（metrics は同じ日の行が増える・上書きされる）
  db().prepare("UPDATE metrics SET visits = 566, signups = 522 WHERE project_id = ? AND day = ?").run(pid, day);
  assert.deepEqual(diaryNumbers(row, "2020-03-18"), { visits: 566, conversions: 522, written: { visits: 195, conversions: 10, hour: 22 } });
  // 今日の日報は今までどおり
  assert.deepEqual(diaryNumbers(row, day), { visits: 195, conversions: 10, written: null });
  // 書いた時刻を残す前の日報は、行を作った時刻で代える
  const old = { ...row, content: JSON.stringify({ headline: "", did: [], learned: [], failed: [], tomorrow: "", numbers: { ...numbers, at: undefined } }) };
  assert.equal(diaryNumbers(old, "2020-03-18").written?.hour, 22);
});

test("日報: プロンプトの「朝の予想 → 実測」に、書いた時刻と0時までの分は入っていないことを書く", () => {
  const { user } = diaryPrompt(jstDay(), plan(false, { prediction: { visits: 10, conversions: 1 } }));
  assert.match(user, /朝の予想: 訪問10人・登録\/利用1人 → 実測 訪問\d+人・登録\/利用\d+人（\d{2}時\d{2}分の時点。0時までの分は入っていない）/);
});

test("日報: プロンプトの時刻と、保存する書いた時刻は、AIを呼ぶ前の同じ時点のもの（PR #496 の ai-review の指摘）", () => {
  const now = new Date("2020-03-17T13:05:00.000Z");
  const { user, at } = diaryPrompt(jstDay(), plan(false, { prediction: { visits: 10, conversions: 1 } }), now);
  assert.equal(at, now.toISOString());
  assert.match(user, /（22時05分の時点。0時までの分は入っていない）/);
});

// 12/20 から、日報は0時すぎに前の日の分を書く（22時に書くと、夜に公開・投稿した作品の訪問が入らなかったため。12/20 に運営者が決めた）
test("日報: その日が終わってから書くとき（0時すぎに前の日の分）は、確定の数字だと書く", () => {
  const { user } = diaryPrompt("2020-03-17", plan(false, { prediction: { visits: 10, conversions: 1 } }), new Date("2020-03-17T15:10:00.000Z"));
  assert.match(user, /（その日の確定の数字）/);
  assert.doesNotMatch(user, /0時までの分は入っていない/);
});

test("まとめ: その日（日本時間）の出来事だけを数え、見出しにその日の日付を出す", () => {
  const id = project("まとめの作品", "spread", true);
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'publish', 'm', '2020-03-17 10:00:00')").run(id); // 日本時間 3/17 19時
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'publish', 'm', '2020-03-17 16:00:00')").run(id); // 日本時間 3/18 1時
  const d17 = buildDigest("2020-03-17");
  assert.match(d17, /1日のまとめ\*\*（2020\/03\/17）/);
  assert.match(d17, /・公開: まとめの作品\n/);
  assert.match(buildDigest("2020-03-16"), /・公開: なし/);
});

test("まとめ: 0時すぎに前の日の分を1回だけ送る。送った日より前の日は送らない", async () => {
  const keep = { url: process.env.NOTIFY_WEBHOOK_URL, fetch: globalThis.fetch, s: getSettings() };
  const sent: string[] = [];
  process.env.NOTIFY_WEBHOOK_URL = "https://discord.example/webhook";
  globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => { sent.push(String(init?.body ?? "")); return new Response("ok", { status: 200 }); }) as typeof fetch;
  saveSettings({ lastDigest: "2020-03-16", dailyReport: false });
  try {
    await maybeDailyDigest("2020-03-17");
    assert.equal(sent.length > 0, true);
    assert.match(sent.join(""), /2020\/03\/17/);
    assert.equal(getSettings().lastDigest, "2020-03-17");
    const n = sent.length;
    await maybeDailyDigest("2020-03-17");
    await maybeDailyDigest("2020-03-16");
    assert.equal(sent.length, n);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.url === undefined) delete process.env.NOTIFY_WEBHOOK_URL; else process.env.NOTIFY_WEBHOOK_URL = keep.url;
    saveSettings({ lastDigest: keep.s.lastDigest, dailyReport: keep.s.dailyReport });
  }
});

test("日報: 朝の予想がない日も、実測の数字と確定・途中の注記を渡す（PR #499 の ai-review の指摘）", () => {
  const { user } = diaryPrompt("2020-03-17", plan(false), new Date("2020-03-17T15:10:00.000Z"));
  assert.match(user, /朝の予想: なし（実測 訪問\d+人・登録\/利用\d+人（その日の確定の数字））/);
});

test("日報: その日のうちに書いた途中の日報は確定とみなさない。書いた時刻のない前の日報は確定とみなす（PR #499 の ai-review の指摘）", () => {
  const put = (day: string, at?: string) => db().prepare("INSERT INTO daily_reports (day, model_id, content, note_title, note_body, images) VALUES (?, 'm', ?, '', '', '[]') ON CONFLICT(day) DO UPDATE SET content = excluded.content")
    .run(day, JSON.stringify({ headline: "h", did: [], learned: [], failed: [], tomorrow: "", numbers: { done: 0, total: 0, visits: 1, conversions: 1, predictedVisits: null, predictedConversions: null, bottleneck: "b", ...(at ? { at } : {}) } }));
  put("2020-04-01", "2020-04-01T05:00:00.000Z"); // 日本時間 4/1 14時（その日のうち）
  assert.equal(diaryFinal("2020-04-01"), false);
  put("2020-04-01", "2020-04-01T15:05:00.000Z"); // 日本時間 4/2 0時5分
  assert.equal(diaryFinal("2020-04-01"), true);
  put("2020-04-02");
  assert.equal(diaryFinal("2020-04-02"), true);
  assert.equal(diaryFinal("2020-04-03"), false);
});

// 毎日の計画がオフだと計画がなく、日報は何も残さず止まっていた（12/25 の日報がなかった。提案箱 #308）
test("日報: 計画がない日は書かず、その日について diary-skip を1回だけ残す（AIは呼ばない）", async () => {
  const s = getSettings();
  saveSettings({ dailyReport: true, killSwitch: false, dailyPlan: false });
  try {
    const day = "2019-11-01";
    const count = () => (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'diary-skip' AND message LIKE ?").get(`%${day}の日報%`) as { n: number }).n;
    await writeDiaryIfDue(day);
    await writeDiaryIfDue(day);
    assert.equal(count(), 1);
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM daily_reports WHERE day = ?").get(day) as { n: number }).n, 0);
    // 別の日は別に残す
    await writeDiaryIfDue("2019-11-02");
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'diary-skip' AND message LIKE '%2019-11-02の日報%'").get() as { n: number }).n, 1);
    // 日報がオフなら残さない
    saveSettings({ dailyReport: false });
    await writeDiaryIfDue("2019-11-03");
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'diary-skip' AND message LIKE '%2019-11-03の日報%'").get() as { n: number }).n, 0);
  } finally {
    saveSettings({ dailyReport: s.dailyReport, killSwitch: s.killSwitch, dailyPlan: s.dailyPlan });
  }
});
