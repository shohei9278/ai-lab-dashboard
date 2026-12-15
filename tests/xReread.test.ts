import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { GROW_VISITS, syncReactions } from "../src/lib/postReactions";
import { addPost, markPosted, setPostStats } from "../src/lib/sns";

// X で伸びている宣伝の投稿（訪問が GROW_VISITS 人以上・3日以内）は、1・3・6・20・70時間の区切りごとに読み直す（12/14 に運営者が決めた）
// #101 の動画の投稿は、出した日のうちに表示が850回から3000回を超えたが、翌日の1回だけでは伸び方が分からなかった

const X_ENV = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];
let tweet = 7000;

const addProject = () => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('三塁手', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
// 出してから agoH 時間・訪問 visits 人の X の投稿。readAtH があれば、出してからその時間に読んだことにする
const post = (pid: number, agoH: number, visits: number, readAtH: number | null = null, author: "ai" | "human" = "human") => {
  const id = addPost(pid, "本塁から三塁まで27.4m #野球", author, null, "x");
  markPosted(id);
  db().prepare(`UPDATE sns_posts SET posted_at = datetime('now', ?), visits = ?, post_url = ?, reactions_at = ${readAtH === null ? "NULL" : "datetime('now', ?)"} WHERE id = ?`)
    .run(...[`-${agoH * 60} minutes`, visits, `https://x.com/hitoride_app/status/${++tweet}`, ...(readAtH === null ? [] : [`-${(agoH - readAtH) * 60} minutes`]), id]);
  return id;
};
const row = (id: number) => db().prepare("SELECT impressions, likes, impressions_by_hand AS hand, reactions_at FROM sns_posts WHERE id = ?").get(id) as { impressions: number | null; likes: number | null; hand: number; reactions_at: string | null };
const reads = (id: number) => db().prepare("SELECT impressions, likes, visits FROM sns_post_reads WHERE post_id = ? ORDER BY id").all(id) as { impressions: number | null; likes: number | null; visits: number }[];

async function sync(answer: (id: string) => { like_count: number; impression_count: number } | null): Promise<string[]> {
  X_ENV.forEach((k) => { process.env[k] = "test-dummy"; });
  (globalThis as { __aiLabReactionsAt?: number }).__aiLabReactionsAt = undefined;
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (!u.startsWith("https://api.x.com/2/tweets?")) return new Response(JSON.stringify({}), { status: 200 });
    const ids = decodeURIComponent(new URL(u).searchParams.get("ids") ?? "").split(",");
    asked.push(...ids);
    const data = ids.flatMap((id) => { const a = answer(id); return a ? [{ id, public_metrics: { like_count: a.like_count, reply_count: 0, retweet_count: 0, quote_count: 0, impression_count: a.impression_count } }] : []; });
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch;
  try {
    await syncReactions();
  } finally {
    globalThis.fetch = realFetch;
    X_ENV.forEach((k) => { delete process.env[k]; });
  }
  return asked;
}
const idOf = (id: number) => (db().prepare("SELECT post_url FROM sns_posts WHERE id = ?").get(id) as { post_url: string }).post_url.split("/").pop()!;

test("読み直し: 伸びている投稿だけ、まだ読んでいない区切りを過ぎたら読み、表示回数を上書きして、読むたびの数を残す", async () => {
  const pid = addProject();
  const growing = post(pid, 2, GROW_VISITS + 68);
  const quiet = post(pid, 2, 3);
  let impressions = 850;
  let asked = await sync(() => ({ like_count: 5, impression_count: impressions }));
  assert.deepEqual(asked, [idOf(growing)], "伸びている投稿だけを、1時間の区切りで読む（伸びていない投稿は20時間後まで読まない）");
  assert.equal(row(growing).impressions, 850);
  assert.equal(row(quiet).reactions_at, null);

  // 同じ区切りの中では読み直さない（1時間の区切りは読んだ。3時間の区切りはまだ）
  asked = await sync(() => ({ like_count: 9, impression_count: 999 }));
  assert.deepEqual(asked, []);

  // 3時間の区切りを過ぎたら読み直し、自動で読んだ表示回数は新しい数に上書きする
  db().prepare("UPDATE sns_posts SET posted_at = datetime('now', '-200 minutes'), reactions_at = datetime('now', '-80 minutes'), visits = 271 WHERE id = ?").run(growing);
  impressions = 3000;
  asked = await sync(() => ({ like_count: 40, impression_count: impressions }));
  assert.deepEqual(asked, [idOf(growing)]);
  assert.deepEqual([row(growing).impressions, row(growing).likes], [3000, 40]);
  assert.deepEqual(reads(growing), [{ impressions: 850, likes: 5, visits: 78 }, { impressions: 3000, likes: 40, visits: 271 }]);
});

test("読み直し: 運営者が手で入れた表示回数は上書きしない。前に読んだ投稿が読めなくなっても、前の数のまま残す", async () => {
  const pid = addProject();
  const hand = post(pid, 7, 50, 2);
  setPostStats(hand, { impressions: 1234 });
  assert.equal(row(hand).hand, 1);
  const gone = post(pid, 7, 50, 2);
  db().prepare("UPDATE sns_posts SET likes = 12, impressions = 900 WHERE id = ?").run(gone);
  const asked = await sync((id) => (id === idOf(gone) ? null : { like_count: 3, impression_count: 5000 }));
  assert.deepEqual(asked.sort(), [idOf(hand), idOf(gone)].sort(), "6時間の区切りで読む");
  assert.deepEqual([row(hand).impressions, row(hand).likes], [1234, 3], "反応は入れるが、手で入れた表示回数はそのまま");
  assert.deepEqual([row(gone).impressions, row(gone).likes], [900, 12], "読めなかったら、前の数のまま");
  assert.notEqual(row(gone).reactions_at, null);
  assert.deepEqual(reads(gone), [], "読めなかったときは履歴に入れない");
  // 表示回数を空にしたら、自動で読んだいちばん新しい数に戻し、印を外す（PR #431 の ai-review の指摘）
  setPostStats(hand, { impressions: null });
  assert.deepEqual([row(hand).impressions, row(hand).hand], [5000, 0]);
  // まだ自動で読んでいない投稿は、空にする
  const fresh = post(pid, 1, 0);
  setPostStats(fresh, { impressions: 77 });
  setPostStats(fresh, { impressions: null });
  assert.deepEqual([row(fresh).impressions, row(fresh).hand], [null, 0]);
});

test("読み直し: 3日を過ぎた投稿・SNSで消した投稿は、伸びていても読み直さない", async () => {
  const pid = addProject();
  // 70時間の区切りをまだ読んでいなくても、出してから82時間を過ぎたら読まない（期限で外れることを確かめる。PR #431 の ai-review の指摘）
  const old = post(pid, 83, 300, 21);
  const removed = post(pid, 2, 300);
  db().prepare("UPDATE sns_posts SET status = 'deleted' WHERE id = ?").run(removed);
  const asked = await sync(() => ({ like_count: 1, impression_count: 10 }));
  assert.deepEqual(asked.filter((id) => [idOf(old), idOf(removed)].includes(id)), []);
});
