import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { syncReactions } from "../src/lib/postReactions";

// 運営者が手で出した X の投稿も、翌日に反応（いいね・返信・リポスト・表示回数）を読む（12/9 に運営者が決めた）
// 前から読んでいなかった手の投稿は、10日を過ぎていても30日以内なら1回だけ読む

const X_ENV = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];

test("反応の取り込み: 手で出した X の投稿も読む。古い手の投稿は30日以内なら1回だけ。AIの古い投稿は今までどおり読まない", async () => {
  X_ENV.forEach((k) => { process.env[k] = "test-dummy"; });
  (globalThis as { __aiLabReactionsAt?: number }).__aiLabReactionsAt = undefined;
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('試し', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const post = (tweet: string, author: string, ago: string, read: boolean, url = true) => Number(db().prepare(
    `INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, reactions_at) VALUES (?, 'x', ?, '本文', 'posted', ?, datetime('now', ?), ?, ${read ? "datetime('now', '-1 days')" : "NULL"})`,
  ).run(pid, `c-human-${tweet}`, author, ago, url ? `https://x.com/hitoride_app/status/${tweet}` : null).lastInsertRowid);
  const fresh = post("2001", "human", "-30 hours", false);
  const old = post("2002", "human", "-15 days", false);
  const oldRead = post("2003", "human", "-15 days", true);
  const tooOld = post("2004", "human", "-40 days", false);
  const tooNew = post("2005", "human", "-5 hours", false);
  post("2006", "human", "-30 hours", false, false);
  const aiOld = post("2007", "ai", "-15 days", false);
  const aiFresh = post("2008", "ai", "-30 hours", false);
  // Bluesky の手の投稿は、今までどおり読まない
  const bsky = Number(db().prepare(
    "INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url) VALUES (?, 'bluesky', 'c-human-bsky', '本文', 'posted', 'human', datetime('now', '-30 hours'), 'https://bsky.app/profile/hitoride.bsky.social/post/3abc')",
  ).run(pid).lastInsertRowid);

  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const other: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u.includes("bsky")) other.push(u);
    if (!u.startsWith("https://api.x.com/2/tweets?")) return new Response(JSON.stringify({}), { status: 200 });
    const ids = decodeURIComponent(new URL(u).searchParams.get("ids") ?? "").split(",");
    asked.push(...ids);
    return new Response(JSON.stringify({
      data: ids.map((id) => ({ id, public_metrics: { like_count: 5, reply_count: 1, retweet_count: 2, quote_count: 1, impression_count: 300 } })),
    }), { status: 200 });
  }) as typeof fetch;
  try {
    await syncReactions();
    assert.deepEqual(asked.sort(), ["2001", "2002", "2008"], "翌日の手の投稿・読んでいない15日前の手の投稿・翌日のAIの投稿だけを読む");
    const row = (id: number) => db().prepare("SELECT likes, reposts, impressions, reactions_at FROM sns_posts WHERE id = ?").get(id) as { likes: number | null; reposts: number | null; impressions: number | null; reactions_at: string | null };
    assert.deepEqual({ likes: row(fresh).likes, reposts: row(fresh).reposts, impressions: row(fresh).impressions }, { likes: 5, reposts: 3, impressions: 300 });
    assert.equal(row(old).impressions, 300);
    assert.equal(row(oldRead).likes, null, "読んだ手の投稿は読み直さない");
    assert.equal(row(tooOld).reactions_at, null, "30日より前の手の投稿は読まない");
    assert.equal(row(tooNew).reactions_at, null, "出してから20時間たつまでは読まない");
    assert.equal(row(aiOld).reactions_at, null, "AIの投稿は今までどおり10日まで");
    assert.equal(row(aiFresh).impressions, 300);
    assert.deepEqual(other, [], "Bluesky の手の投稿は読みに行かない");
    assert.equal(row(bsky).reactions_at, null);
    const cost = db().prepare("SELECT cost_usd FROM ai_calls WHERE purpose = 'X の投稿の反応の取り込み' ORDER BY id DESC LIMIT 1").get() as { cost_usd: number };
    assert.equal(cost.cost_usd, 3 * 0.005, "読んだ件数の分だけ費用を残す");

    // 2回目は、手の投稿も読み直さない（X は1回だけ）
    asked.length = 0;
    (globalThis as { __aiLabReactionsAt?: number }).__aiLabReactionsAt = undefined;
    await syncReactions();
    assert.deepEqual(asked, []);
  } finally {
    globalThis.fetch = realFetch;
    X_ENV.forEach((k) => { delete process.env[k]; });
  }
});
