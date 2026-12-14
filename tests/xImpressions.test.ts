import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { syncReactions } from "../src/lib/postReactions";

// X の宣伝の投稿は、翌日に反応を読むときに、同じ読み取りで返ってくる表示回数も残す（12/4 に運営者が決めた）

const X_ENV = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];

test("反応の取り込み: X の投稿の表示回数を、手入力がなければ残す。読めなかった投稿と手入力は変えない", async () => {
  X_ENV.forEach((k) => { process.env[k] = "test-dummy"; });
  (globalThis as { __aiLabReactionsAt?: number }).__aiLabReactionsAt = undefined;
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('試し', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const post = (code: string, tweet: string, impressions: number | null) => Number(db().prepare(
    "INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, impressions) VALUES (?, 'x', ?, '本文', 'posted', 'ai', datetime('now', '-30 hours'), ?, ?)",
  ).run(pid, code, `https://x.com/hitoride_app/status/${tweet}`, impressions).lastInsertRowid);
  const auto = post("c-impr-auto", "1001", null);
  const manual = post("c-impr-manual", "1002", 500);
  // 手で入れた数には印が付く（12/14 から。画面で入れると setPostStats が付ける。前からある数は、列を足すときに付ける）
  db().prepare("UPDATE sns_posts SET impressions_by_hand = 1 WHERE id = ?").run(manual);
  const gone = post("c-impr-gone", "1003", null);
  const noCount = post("c-impr-nocount", "1004", null);

  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    asked.push(u);
    if (!u.startsWith("https://api.x.com/2/tweets?")) return new Response(JSON.stringify({}), { status: 200 });
    return new Response(JSON.stringify({
      data: [
        { id: "1001", public_metrics: { like_count: 3, reply_count: 1, retweet_count: 1, quote_count: 1, impression_count: 240 } },
        { id: "1002", public_metrics: { like_count: 0, reply_count: 0, retweet_count: 0, quote_count: 0, impression_count: 120 } },
        // 1003 は消えた投稿（返ってこない）。1004 は表示回数が返ってこない
        { id: "1004", public_metrics: { like_count: 2, reply_count: 0, retweet_count: 0, quote_count: 0 } },
      ],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    await syncReactions();
    assert.ok(asked.some((u) => u.includes("tweet.fields=public_metrics")));
    const row = (id: number) => db().prepare("SELECT likes, replies, reposts, impressions, reactions_at FROM sns_posts WHERE id = ?").get(id) as { likes: number; replies: number; reposts: number; impressions: number | null; reactions_at: string | null };
    assert.deepEqual({ ...row(auto), reactions_at: !!row(auto).reactions_at }, { likes: 3, replies: 1, reposts: 2, impressions: 240, reactions_at: true });
    assert.equal(row(manual).impressions, 500, "運営者が手で入れた数は上書きしない");
    assert.equal(row(gone).impressions, null, "読めなかった投稿は空のまま");
    assert.ok(row(gone).reactions_at, "読めなかった投稿も、読んだことにする（今までどおり）");
    assert.equal(row(noCount).impressions, null, "表示回数が返ってこなければ空のまま");
    assert.equal(row(noCount).likes, 2);
  } finally {
    globalThis.fetch = realFetch;
    X_ENV.forEach((k) => { delete process.env[k]; });
  }
});
