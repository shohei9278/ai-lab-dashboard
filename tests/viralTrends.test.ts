import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { TREND_MIN_VIRAL, TREND_TOP_LIKES, backfillOwnTags, latestTrend, maybeWeeklyTrend, parseTrendSummary, statsText, tagOwnProject, trendStats, untaggedOwn, writeTrend } from "../src/lib/viralTrends";

// 伸びるものの傾向の、週ごとのまとめ（12/7 に運営者が決めた。第2段）

const addViral = (n: number, likes: number, a: Record<string, unknown>) =>
  db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, bookmarks, at, page_shot, analysis) VALUES (?, ?, 'search', 'ok', ?, ?, datetime('now', '-1 days'), 1, ?)")
    .run(`840000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, Math.round(likes / 2), JSON.stringify({ genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", ...a }));
const addOwn = (title: string, tags: Record<string, unknown> | null = null, visits = 10, plays = 3) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, genre, published_at, fun_tags) VALUES (?, 't', 'p', '石を割って中身を見る遊び', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', 'ガチャ', datetime('now', '-3 days'), ?)")
    .run(title, tags ? JSON.stringify(tags) : null).lastInsertRowid);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, lp_version, source) VALUES (?, '2026-12-01', ?, ?, 0, 0, 1, 'real')").run(id, visits, plays);
  return id;
};
const reset = () => {
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM viral_trends").run();
  db().prepare("UPDATE projects SET fun_tags = '{\"fun\":null,\"polish\":null,\"traits\":[],\"failed\":true}' WHERE fun_tags IS NULL").run();
  db().prepare("DELETE FROM events WHERE kind IN ('trend-error', 'viral-trend')").run();
};
function withKey(fn: () => Promise<void>) {
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  return fn().finally(() => { if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep; });
}

test("自分たちの案件の印: 説明（200文字まで）から付け、見た目は最初の画面があるときだけ。読み取れなければ空で埋めて、同じ案件で失敗し続けない", async () => {
  reset();
  const id = addOwn("石割りガチャ");
  assert.deepEqual(untaggedOwn(5).map((p) => p.id), [id]);
  let sent = "";
  const call = (async (o: { content: { type: string; text?: string }[] }) => { sent = o.content.map((c) => c.text ?? `[${c.type}]`).join("\n"); return '{"fun":"look","polish":"high","traits":["varies","toString"]}'; }) as never;
  const tags = await tagOwnProject(untaggedOwn(1)[0], call);
  // 画面がないので、見た目は記録しない
  assert.deepEqual(tags, { fun: "look", polish: null, traits: ["varies"] });
  assert.match(sent, /石割りガチャ（ガチャ）/);
  assert.equal(untaggedOwn(5).length, 0);
  // 読み取れない
  const bad = addOwn("壊れる");
  await withKey(async () => {
    assert.equal(await backfillOwnTags((async () => { throw new Error("だめ"); }) as never), 0);
  });
  const t = JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(bad) as { fun_tags: string }).fun_tags) as { failed?: boolean };
  assert.equal(t.failed, true);
});

test("数える: 伸びた投稿と自分たちを、置き場・見た目・型・反応で数え、AI に渡す表にする", () => {
  reset();
  addViral(1, TREND_TOP_LIKES * 2, { fun: "look", polish: "high", traits: ["touch", "staging"], reaction: { at: "", n: 80, media: { video: 1, image: 2 }, moments: [{ what: "特殊演出が出た", count: 7, examples: [] }], tips: [], wants: [], share_form: "数字入りの定型文と画像", takeaway: "" } });
  addViral(2, 500, { fun: "content", polish: "low", traits: ["real", "compare"] });
  addViral(3, 800, { fun: "content", traits: ["compare"] });
  addOwn("自分の1", { fun: "look", polish: "mid", traits: ["touch"] }, 27, 22);
  addOwn("失敗", { fun: null, polish: null, traits: [], failed: true });
  const st = trendStats();
  assert.equal(st.viral.all.n, 3);
  assert.equal(st.viral.top.n, 1);
  assert.deepEqual(st.viral.all.fun, { look: 1, content: 2 });
  assert.equal(st.viral.all.polishKnown, 2);
  assert.equal(st.viral.byFun.content.n, 2);
  assert.equal(st.reactions.posts, 1);
  assert.deepEqual(st.reactions.moments[0], { what: "特殊演出が出た", count: 7, likes: TREND_TOP_LIKES * 2 });
  // 失敗した印は数えない
  assert.equal(st.own.all.n >= 1, true);
  assert.equal(st.own.outcomes.look.plays >= 22, true);
  const text = statsText(st);
  assert.match(text, /伸びた投稿（話題の投稿として取り込んだもの）: 3件/);
  assert.match(text, /中身 67%（2件）/);
  assert.match(text, /演出: 伸びた投稿 33%/);
  assert.match(text, /特殊演出が出た（7件・いいね20,000）/);
  assert.match(text, /数字入りの定型文と画像/);
});

test("傾向の文: 形の違う所は捨て、根拠のない型は残さない", () => {
  const s = parseTrendSummary({ patterns: [null, { what: "見せ合う", evidence: "52%" }, { what: "根拠なし" }, { what: "x".repeat(300), evidence: "1件" }], summary: 3 });
  assert.equal(s.patterns.length, 2);
  assert.equal(s.patterns[1].what.length, 120);
  assert.equal(s.summary, "");
});

test("週のまとめ: 材料が足りない・自分たちの印が残っている・前のまとめから日が浅い・失敗した日は、まとめない", async () => {
  reset();
  const call = (async () => ({ patterns: [{ what: "結果を見せ合う", evidence: "上位の52%", ours: "自分たち59%", suggestion: "数字入りの定型文" }], summary: "まとめ" })) as never;
  await withKey(async () => {
    // 材料が足りない
    for (let i = 0; i < TREND_MIN_VIRAL - 1; i++) addViral(100 + i, 100, { fun: "look", traits: [] });
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    addViral(999, 100, { fun: "words", traits: [] });
    // 自分たちの印が残っている
    const own = addOwn("印なし");
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    db().prepare("UPDATE projects SET fun_tags = '{\"fun\":\"look\",\"polish\":null,\"traits\":[]}' WHERE id = ?").run(own);
    // まとめる
    assert.equal(await maybeWeeklyTrend(Date.now(), call), true);
    const t = latestTrend();
    assert.equal(t?.summary.patterns[0].what, "結果を見せ合う");
    assert.equal(t?.stats.viral.all.n, TREND_MIN_VIRAL);
    // 前のまとめから日が浅い
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    // 8日後で、失敗した日は、1日あける
    db().prepare("UPDATE viral_trends SET at = datetime('now', '-8 days')").run();
    assert.equal(await maybeWeeklyTrend(Date.now(), (async () => { throw new Error("だめ"); }) as never), false);
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false, "失敗した日は呼ばない");
  });
  // writeTrend は AI の答えを残す
  const r = await writeTrend(call);
  assert.equal(latestTrend()?.id, r.id);
});
