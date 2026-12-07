import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { dataDir, db } from "../src/lib/db";
import { OWN_TAG_TRIES, TREND_MIN_OWN, TREND_MIN_VIRAL, TREND_TOP_LIKES, backfillOwnTags, hasStatClaim, latestTrend, TREND_USE_DAYS, trendUseText, maybeWeeklyTrend, parseTrendSummary, statsText, tagOwnProject, trendStats, untaggedOwn, writeTrend } from "../src/lib/viralTrends";

const P = (what: string) => ({ what, evidence: "25件中13件（52%）", ours: "自分たち 13/22件", suggestion: "結果に数字を入れる" });
const GOOD = { patterns: [P("見せ合う"), P("開くたびに違う"), P("演出")], summary: "まとめ" };

// 伸びるものの傾向の、週ごとのまとめ（12/7 に運営者が決めた。第2段）

const addViral = (n: number, likes: number, a: Record<string, unknown>) =>
  db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, bookmarks, at, page_shot, analysis) VALUES (?, ?, 'search', 'ok', ?, ?, datetime('now', '-1 days'), 1, ?)")
    .run(`840000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, Math.round(likes / 2), JSON.stringify({ genre: "g", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", scaleV: 2, ...a }));
const addOwn = (title: string, tags: Record<string, unknown> | null = null, visits: number | null = 10, plays = 3) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, genre, published_at, fun_tags) VALUES (?, 't', 'p', '石を割って中身を見る遊び', 'h', 'r', 'live', 'claude', 'tool', 'auto', 'spread', 'ガチャ', datetime('now', '-3 days'), ?)")
    .run(title, tags ? JSON.stringify(tags) : null).lastInsertRowid);
  if (visits !== null) db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, lp_version, source) VALUES (?, '2026-12-01', ?, ?, 0, 0, 1, 'real')").run(id, visits, plays);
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
  // 答えが読み取れない・置き場が決めた値でない: 失敗の印を付ける（PR #349 の ai-review の指摘）
  const broken = addOwn("答えが壊れる");
  await tagOwnProject(untaggedOwn(1)[0], (async () => "わかりません") as never);
  const bt = JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(broken) as { fun_tags: string }).fun_tags) as { failed?: boolean };
  assert.equal(bt.failed, true);
  // 型が配列で返っていない: 失敗（PR #349 の ai-review の指摘）
  const noTraits = addOwn("型なし");
  await tagOwnProject(untaggedOwn(1)[0], (async () => '{"fun":"look"}') as never);
  assert.equal((JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(noTraits) as { fun_tags: string }).fun_tags) as { failed?: boolean }).failed, true);
  // 知らない型の名前だけ: 失敗。はっきり空の配列: 型なしとして数える（PR #349 の ai-review の指摘）
  const unknownOnly = addOwn("知らない型だけ");
  await tagOwnProject(untaggedOwn(1)[0], (async () => '{"fun":"look","traits":["foo"]}') as never);
  assert.equal((JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(unknownOnly) as { fun_tags: string }).fun_tags) as { failed?: boolean }).failed, true);
  const empty = addOwn("型なし（はっきり）");
  await tagOwnProject(untaggedOwn(1)[0], (async () => '{"fun":"look","traits":[]}') as never);
  assert.equal((JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(empty) as { fun_tags: string }).fun_tags) as { failed?: boolean }).failed, undefined);
  // 前の印つけが終わっていなければ重ねない（PR #349 の ai-review の指摘）
  addOwn("遅い");
  let n = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  await withKey(async () => {
    const first = backfillOwnTags((async () => { n++; await gate; return '{"fun":"look","traits":[]}'; }) as never);
    assert.equal(await backfillOwnTags((async () => { n++; return '{"fun":"look","traits":[]}'; }) as never), 0);
    release();
    assert.equal(await first, 1);
  });
  assert.equal(n, 1);
  // 答えを受け取れない: 1時間あけてやり直し、OWN_TAG_TRIES 回でだめなら失敗（PR #349 の ai-review の指摘）
  const bad = addOwn("壊れる");
  const tagsOf = () => JSON.parse((db().prepare("SELECT fun_tags FROM projects WHERE id = ?").get(bad) as { fun_tags: string }).fun_tags) as { failed?: boolean; tries?: number; retryAt?: string };
  await withKey(async () => {
    for (let i = 1; i <= OWN_TAG_TRIES; i++) {
      assert.equal(await backfillOwnTags((async () => { throw new Error("だめ"); }) as never), 0);
      const t = tagsOf();
      assert.equal(t.tries, i);
      if (i < OWN_TAG_TRIES) {
        assert.ok(t.retryAt && !t.failed);
        assert.equal(untaggedOwn(5).some((p) => p.id === bad), false, "1時間たつまで選ばない");
        db().prepare("UPDATE projects SET fun_tags = json_set(fun_tags, '$.retryAt', datetime('now', '-1 minutes')) WHERE id = ?").run(bad);
      }
    }
  });
  assert.equal(tagsOf().failed, true);
});

test("数える: 伸びた投稿と自分たちを、置き場・見た目・型・反応で数え、AI に渡す表にする", () => {
  reset();
  addViral(1, TREND_TOP_LIKES * 2, { fun: "look", polish: "high", traits: ["touch", "staging"], reaction: { at: "", n: 80, media: { video: 1, image: 2 }, moments: [{ what: "特殊演出が出た", count: 7, examples: [] }], tips: [], wants: [], share_form: "数字入りの定型文と画像", takeaway: "" } });
  addViral(2, 500, { fun: "content", polish: "low", traits: ["real", "compare"] });
  addViral(3, 800, { fun: "content", traits: ["compare"] });
  // 置き場が不明の投稿は数えない（PR #349 の ai-review の指摘）
  addViral(4, 900, { fun: null, traits: ["compare"] });
  // ブックマーク数が分からない投稿は、ブックマークの平均に入れない
  db().prepare("UPDATE viral_posts SET bookmarks = NULL WHERE tweet_id = '84000000000003'").run();
  addOwn("自分の1", { fun: "look", polish: "mid", traits: ["touch"] }, 27, 22);
  addOwn("失敗", { fun: null, polish: null, traits: [], failed: true });
  // まだ数字が入っていない案件（PR #349 の ai-review の指摘）
  addOwn("数字なし", { fun: "words", polish: null, traits: [] }, null);
  // いいね数が分からない投稿の反応
  addViral(5, 0, { fun: "words", traits: [], reaction: { at: "", n: 10, media: { video: 0, image: 0 }, moments: [{ what: "不明の瞬間", count: 2, examples: [] }], tips: [], wants: [], share_form: "", takeaway: "" } });
  db().prepare("UPDATE viral_posts SET likes = NULL WHERE tweet_id = '84000000000005'").run();
  const st = trendStats();
  assert.equal(st.viral.all.n, 4);
  assert.equal(st.viral.top.n, 1);
  assert.deepEqual(st.viral.all.fun, { look: 1, content: 2, words: 1 });
  assert.equal(st.viral.all.polishKnown, 2);
  assert.equal(st.viral.byFun.content.n, 2);
  assert.equal(st.reactions.posts, 2);
  assert.deepEqual(st.reactions.moments[0], { what: "特殊演出が出た", count: 7, likes: TREND_TOP_LIKES * 2 });
  // 失敗した印は数えない
  assert.equal(st.own.all.n >= 1, true);
  assert.equal(st.own.outcomes.look.plays >= 22, true);
  const text = statsText(st);
  assert.match(text, /伸びた投稿（話題の投稿として取り込んだもの）: 4件/);
  assert.equal(st.viral.byFun.content.bookmarkN, 1);
  assert.match(text, /中身 2\/4件（50%）/);
  // 演出・手ざわりは、付け方が違うので数字を出さない（PR #350 の ai-review の指摘）
  assert.match(text, /- 演出: 比べない（伸びた投稿は画面を見て付けていないため）/);
  assert.match(text, /- 手ざわり: 比べない/);
  assert.doesNotMatch(text, /演出: 伸びた投稿|手ざわり: 伸びた投稿/);
  assert.match(text, /- 本物の再現・本物の数字: 伸びた投稿 1\/4件（25%）/);
  // 付け方の違いを書き添える（PR #350 の ai-review の指摘）
  assert.match(text, /付け方の違い: 伸びた投稿の型は、投稿の文とまとめから付けたものが多い/);
  assert.doesNotMatch(text, /本物の再現・本物の数字［/);
  assert.match(text, /言葉・発想: 1件（数字が入っている0件）・まだ数字なし/);
  assert.match(text, /不明の瞬間（2件・いいね数不明）/);
  assert.match(text, /ブックマーク÷いいね 平均50\.0%（分かった1件）/);
  // 上位の見た目も表に出す（PR #349 の ai-review の指摘）
  assert.match(text, /- いいね10,000以上: 作り込み高 1\/1件（100%）/);
  assert.match(text, /特殊演出が出た（7件・いいね20,000）/);
  assert.match(text, /数字入りの定型文と画像/);
});

test("傾向の文: 形の違う所は捨て、根拠に数字のない型・差や試せることのない型は残さない（PR #349 の ai-review の指摘）", () => {
  const s = parseTrendSummary({ patterns: [null, P("見せ合う"), { what: "根拠なし", evidence: "多い", ours: "a", suggestion: "b" }, { what: "差なし", evidence: "52%" }, { ...P("x"), what: "x".repeat(300) }], summary: 3 });
  assert.equal(s.patterns.length, 2);
  assert.equal(s.patterns[1].what.length, 120);
  assert.equal(s.summary, "");
});

test("数える: 対象が0件の群は「対象なし」と書く（0% と読ませない）", () => {
  reset();
  addViral(1, 100, { fun: "words", traits: ["relatable"] });
  const text = statsText(trendStats());
  assert.match(text, /うち、いいね10,000以上 対象なし/);
});

test("週のまとめ: ほかの条件をそろえたうえで、材料が足りない・自分たちの印が残っている・有効な印が足りない・日が浅い・失敗した日は、それぞれまとめない（PR #349 の ai-review の指摘）", async () => {
  reset();
  let calls = 0;
  const call = (async () => { calls++; return GOOD; }) as never;
  db().prepare("UPDATE projects SET fun_tags = '{\"fun\":null,\"polish\":null,\"traits\":[],\"failed\":true}' WHERE aim = 'spread'").run();
  await withKey(async () => {
    // ほかの条件をそろえる（話題の投稿30件・自分たちの有効な印5件）
    for (let i = 0; i < TREND_MIN_VIRAL; i++) addViral(100 + i, 100, { fun: i % 2 ? "look" : "words", traits: [] });
    const own = Array.from({ length: TREND_MIN_OWN }, (_, i) => addOwn(`有効${i}`, { fun: "content", polish: null, traits: ["real"] }));
    // 材料が29件
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.fun', 'nope') WHERE tweet_id = ?").run("84000000000100");
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.fun', 'look') WHERE tweet_id = ?").run("84000000000100");
    // 自分たちの印のやり直し待ちが1件
    const waiting = addOwn("やり直し待ち", { tries: 1, retryAt: "2999-01-01 00:00:00" });
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    // 有効な印が4件（やり直し待ちも片付けたうえで）
    db().prepare("UPDATE projects SET fun_tags = '{\"fun\":null,\"polish\":null,\"traits\":[],\"failed\":true}' WHERE id IN (?, ?)").run(own[0], waiting);
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    assert.equal(calls, 0, "ここまで AI を呼ばない");
    db().prepare("UPDATE projects SET fun_tags = '{\"fun\":\"content\",\"polish\":null,\"traits\":[]}' WHERE id = ?").run(own[0]);
    // まとめる
    assert.equal(await maybeWeeklyTrend(Date.now(), call), true);
    assert.equal(calls, 1);
    const t = latestTrend();
    assert.equal(t?.summary.patterns[0].what, "見せ合う");
    assert.equal(t?.stats.viral.all.n, TREND_MIN_VIRAL);
    // 前のまとめから日が浅い
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false);
    // 8日後で、失敗した日は、1日あける
    db().prepare("UPDATE viral_trends SET at = datetime('now', '-8 days')").run();
    assert.equal(await maybeWeeklyTrend(Date.now(), (async () => { throw new Error("だめ"); }) as never), false);
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false, "失敗した日は呼ばない");
    assert.equal(calls, 1);
  });
  // writeTrend は AI の答えを残す。有効な型が足りなければ残さない（PR #349 の ai-review の指摘）
  const r = await writeTrend(call);
  assert.equal(latestTrend()?.id, r.id);
  await assert.rejects(writeTrend((async () => ({ patterns: [P("1つだけ")], summary: "" })) as never), /足りません/);
  assert.equal(latestTrend()?.id, r.id);
});

test("自分たちの印: 見た目は、いちばん新しい版の画面だけで判断する（新しい版に画面がなければ分からないとする。PR #349 の ai-review の指摘）", async () => {
  reset();
  const file = "trend-test-shot.png";
  fs.writeFileSync(path.join(dataDir("screenshots"), file), Buffer.from("89504e470d0a1a0a", "hex"));
  const id = addOwn("版ちがい");
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, 1, '{}', ?)").run(id, JSON.stringify({ ok: true, firstShot: file }));
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, 2, '{}', NULL)").run(id);
  let images = 0;
  const call = (async (o: { content: { type: string }[] }) => { images = o.content.filter((c) => c.type === "image").length; return '{"fun":"look","polish":"high","traits":[]}'; }) as never;
  const t1 = await tagOwnProject(untaggedOwn(1)[0], call);
  assert.equal(images, 0);
  assert.equal(t1.polish, null);
  // 新しい版に画面があれば使う
  const id2 = addOwn("画面あり");
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, test) VALUES (?, 1, '{}', ?)").run(id2, JSON.stringify({ ok: true, firstShot: file }));
  const t2 = await tagOwnProject(untaggedOwn(1)[0], call);
  assert.equal(images, 1);
  assert.equal(t2.polish, "high");
});

test("使う: 週のまとめを、数字の表（短い版）と仮説の型としてアイデア出し・採点・設計書に渡す。古い・ないときは渡さない", async () => {
  reset();
  assert.equal(trendUseText("idea"), "");
  addViral(1, TREND_TOP_LIKES * 2, { fun: "look", polish: "high", traits: ["touch"] });
  addOwn("自分の", { fun: "content", polish: null, traits: ["real"] });
  await writeTrend((async () => GOOD) as never);
  const idea = trendUseText("idea");
  assert.match(idea, /伸びるものの傾向（週ごとのまとめ。参考。合う案にだけ活かす/);
  assert.match(idea, /面白さの置き場:/);
  assert.match(idea, /型（仮説）:\n1\. 見せ合う（次に試せること: 結果に数字を入れる）/);
  // 短い版: 細かい表と自分たちの成績は省く。AI が書いた根拠の数字と「自分たちとの差」は渡さない（PR #350 の ai-review の指摘）
  assert.doesNotMatch(idea, /置き場ごとの伸びた投稿|自分たちの置き場ごとの成績|25件中13件|13\/22件|自分たちとの差:/);
  assert.match(trendUseText("score"), /合わないことだけで減点しない/);
  // 型・次に試せることに集計の数字が入っている型は渡さない（提案そのものの数字は残す。PR #350 の ai-review の指摘）
  await writeTrend((async () => ({ patterns: [P("見せ合う"), { ...P("伸びた投稿の半数で見られる見せ合い"), what: "伸びた投稿の半数で見られる見せ合い" }, { ...P("x"), what: "開くたびに違う", suggestion: "上位の28%と同じく、毎回変える" }, { ...P("x"), what: "結果を3種類にする", suggestion: "10秒で終わる1回にする" }], summary: "" })) as never);
  const filtered = trendUseText("idea");
  assert.match(filtered, /1\. 見せ合う/);
  assert.match(filtered, /2\. 結果を3種類にする（次に試せること: 10秒で終わる1回にする）/);
  assert.doesNotMatch(filtered, /半数|28%/);
  // 比べないとした型（演出・手ざわり）が出てくる型は渡さない。ほかの型は残る（PR #350 の ai-review の指摘）
  await writeTrend((async () => ({ patterns: [P("見せ合う"), { ...P("x"), what: "演出を作り込んでも伸びない", suggestion: "演出の時間を減らす" }, { ...P("x"), what: "当たる驚き", suggestion: "手ざわりより中身を主役にする" }, P("開くたびに違う")], summary: "" })) as never);
  const noScreen = trendUseText("idea");
  assert.match(noScreen, /1\. 見せ合う/);
  assert.match(noScreen, /2\. 開くたびに違う/);
  assert.doesNotMatch(noScreen, /演出の時間を減らす|手ざわりより/);
  // 根拠の欄にだけ出てくる型も渡さない（PR #350 の ai-review の指摘）
  await writeTrend((async () => ({ patterns: [P("見せ合う"), { ...P("x"), what: "結果をすぐ出す", ours: "自分たちは演出に時間をかけすぎている", suggestion: "当たりが出たらすぐ結果を表示する" }, P("開くたびに違う")], summary: "" })) as never);
  const evid = trendUseText("idea");
  assert.match(evid, /1\. 見せ合う/);
  assert.match(evid, /2\. 開くたびに違う/);
  assert.doesNotMatch(evid, /結果をすぐ出す/);
  // 物差しの説明にある具体例（暗転・効果音）も拾う（PR #350 の ai-review の指摘）
  await writeTrend((async () => ({ patterns: [P("見せ合う"), { ...P("x"), what: "結果を速く出す", evidence: "伸びた投稿では暗転が少ない", suggestion: "当たり時の暗転を省く" }, { ...P("x"), what: "静かな画面", suggestion: "効果音を減らす" }, P("開くたびに違う")], summary: "" })) as never);
  const ex = trendUseText("idea");
  assert.match(ex, /2\. 開くたびに違う/);
  assert.doesNotMatch(ex, /暗転|効果音/);
  assert.equal(hasStatClaim("13/22件"), true);
  assert.equal(hasStatClaim("五割の作品"), true);
  assert.equal(hasStatClaim("結果を3種類にする"), false);
  assert.match(trendUseText("design"), /遊び方・演出・結果の見せ方・シェアの形に活かす/);
  // 古いまとめは渡さない
  db().prepare("UPDATE viral_trends SET at = datetime('now', ?)").run(`-${TREND_USE_DAYS + 1} days`);
  assert.equal(trendUseText("idea"), "");
});

test("物差しの版: 古い版で付けた投稿は数えず、付け直しを待ってからまとめる。古い版のまとめは使わず、日を待たずに作り直す（12/7 に「演出」を足した）", async () => {
  reset();
  for (let i = 0; i < TREND_MIN_VIRAL; i++) addViral(300 + i, 100, { fun: "look", traits: ["staging"] });
  for (let i = 0; i < TREND_MIN_OWN; i++) addOwn(`版${i}`, { fun: "look", polish: null, traits: ["staging"] });
  // 古い版の投稿（版の印がない）
  addViral(399, 100, { fun: "look", traits: [], scaleV: undefined });
  db().prepare("UPDATE viral_posts SET analysis = json_remove(analysis, '$.scaleV') WHERE tweet_id = '84000000000399'").run();
  assert.equal(trendStats().viral.all.n, TREND_MIN_VIRAL, "古い版の投稿は数えない");
  let calls = 0;
  const call = (async () => { calls++; return GOOD; }) as never;
  await withKey(async () => {
    assert.equal(await maybeWeeklyTrend(Date.now(), call), false, "付け直しを待つ");
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.scaleV', 2) WHERE tweet_id = '84000000000399'").run();
    // 古い版のまとめ（版の印がない）があっても、日を待たずに作り直す。古い版のまとめは使わない
    db().prepare("INSERT INTO viral_trends (stats, summary) VALUES (?, ?)").run(JSON.stringify({ at: "", viral: { all: { n: 1 } }, own: { all: { n: 1 } } }), JSON.stringify(GOOD));
    assert.equal(trendUseText("idea"), "");
    assert.equal(await maybeWeeklyTrend(Date.now(), call), true);
    assert.equal(calls, 1);
    assert.notEqual(trendUseText("idea"), "");
  });
});

test("物差しの版: 自分たちの印も版で見る（版のない印は版2とみなし、古い版の印は付け直す対象にして数えない。PR #350 の ai-review の指摘）", () => {
  reset();
  const n0 = trendStats().own.all.n;
  const cur = addOwn("版なし（版2とみなす）", { fun: "look", polish: null, traits: ["touch"] });
  const old = addOwn("古い版", { fun: "look", polish: null, traits: ["touch"], scaleV: 1 });
  const ids = untaggedOwn(10).map((p) => p.id);
  assert.equal(ids.includes(old), true);
  assert.equal(ids.includes(cur), false);
  assert.equal(trendStats().own.all.n, n0 + 1);
  // 付け直せば数える
  db().prepare("UPDATE projects SET fun_tags = json_set(fun_tags, '$.scaleV', 2) WHERE id = ?").run(old);
  assert.equal(trendStats().own.all.n, n0 + 2);
});

test("物差しの版: 付け直しで型が分からなかった投稿は数えない", () => {
  reset();
  addViral(1, 100, { fun: "look", traits: [] });
  addViral(2, 100, { fun: "look", traits: ["touch"], traitsUnknown: true });
  assert.equal(trendStats().viral.all.n, 1);
});
