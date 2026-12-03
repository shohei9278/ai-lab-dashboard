import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { pairedPlayStats, pairedPlayText, placeTypeStats, postStatsIdeaText, postStatsText } from "../src/lib/postStats";
import { postAllowed, xPlayPromoLeft } from "../src/lib/snsApi";
import { xPlayReviewText } from "../src/lib/weekly";
import { attributePosts } from "../src/lib/sns";
import { trackedInApp } from "../lp-site/src/lp/inApp";

const project = (kind: string, aim: string | null) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)").run(kind, aim).lastInsertRowid);
let code = 0;
const post = (pid: number, platform: string, visits: number, conversions: number, ago = "-1 days") =>
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, visits, conversions) VALUES (?, ?, ?, '本文', 'posted', 'ai', datetime('now', ?), ?, ?, ?)")
    .run(pid, platform, `c${++code}`, ago, `https://example.com/${code}`, visits, conversions);

test("宣伝の成績を、場所×案件の型ごとに、訪問・登録・利用・利用率・1件あたりの費用でまとめる", () => {
  saveSettings({ usdJpy: 150 });
  const play = project("tool", "spread");
  const useful = project("tool", "useful");
  const lp = project("lp", "demand");
  post(play, "x", 1, 1);
  post(play, "x", 1, 1);
  post(play, "threads", 4, 0);
  post(useful, "threads", 2, 1);
  post(lp, "bluesky", 3, 1);
  post(play, "threads", 5, 1, "-30 days"); // 直近14日には入らない

  const rows = placeTypeStats(14);
  const xPlay = rows.find((r) => r.platform === "x" && r.type === "play")!;
  assert.deepEqual({ n: xPlay.n, visits: xPlay.visits, uses: xPlay.uses, signups: xPlay.signups, rate: xPlay.rate, costJpy: xPlay.costJpy, costPer: xPlay.costPer }, { n: 2, visits: 2, uses: 2, signups: 0, rate: 1, costJpy: 60, costPer: 30 });
  const thPlay = rows.find((r) => r.platform === "threads" && r.type === "play")!;
  assert.equal(thPlay.n, 1);
  assert.equal(thPlay.rate, 0);
  assert.equal(thPlay.costJpy, 0);
  const lpRow = rows.find((r) => r.type === "lp")!;
  assert.equal(lpRow.signups, 1);
  assert.equal(lpRow.uses, 0);
  assert.equal(placeTypeStats().find((r) => r.platform === "threads" && r.type === "play")!.n, 2);

  const text = postStatsText();
  assert.match(text, /直近14日:\n- X×遊ぶツール: 投稿2件・訪問2人（平均1.0人）・登録0・利用2・利用率100%・1件あたりの費用 約30円/);
  assert.match(text, /Threads×遊ぶツール: 投稿1件・訪問4人.*利用率0%・1件あたりの費用 0円（無料）/);
  // 人でない読み込みが混ざる前の訪問の注意を添える（提案箱 #154）
  assert.match(text, /2026-12-03 まで）の Threads・Bluesky の訪問には、機械の読み込みが混ざる/);
  assert.match(text, /Bluesky×事前登録LP: 投稿1件・訪問3人（平均3.0人）・登録1・利用0/);
  // アイデア出しにも、同じ集計と使い方を渡す（12/3 に運営者が決めた）
  const idea = postStatsIdeaText();
  assert.ok(idea.includes(text));
  assert.match(idea, /案の channel（最初の利用者がいる場所と届け方）と、どの場所・時間帯・切り口で広げるかを決めるときは/);
  assert.match(idea, /成果は、ツールなら利用、事前登録LPなら登録で見る/); // PR #299 の ai-review の指摘
  assert.match(idea, /上の参考のヒントとは別。使わなくてよいものではない/); // ヒントの外に置く（PR #299 の ai-review の指摘）
});

test("アイデア出しに渡す宣伝の成績: 投稿がまだなければ何も渡さない", () => {
  db().prepare("DELETE FROM sns_posts").run();
  assert.equal(postStatsIdeaText(), "");
});

test("X の宣伝を止めていても、設定がオンなら遊ぶツールだけ直近7日で3件まで宣伝してよい", () => {
  db().prepare("DELETE FROM sns_posts").run();
  const play = project("tool", "return");
  const useful = project("tool", "useful");
  saveSettings({ promoOff: "x", xPlayPromo: false });
  assert.equal(postAllowed("x", "promo", play), false);
  assert.equal(postAllowed("threads", "promo", play), true);

  saveSettings({ xPlayPromo: true });
  assert.equal(postAllowed("x", "promo", play), true);
  assert.equal(postAllowed("x", "promo", useful), false);
  assert.equal(postAllowed("x", "promo"), false); // 案件の分からない投稿（決まった間隔の自動投稿）は止めたまま
  assert.equal(postAllowed("x", "plain", play), true);
  assert.equal(xPlayPromoLeft(), 3);

  post(play, "x", 0, 0);
  post(play, "x", 0, 0);
  post(play, "x", 0, 0, "-8 days"); // 7日より前は数えない
  assert.equal(xPlayPromoLeft(), 1);
  post(play, "x", 0, 0);
  assert.equal(xPlayPromoLeft(), 0);
  assert.equal(postAllowed("x", "promo", play), false);

  // X の宣伝を止めていなければ、例外は関係ない
  saveSettings({ promoOff: "" });
  assert.equal(postAllowed("x", "promo", useful), true);
  assert.equal(xPlayPromoLeft(), 0);
  saveSettings({ xPlayPromo: false });
});

test("再開から14日たったら、週の定例会議に場所ごとの利用数を出す", () => {
  const since = Date.parse("2026-11-01T00:00:00Z");
  saveSettings({ xPlayPromo: false, xPlayPromoSince: new Date(since).toISOString() });
  assert.equal(xPlayReviewText(since + 20 * 86_400_000), "");
  saveSettings({ xPlayPromo: true });
  assert.equal(xPlayReviewText(since + 13 * 86_400_000), "");
  const t = xPlayReviewText(since + 14 * 86_400_000);
  assert.match(t, /2026-11-01から14日/);
  assert.match(t, /場所ごとの直近14日の宣伝の成績:\n- X: 宣伝\d+件/);
  assert.match(t, /続けるか止めるかを決める/);
  saveSettings({ xPlayPromo: false });
});

// 提案箱 #108: Threads×遊ぶツールの利用0が、アプリの中のブラウザとそれ以外のどちらで起きているかを、朝会の材料に出す
test("訪問の記録の inapp から、投稿ごとにアプリの中のブラウザの人と利用を数え、宣伝の成績に割合を出す", () => {
  db().prepare("DELETE FROM sns_posts").run();
  const play = project("tool", "spread");
  post(play, "threads", 0, 0);
  const th = `c${code}`;
  post(play, "x", 0, 0);
  const x = `c${code}`;
  const views = [
    { visitor_id: "a", source: th, inapp: "other" },
    { visitor_id: "a", source: th, inapp: "" }, // 別の日にアプリの外で開いても、アプリの中で開いた人として数える
    { visitor_id: "b", source: th, inapp: "other" },
    { visitor_id: "c", source: th, inapp: "" },
    { visitor_id: "d", source: th, inapp: null }, // 列を足す前の訪問は、見分けられない
    { visitor_id: "e", source: x, inapp: "x" },
  ];
  attributePosts(play, views, [{ visitor_id: "c" }, { visitor_id: "e" }]);
  const r = db().prepare("SELECT visits, conversions, inapp_known, known_conversions, inapp_visits, inapp_conversions FROM sns_posts WHERE code = ?").get(th);
  assert.deepEqual({ ...(r as object) }, { visits: 4, conversions: 1, inapp_known: 3, known_conversions: 1, inapp_visits: 2, inapp_conversions: 0 });

  const text = postStatsText();
  assert.match(text, /Threads×遊ぶツール: 投稿1件・訪問4人.*・アプリの中のブラウザ 2\/3人（67%。登録・利用 0）・それ以外 1人（登録・利用 1）/);
  // 人でない読み込みが混ざる前の訪問の注意を添える（提案箱 #154）
  assert.match(text, /2026-12-03 まで）の Threads・Bluesky の訪問には、機械の読み込みが混ざる/);
  assert.match(text, /X×遊ぶツール: .*・アプリの中のブラウザ 1\/1人（100%。登録・利用 1）・それ以外 0人（登録・利用 0）/);

  // 見分けられた訪問がないときは、割合を出さない
  attributePosts(play, views.map((v) => ({ ...v, inapp: null })), []);
  assert.doesNotMatch(postStatsText(), /アプリの中のブラウザ \d/);
});

test("公開サイトの訪問の記録に入れる inapp は、決まった種類か空だけ（それ以外・届かないときは入れない）", () => {
  assert.equal(trackedInApp("x"), "x");
  assert.equal(trackedInApp("other"), "other");
  assert.equal(trackedInApp(""), "");
  assert.equal(trackedInApp("threads"), null);
  assert.equal(trackedInApp(undefined), null);
  assert.equal(trackedInApp(1), null);
});

// 提案箱 #128: X と Threads の差を、同じ案件・時間帯・切り口でそろえた組だけで比べる
test("遊ぶツールの宣伝を、同じ案件・時間帯・切り口の型で X と Threads の両方に出した組だけ並べ、なければ「比較できず」と出す", () => {
  db().prepare("DELETE FROM sns_posts").run();
  const play = project("tool", "spread");
  const other = project("tool", "return");
  const useful = project("tool", "useful");
  // 日本時間 20時（夜）と 9時（朝）
  const at = (pid: number, platform: string, utc: string, type: string | null, visits: number, conv: number) =>
    db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, visits, conversions, angle_type) VALUES (?, ?, ?, '本文', 'posted', 'ai', ?, ?, ?, ?, ?)")
      .run(pid, platform, `c${++code}`, utc, `https://example.com/${code}`, visits, conv, type);
  at(play, "x", "2026-11-20 11:00:00", "question", 5, 3);
  at(play, "threads", "2026-11-21 11:30:00", "question", 20, 1);
  at(play, "threads", "2026-11-22 00:00:00", "question", 9, 0); // 朝: 夜の組には入らない
  at(other, "x", "2026-11-20 11:00:00", "result", 4, 2); // Threads に同じ条件の投稿がない
  at(other, "threads", "2026-11-20 11:00:00", "howto", 30, 0); // 切り口が違う
  at(other, "threads", "2026-11-20 11:00:00", null, 30, 0); // 切り口の型が付いていない
  at(useful, "x", "2026-11-20 11:00:00", "tip", 1, 1);
  at(useful, "threads", "2026-11-20 11:00:00", "tip", 1, 1); // 遊ぶツールではない

  const pairs = pairedPlayStats();
  assert.equal(pairs.length, 1);
  assert.deepEqual({ id: pairs[0].projectId, band: pairs[0].band, x: pairs[0].x, threads: pairs[0].threads },
    { id: play, band: "夜（18〜22時）", x: { n: 1, visits: 5, uses: 3 }, threads: { n: 1, visits: 20, uses: 1 } });
  const t = pairedPlayText();
  assert.match(t, /- t・夜（18〜22時）・問いかけ: X 投稿1件・訪問5人・利用3件 \/ Threads 投稿1件・訪問20人・利用1件/);
  assert.match(t, /組ごとに投稿の件数と合わせて書く/);
  assert.match(t, /媒体の優劣と言い切らない/);
  assert.doesNotMatch(t, /比較できず/);

  db().prepare("DELETE FROM sns_posts WHERE project_id = ? AND platform = 'threads'").run(play);
  assert.equal(pairedPlayStats().length, 0);
  const none = pairedPlayText();
  assert.match(none, /比較できず/);
  assert.match(none, /X と Threads の差を、媒体そのものの差と書かない/);
  assert.doesNotMatch(none, /次に両方で出す予定/);

  // 朝・昼・夕方・夜のどれにも入らない時刻（日本時間 3時）の投稿は、同じ案件・切り口でも組にしない
  db().prepare("DELETE FROM sns_posts").run();
  at(play, "x", "2026-11-20 18:00:00", "question", 5, 3);
  at(play, "threads", "2026-11-21 18:30:00", "question", 20, 1);
  assert.equal(pairedPlayStats().length, 0);
  assert.match(pairedPlayText(), /比較できず/);

  // 次に両方で出す予定がある遊ぶツールを、比べに使う案件として出す（出し終わった予定・片方だけの予定は出さない）
  const plan = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES ('2099-01-01', 'm', '{}')").run().lastInsertRowid);
  const task = (pid: number, platform: string, status = "pending") =>
    db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, project_id, status) VALUES (?, '20:00', 'promo', ?, ?, ?)").run(plan, platform, pid, status);
  db().prepare("UPDATE projects SET title = 'あそび' WHERE id = ?").run(play);
  task(play, "x");
  task(play, "threads");
  task(other, "x");
  task(other, "threads", "done");
  task(useful, "x");
  task(useful, "threads");
  assert.match(pairedPlayText(), /次に両方で出す予定があり、比べに使える案件: あそび（新しい投稿の枠は足さない/);
  db().prepare("DELETE FROM plan_tasks WHERE plan_id = ?").run(plan);
  db().prepare("DELETE FROM daily_plans WHERE id = ?").run(plan);
});
