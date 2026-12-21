import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { postStatsText, xVideoAngleStats } from "../src/lib/postStats";

// 切り口の型の成績を、X×遊ぶツール×遊ぶ様子の動画の投稿だけで、中央値も出して数える（提案箱 #277）

const project = (kind: string, aim: string | null) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)").run(kind, aim).lastInsertRowid);
let code = 0;
const post = (pid: number, o: { platform?: string; author?: string; media?: string | null; angle?: string | null; visits?: number; conv?: number }) =>
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author, posted_at, post_url, visits, conversions, media, angle_type) VALUES (?, ?, ?, '本文', 'posted', ?, datetime('now', '-1 days'), ?, ?, ?, ?, ?)")
    .run(pid, o.platform ?? "x", `xa${++code}`, o.author ?? "ai", `https://example.com/xa${code}`, o.visits ?? 0, o.conv ?? 0, o.media ?? "video", o.angle ?? null);

test("X×遊ぶツール×動画の投稿だけを、切り口の型ごとに件数・訪問・利用・中央値・最大で数える", () => {
  db().prepare("DELETE FROM sns_posts").run();
  const play = project("tool", "spread");
  const ret = project("tool", "return");
  const useful = project("tool", "useful");
  // 問いかけ: 4件（1本の当たり 762 があっても中央値は 6）
  post(play, { angle: "question", visits: 4, conv: 1 });
  post(play, { angle: "question", visits: 5 });
  post(ret, { angle: "question", visits: 7, conv: 2, author: "human" });
  post(play, { angle: "question", visits: 762, conv: 30 });
  // 作った理由: 2件（3件未満）
  post(play, { angle: "story", visits: 10 });
  post(play, { angle: "story", visits: 20 });
  post(play, { visits: 3 }); // 型なし
  // 数えないもの: 文字だけ・Threads・役立つツール
  post(play, { angle: "question", media: "none", visits: 1000 });
  post(play, { angle: "question", platform: "threads", visits: 1000 });
  post(useful, { angle: "question", visits: 1000 });

  const rows = xVideoAngleStats();
  assert.deepEqual(rows, [
    { label: "問いかけ", n: 4, visits: 778, uses: 33, median: 6, max: 762 },
    { label: "作った理由・裏側", n: 2, visits: 30, uses: 0, median: 15, max: 20 },
    { label: "未分類", n: 1, visits: 3, uses: 0, median: 3, max: 3 },
  ]);

  const text = postStatsText();
  // 全体の表は残す
  assert.match(text, /切り口の型（全部の場所・添付を混ぜたもの）:/);
  assert.match(text, /切り口の型（X×遊ぶツール×遊ぶ様子の動画の投稿だけ。/);
  assert.match(text, /- 問いかけ: 4件・訪問 計778人・利用 計33・1件あたりの訪問 中央値6人・最大762人\n/);
  assert.match(text, /- 作った理由・裏側: 2件・訪問 計30人・利用 計0・1件あたりの訪問 中央値15人・最大20人（3件未満なので、まだ分からない）/);
});

test("X×遊ぶツール×動画の投稿がなければ、その表は出さない", () => {
  db().prepare("DELETE FROM sns_posts").run();
  post(project("tool", "spread"), { angle: "question", media: "none", visits: 1 });
  assert.deepEqual(xVideoAngleStats(), []);
  assert.doesNotMatch(postStatsText(), /遊ぶ様子の動画の投稿だけ/);
});
