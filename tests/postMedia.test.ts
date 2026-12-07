import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { backfillPostMedia, db } from "../src/lib/db";
import { isPostMedia, mediaStats, postStatsText } from "../src/lib/postStats";
import { addPost } from "../src/lib/sns";

// 投稿の成績を「動画・画像・文字だけ」で分ける（提案箱 #175）

const project = (kind: string, aim: string | null) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)").run(kind, aim).lastInsertRowid);
let code = 0;
const post = (pid: number, o: { platform?: string; author?: string; media?: string | null; visits?: number; conv?: number; ago?: string }) =>
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, visits, conversions, media) VALUES (?, ?, ?, '本文', 'posted', ?, datetime('now', ?), ?, ?, ?, ?)")
    .run(pid, o.platform ?? "x", `m${++code}`, o.author ?? "ai", o.ago ?? "-1 days", `https://example.com/m${code}`, o.visits ?? 0, o.conv ?? 0, o.media ?? null);

test("場所×案件の型×添付の型ごとに、直近14日とこれまでの全部で、件数・訪問・利用をまとめる（人が手で出した投稿も入れる）", () => {
  db().prepare("DELETE FROM sns_posts").run();
  const play = project("tool", "spread");
  const lp = project("lp", "demand");
  post(play, { author: "human", media: "video", visits: 17, conv: 14, ago: "-20 days" });
  post(play, { media: "none", visits: 1, conv: 0 });
  post(play, { media: "none", visits: 0, conv: 1 });
  post(play, { media: null, visits: 2, conv: 0 });
  post(lp, { platform: "threads", media: "image", visits: 3, conv: 1 });

  const all = mediaStats();
  const video = all.find((r) => r.type === "play" && r.media === "video")!;
  assert.deepEqual({ n: video.n, visits: video.visits, uses: video.uses }, { n: 1, visits: 17, uses: 14 });
  const none = all.find((r) => r.type === "play" && r.media === "none")!;
  assert.deepEqual({ n: none.n, visits: none.visits, uses: none.uses }, { n: 2, visits: 1, uses: 1 });
  assert.equal(all.find((r) => r.type === "lp")!.signups, 1);
  // 直近14日には、20日前の動画の投稿は入らない
  assert.equal(mediaStats(14).some((r) => r.media === "video"), false);

  // 毎日の計画・朝会・定例会議に渡す文に入り、件数が少ない組は偶然の可能性が高いと添える
  const text = postStatsText();
  assert.match(text, /場所×案件の型×添付の型/);
  assert.match(text, /件数が少ない組は偶然の可能性が高い/);
  assert.match(text, /これまでの全部:[\s\S]*- X×遊ぶツール×遊ぶ様子の動画: 投稿1件・訪問17人（1件あたり17.0人）・利用14/);
  assert.match(text, /X×遊ぶツール×文字だけ: 投稿2件・訪問1人（1件あたり0.5人）・利用1/);
  assert.match(text, /X×遊ぶツール×添付の記録なし: 投稿1件/);
  assert.match(text, /Threads×事前登録LP×静止画: 投稿1件・訪問3人（1件あたり3.0人）・登録1/);
});

test("添付の型は3つの値だけを通し、継承した名前（constructor など）は通さない", () => {
  for (const v of ["video", "image", "none"]) assert.equal(isPostMedia(v), true);
  for (const v of ["constructor", "toString", "__proto__", "hasOwnProperty", "", "VIDEO", null, 1]) assert.equal(isPostMedia(v), false);
  // 記録に3つ以外の値が残っていても、集計では「添付の記録なし」に入れる
  db().prepare("DELETE FROM sns_posts").run();
  post(project("tool", "spread"), { media: "constructor" });
  const rows = mediaStats();
  assert.deepEqual(rows.map((r) => [r.media, r.n]), [[null, 1]]);
  assert.match(rows[0].label, /添付の記録なし/);
});

test("投稿を作るときに、付けるものを残す", () => {
  const play = project("tool", "spread");
  const id = addPost(play, "動画の投稿文", "human", "遊ぶ様子の動画", "x", "video");
  assert.equal((db().prepare("SELECT media FROM sns_posts WHERE id = ?").get(id) as { media: string }).media, "video");
  const plain = addPost(play, "人の投稿", "human");
  assert.equal((db().prepare("SELECT media FROM sns_posts WHERE id = ?").get(plain) as { media: string | null }).media, null);
});

test("前の投稿の添付の型を、記録から埋められる範囲で埋める", () => {
  const conn = new Database(":memory:");
  conn.exec(`CREATE TABLE sns_posts (id INTEGER PRIMARY KEY, project_id INTEGER, angle TEXT, text TEXT, author TEXT, status TEXT, posted_at TEXT, post_url TEXT, media TEXT);
    CREATE TABLE play_videos (project_id INTEGER, caption TEXT, ok INTEGER);
    CREATE TABLE events (kind TEXT, message TEXT);`);
  const ins = conn.prepare("INSERT INTO sns_posts (id, project_id, angle, text, author, status, posted_at, post_url) VALUES (?, ?, ?, ?, ?, 'posted', ?, ?)");
  ins.run(1, 1, "遊ぶ様子の動画", "a", "human", "2026-12-02 01:00:00", null); // 切り口から動画
  ins.run(2, 1, null, "動画の投稿文の案", "human", "2026-11-27 01:00:00", null); // 動画の投稿文の案と同じ本文（11/27 の手の投稿など）
  ins.run(3, 2, null, "b", "ai", "2026-12-04 07:00:00", "https://x.com/i/web/status/10"); // 12/4 に動画を付けた
  ins.run(4, 2, null, "c", "ai", "2026-12-04 08:00:00", "https://x.com/i/web/status/1"); // 12/4 に画像を付けた（10 の頭と同じ番号でも取り違えない）
  ins.run(5, 2, null, "d", "ai", "2026-12-04 09:00:00", "https://x.com/i/web/status/20"); // 12/4 で経過から分からない → 空のまま
  ins.run(6, 2, null, "e", "ai", "2026-12-01 09:00:00", "https://threads.net/p/1"); // ふだんの自動投稿 → 文字だけ
  ins.run(7, 2, null, "f", "human", "2026-12-01 09:00:00", null); // 人の投稿で分からない → 空のまま
  ins.run(8, 1, null, "動画の投稿文の案", "ai", "2026-12-04 10:00:00", "https://x.com/i/web/status/30"); // 本文は動画の投稿文の案と同じでも、経過に静止画を付けたと残っていれば静止画
  ins.run(9, 1, "遊ぶ様子の動画", "g", "ai", "2026-12-04 11:00:00", "https://x.com/i/web/status/40"); // 切り口が動画でも、経過に静止画と残っていれば静止画
  ins.run(10, 2, null, "h", "ai", "2026-12-04 12:00:00", "https://x.com/i/web/status/50"); // 静止画を付けた経過の本文に、動画の印の文言が入っていても静止画
  ins.run(11, 2, null, "i", "ai", "2026-12-04 13:00:00", "https://x.com/i/web/status/60"); // 何も付けなかった経過の本文に、動画の印の文言が入っていても動画にしない → 空のまま
  conn.prepare("INSERT INTO play_videos VALUES (1, '動画の投稿文の案', 1)").run();
  conn.prepare("INSERT INTO events VALUES ('sns-post', ?), ('sns-post', ?), ('sns-post', ?), ('sns-post', ?), ('sns-post', ?), ('sns-post', ?)").run(
    "Xに自動で投稿（遊ぶ様子の動画を付けた）: b… https://x.com/i/web/status/10",
    "Xに自動で投稿（遊んだ結果の画面を付けた）: c… https://x.com/i/web/status/1",
    "Xに自動で投稿（遊んだ結果の画面を付けた）: 動画の投稿文の案… https://x.com/i/web/status/30",
    "Xに自動で投稿（遊んだ結果の画面を付けた）: g… https://x.com/i/web/status/40",
    "Xに自動で投稿（遊んだ結果の画面を付けた）: 前回は（遊ぶ様子の動画を付けた）: 投稿… https://x.com/i/web/status/50",
    "Xに自動で投稿: Xに自動で投稿（遊ぶ様子の動画を付けた）: 引用… https://x.com/i/web/status/60",
  );
  backfillPostMedia(conn);
  const got = Object.fromEntries((conn.prepare("SELECT id, media FROM sns_posts").all() as { id: number; media: string | null }[]).map((r) => [r.id, r.media]));
  assert.deepEqual(got, { 1: "video", 2: "video", 3: "video", 4: "image", 5: null, 6: "none", 7: null, 8: "image", 9: "image", 10: "image", 11: null });
});
