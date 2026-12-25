import "./setup";
import { saveSettings as setPromoSettings } from "../src/lib/db";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { VIDEO_ON_DEMAND_PER_DAY, checkTextOnly, createPlan, mediaPromoRule, parseTextOnly, xPlayTextOnly } from "../src/lib/plan";
import { logEvent } from "../src/lib/loop";
import { safetyQuota } from "../src/lib/sns";
import { postStatsText, xPlayTextOnlyLine } from "../src/lib/postStats";

// このファイルは、公開のあとの宣伝（計画・新しい話・眠っている作品の枠・更新のお知らせ）の決まりを確かめる。宣伝を公開したときだけにする設定（12/24 から初めはオン）は外して確かめる
setPromoSettings({ promoLaunchOnly: false });

// 遊ぶツールの X の宣伝は、動画付きを既定にする。文字だけで出すときは理由が要る（提案箱 #227）

// 公開したばかり（新作の日）にしておく（宣伝は、新作の日と新しい話があるときだけ。promoNews.ts）
const project = (title: string, aim: string | null, kind = "tool") =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, public_slug, published_at) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, ?, ?, datetime('now', '-1 hours'))")
    .run(title, kind, aim, `xv-${Math.random().toString(36).slice(2, 10)}`).lastInsertRowid);
let code = 0;
// 投稿の時刻は2日前にする（直近14日の割合には入り、X の安全装置が数える直近24時間には入らない）。
// 前は「ちょうど24時間前」で、安全装置の数の境目に乗り、テストの途中で24時間の外に出て、残りの枠が増えることがあった（CI でたまに落ちた）
const post = (projectId: number, platform: string, media: string | null, visits: number) =>
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, post_url, visits, conversions, media) VALUES (?, ?, ?, 't', 'posted', datetime('now', '-2 days'), 'https://x.com/a/status/1', ?, 0, ?)")
    .run(projectId, platform, `xv${++code}`, visits, media);

function withVideoOn<T>(fn: () => T): T {
  const keep = getSettings();
  const keepKey = process.env.BUFFER_API_KEY;
  process.env.BUFFER_API_KEY = "test-key";
  saveSettings({ autoPost: true, promoOff: "", killSwitch: false });
  try {
    return fn();
  } finally {
    if (keepKey === undefined) delete process.env.BUFFER_API_KEY; else process.env.BUFFER_API_KEY = keepKey;
    saveSettings({ autoPost: keep.autoPost, promoOff: keep.promoOff, killSwitch: keep.killSwitch });
  }
}

test("X×遊ぶツールの文字だけの割合: 添付の型が分かる投稿で割り、ほかの場所・型は数えない", () => {
  assert.match(xPlayTextOnlyLine(), /添付の型が分かる投稿はまだない/);
  const play = project("割合の遊ぶツール", "spread");
  const useful = project("割合の役立つツール", "useful");
  post(play, "x", "none", 1);
  post(play, "x", "none", 1);
  post(play, "x", "none", 0);
  post(play, "x", "video", 3);
  post(play, "x", null, 0);
  post(play, "threads", "none", 1);
  post(useful, "x", "none", 1);
  assert.equal(xPlayTextOnlyLine(), "X×遊ぶツールの、文字だけの投稿の割合（直近14日）: 75%（文字だけ 3件・動画 1件。ほかに添付の記録なし 1件）");
  // 朝会・週の会議の材料（効いた手の集計）にも入る
  assert.ok(postStatsText().includes("X×遊ぶツールの、文字だけの投稿の割合（直近14日）: 75%"));
});

test("遊ぶツールの X の宣伝を文字だけで出す予定か: 動画を自動で付けられる日の、遊ぶツール・X・画像や動画なしだけ", () => {
  const play = project("判定の遊ぶツール", "spread");
  const useful = project("判定の役立つツール", "useful");
  const t = (o: Partial<{ kind: string; platform: string; project_id: number; angle: string }>) => ({ kind: "promo", platform: "x", project_id: play, angle: "遊び方を紹介", ...o });
  withVideoOn(() => {
    assert.equal(xPlayTextOnly(t({})), true);
    assert.equal(xPlayTextOnly(t({ angle: "遊ぶ様子の動画で紹介" })), false);
    assert.equal(xPlayTextOnly(t({ angle: "結果画面のスクショで紹介" })), false); // 画像の宣伝は、文字だけではない
    assert.equal(xPlayTextOnly(t({ platform: "threads" })), false);
    assert.equal(xPlayTextOnly(t({ project_id: useful })), false);
    assert.equal(xPlayTextOnly(t({ kind: "plain" })), false);
    // 計画の指示に、動画付きを既定にする決まりが入る
    assert.match(mediaPromoRule(), /遊ぶツールの案件を X で宣伝するときは、動画付きを既定にする[^]*text_only_reason/);
  });
  // 動画を自動で付けられない日は、文字だけが当たり前なので理由を求めない
  const keepKey = process.env.BUFFER_API_KEY;
  delete process.env.BUFFER_API_KEY;
  try {
    assert.equal(xPlayTextOnly(t({})), false);
    assert.doesNotMatch(mediaPromoRule(), /動画付きを既定にする/);
  } finally {
    if (keepKey !== undefined) process.env.BUFFER_API_KEY = keepKey;
  }
});

test("文字だけの例外: 種別がない・根拠を記録や数字で確かめられないものは通さない", () => {
  const p = project("例外の遊ぶツール", "spread");
  // 種別がない（自由記述だけ）は通さない
  assert.deepEqual(checkTextOnly(p, "文章のほうが伝わりやすい", 0), { ok: false, why: "例外の種別がない" });
  assert.equal(checkTextOnly(p, { kind: "easier", note: "文章のほうが伝わりやすい" }, 0).ok, false);
  // 継承したプロパティ名は、種別として通さない
  assert.deepEqual(checkTextOnly(p, { kind: "constructor", note: "x" }, 0), { ok: false, why: "例外の種別がない" });
  assert.deepEqual(checkTextOnly(p, { kind: "toString", note: "x" }, VIDEO_ON_DEMAND_PER_DAY), { ok: false, why: "例外の種別がない" });
  // 失敗: 案件の記録に、動画を作る・確かめるのに失敗した記録があるときだけ
  assert.equal(checkTextOnly(p, { kind: "video_failed", note: "失敗した" }, 0).ok, false);
  logEvent(p, "system", "play-video-promo-ask", "動画はできましたが、投稿してよい時間の外なので、出さずに残します"); // 失敗ではない
  assert.equal(checkTextOnly(p, { kind: "video_failed", note: "失敗した" }, 0).ok, false);
  logEvent(p, "system", "play-video-error", "遊ぶ様子の動画を作れませんでした: x");
  // 理由（note）がない・空白だけ・文字列でないものは通さない
  for (const note of [undefined, "", "   ", 3]) assert.deepEqual(checkTextOnly(p, { kind: "video_failed", note }, 0), { ok: false, why: "例外の理由（note）がない" });
  const ok = checkTextOnly(p, { kind: "video_failed", note: "  12/13 に作れなかった " }, 0);
  assert.ok(ok.ok);
  assert.deepEqual(parseTextOnly(ok.ok ? ok.value : null), { kind: "video_failed", note: "12/13 に作れなかった" });
  // 上限: 今日作った本数と、この計画で作る予定の本数で上限に届くときだけ
  const q = project("上限の遊ぶツール", "spread");
  assert.equal(checkTextOnly(q, { kind: "video_cap", note: "上限" }, 0).ok, false);
  assert.ok(checkTextOnly(q, { kind: "video_cap", note: "上限" }, VIDEO_ON_DEMAND_PER_DAY).ok);
  // 上限の数を後で確かめるとき（null）は、種別と理由だけを見る
  assert.ok(checkTextOnly(q, { kind: "video_cap", note: "上限" }, null).ok);
  // 記録から読めない値は、例外として扱わない
  assert.equal(parseTextOnly(null), null);
  assert.equal(parseTextOnly("（文字だけの理由: 上限）"), null);
  assert.equal(parseTextOnly(JSON.stringify({ kind: "easier", note: "x" })), null);
  assert.equal(parseTextOnly(JSON.stringify({ kind: "constructor", note: "x" })), null);
  assert.equal(parseTextOnly(JSON.stringify({ kind: "video_cap", note: " " })), null);
});

// 時刻の決まり（投稿してよい時間・今より後）に当たらない時間だけ確かめる（日本時間の 21 時台より後は、今日の予定が入らない）
const jstHour = Number(new Date(Date.now() + 9 * 3_600_000).toISOString().slice(11, 13));
async function planWith(tasks: unknown[]): Promise<number> {
  const ask = async <T,>(o: { purpose: string; validate: (v: unknown) => v is T }): Promise<T> => {
    let v: unknown;
    if (o.purpose === "毎日の計画") {
      v = { bottleneck: "reach", evidence: "e", certainty: "low", review: "r", focus: "f", goals: [], pause_new: false, pause_reason: "", idea_note: "", research: null, tasks };
    } else if (o.purpose === "朝会（意見）") v = { opinion: "意見" };
    else if (o.purpose === "投稿の切り口の分類") v = { types: [] };
    else if (o.purpose.includes("仮の採点") || o.purpose.includes("提案")) v = { scores: [] };
    else throw new Error(`想定していない呼び出し: ${o.purpose}`);
    return v as T;
  };
  const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => (process.env[k] = "test-dummy"));
  const keepKey = process.env.BUFFER_API_KEY;
  const keep = getSettings();
  process.env.BUFFER_API_KEY = "test-key";
  saveSettings({ autoPost: true, promoOff: "", killSwitch: false });
  try {
    return await createPlan({ force: true, ask: ask as never, weather: async () => [] });
  } finally {
    keys.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i])));
    if (keepKey === undefined) delete process.env.BUFFER_API_KEY; else process.env.BUFFER_API_KEY = keepKey;
    saveSettings({ autoPost: keep.autoPost, promoOff: keep.promoOff, killSwitch: keep.killSwitch });
  }
}
const rejected = (projectId: number) => (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'plan-text-only-rejected' AND project_id = ?").get(projectId) as { n: number }).n;

test("朝会: 遊ぶツールの X の宣伝を文字だけで出す予定は、根拠を確かめられなければ外し、確かめた例外は reason とは別に残す", { skip: jstHour >= 21 ? "日本時間の21時以降は、今日の予定を入れられない" : false }, async () => {
  db().exec("UPDATE projects SET stage = 'killed' WHERE stage = 'live'; DELETE FROM daily_plans; DELETE FROM plan_tasks");
  const play = project("朝会の遊ぶツール", "spread");
  const time = `${String(Math.max(jstHour + 1, 8)).padStart(2, "0")}:30`;
  const id = await planWith([
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介", reason: "理由なし" },
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介3", reason: "（文字だけの理由: 目印だけ）", text_only_reason: "文章のほうが伝わりやすい" },
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介4", reason: "失敗と書くだけ", text_only_reason: { kind: "video_failed", note: "失敗した" } },
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介2", reason: "数を増やす", text_only_reason: { kind: "video_cap", note: "動画は1本目に使う" } },
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊ぶ様子の動画で紹介", reason: "動画" },
  ]);
  const rows = db().prepare("SELECT angle, reason, text_only_reason FROM plan_tasks WHERE plan_id = ? ORDER BY id").all(id) as { angle: string; reason: string; text_only_reason: string | null }[];
  // 動画の宣伝が1件あるので、上限の例外は通る。種別がない・失敗の記録がない予定は外れる
  assert.deepEqual(rows.map((r) => r.angle), ["遊び方を紹介2", "遊ぶ様子の動画で紹介"]);
  assert.equal(rows[0].reason, "数を増やす");
  assert.deepEqual(parseTextOnly(rows[0].text_only_reason), { kind: "video_cap", note: "動画は1本目に使う" });
  assert.equal(rows[1].text_only_reason, null);
  assert.equal(rejected(play), 3);
});

test("朝会: 上限の例外は、予定に残った動画の予定で確かめ、添付の判定は保存する angle（先頭300文字）で見る", { skip: jstHour >= 21 ? "日本時間の21時以降は、今日の予定を入れられない" : false }, async () => {
  db().exec("UPDATE projects SET stage = 'killed' WHERE stage = 'live'; DELETE FROM plan_tasks; DELETE FROM daily_plans");
  const play = project("朝会の遊ぶツール2", "spread");
  const time = `${String(Math.max(jstHour + 1, 8)).padStart(2, "0")}:30`;
  const id = await planWith([
    // 投稿してよい時間の外の動画の予定は外れるので、上限の数に入らない
    { time: "23:30", kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊ぶ様子の動画で紹介", reason: "時間の外" },
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介", reason: "上限", text_only_reason: { kind: "video_cap", note: "動画は時間の外の1本に使う" } },
    // 「動画」が301文字目より後にしかない angle は、保存すると文字だけなので、理由が要る
    { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: `${"あ".repeat(300)}動画で紹介`, reason: "長い" },
  ]);
  const rows = db().prepare("SELECT angle FROM plan_tasks WHERE plan_id = ?").all(id);
  assert.deepEqual(rows, []);
  assert.equal(rejected(play), 2);
});

test("朝会: 上限の例外が動画の予定より先に並んでも、残り1件の枠は動画の予定に渡し、例外は枠がなければ入らない", { skip: jstHour >= 21 ? "日本時間の21時以降は、今日の予定を入れられない" : false }, async () => {
  db().exec("UPDATE projects SET stage = 'killed' WHERE stage = 'live'; DELETE FROM plan_tasks; DELETE FROM daily_plans");
  const play = project("朝会の遊ぶツール3", "spread");
  const time = `${String(Math.max(jstHour + 1, 8)).padStart(2, "0")}:30`;
  // X の安全装置の残りを1件にする（今日作った動画は0本）
  const keepCap = getSettings().postSafetyPerDay;
  saveSettings({ postSafetyPerDay: safetyQuota("x").used + 1 });
  try {
    const id = await planWith([
      { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介", reason: "上限", text_only_reason: { kind: "video_cap", note: "動画は下の1本に使う" } },
      { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊ぶ様子の動画で紹介", reason: "動画" },
    ]);
    const rows = db().prepare("SELECT angle, text_only_reason FROM plan_tasks WHERE plan_id = ?").all(id) as { angle: string; text_only_reason: string | null }[];
    assert.deepEqual(rows, [{ angle: "遊ぶ様子の動画で紹介", text_only_reason: null }]);
    // 例外の根拠（上限）は確かめられたので、差し戻しの記録は残さない（枠がなくて入らなかっただけ）
    assert.equal(rejected(play), 0);
  } finally {
    saveSettings({ postSafetyPerDay: keepCap });
  }
});
