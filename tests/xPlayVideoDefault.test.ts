import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { createPlan, mediaPromoRule, textOnlyReason, xPlayTextOnly } from "../src/lib/plan";
import { postStatsText, xPlayTextOnlyLine } from "../src/lib/postStats";

// 遊ぶツールの X の宣伝は、動画付きを既定にする。文字だけで出すときは理由が要る（提案箱 #227）

const project = (title: string, aim: string | null, kind = "tool") =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, public_slug) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, ?, ?)")
    .run(title, kind, aim, `xv-${Math.random().toString(36).slice(2, 10)}`).lastInsertRowid);
let code = 0;
const post = (projectId: number, platform: string, media: string | null, visits: number) =>
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, posted_at, post_url, visits, conversions, media) VALUES (?, ?, ?, 't', 'posted', datetime('now', '-1 days'), 'https://x.com/a/status/1', ?, 0, ?)")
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

test("文字だけの理由: 予定の理由の先頭の目印から読み出す", () => {
  assert.equal(textOnlyReason("（文字だけの理由: 今日の動画を作る本数の上限を超える）訪問が伸びている"), "今日の動画を作る本数の上限を超える");
  assert.equal(textOnlyReason("ふつうの理由（括弧あり）"), "");
  assert.equal(textOnlyReason(null), "");
});

// 時刻の決まり（投稿してよい時間・今より後）に当たらない時間だけ確かめる（日本時間の 21 時台より後は、今日の予定が入らない）
const jstHour = Number(new Date(Date.now() + 9 * 3_600_000).toISOString().slice(11, 13));
test("朝会: 遊ぶツールの X の宣伝を文字だけで出す予定は、理由が空なら外し、理由があれば予定の理由の先頭に残す", { skip: jstHour >= 21 ? "日本時間の21時以降は、今日の予定を入れられない" : false }, async () => {
  db().exec("UPDATE projects SET stage = 'killed' WHERE stage = 'live'; DELETE FROM daily_plans; DELETE FROM plan_tasks");
  const play = project("朝会の遊ぶツール", "spread");
  const time = `${String(Math.max(jstHour + 1, 8)).padStart(2, "0")}:30`;
  const ask = async <T,>(o: { purpose: string; validate: (v: unknown) => v is T }): Promise<T> => {
    let v: unknown;
    if (o.purpose === "毎日の計画") {
      v = {
        bottleneck: "reach", evidence: "e", certainty: "low", review: "r", focus: "f", goals: [], pause_new: false, pause_reason: "", idea_note: "", research: null,
        tasks: [
          { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介", reason: "理由なし" },
          { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊び方を紹介2", reason: "数を増やす", text_only_reason: "動画の確かめに落ちた（12/13）" },
          { time, kind: "promo", platform: "x", project_id: play, type: "other", angle: "遊ぶ様子の動画で紹介", reason: "動画" },
        ],
      };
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
    const id = await createPlan({ force: true, ask: ask as never, weather: async () => [] });
    const rows = db().prepare("SELECT angle, reason FROM plan_tasks WHERE plan_id = ? ORDER BY id").all(id) as { angle: string; reason: string }[];
    assert.deepEqual(rows.map((r) => r.angle), ["遊び方を紹介2", "遊ぶ様子の動画で紹介"]);
    assert.equal(rows[0].reason, "（文字だけの理由: 動画の確かめに落ちた 12/13）数を増やす");
    assert.equal(textOnlyReason(rows[0].reason), "動画の確かめに落ちた 12/13");
    assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'plan-text-only-rejected' AND project_id = ?").get(play) as { n: number }).n, 1);
  } finally {
    keys.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i])));
    if (keepKey === undefined) delete process.env.BUFFER_API_KEY; else process.env.BUFFER_API_KEY = keepKey;
    saveSettings({ autoPost: keep.autoPost, promoOff: keep.promoOff, killSwitch: keep.killSwitch });
  }
});
