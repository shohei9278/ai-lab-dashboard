import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { addPost, deletePost, listPosts, markPostDeleted, markPosted, updatePostText } from "../src/lib/sns";
import { recentAiPosts } from "../src/lib/postStats";

// 出したあとに SNS で消した投稿に印を付け、画面の一覧と数字の集計から外す（12/14 に運営者が決めた。#101 の、直す前の版で出してすぐ消した投稿）
const addProject = () => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('三塁手', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
const status = (id: number) => (db().prepare("SELECT status FROM sns_posts WHERE id = ?").get(id) as { status: string }).status;

test("SNSで消した投稿: 印を付けると、一覧と、投稿済みで絞る集計から外れ、行と経過は残る", () => {
  const pid = addProject();
  const gone = addPost(pid, "直す前の版の動画", "ai", "遊ぶ様子の動画", "x", "video");
  const kept = addPost(pid, "直した版の動画", "human", "遊ぶ様子の動画", "x", "video");
  for (const id of [gone, kept]) markPosted(id);
  db().prepare("UPDATE sns_posts SET post_url = 'https://x.com/a/status/1', visits = 0 WHERE id = ?").run(gone);
  assert.deepEqual(recentAiPosts().filter((p) => p.table === "sns_posts" && p.id === gone).length, 1);

  markPostDeleted(gone);
  assert.equal(status(gone), "deleted");
  assert.deepEqual(listPosts(pid).map((p) => p.id), [kept]);
  // 投稿済みで絞る集計（あとから確かめる AI の投稿の一覧など）からも外れる
  assert.equal(recentAiPosts().some((p) => p.table === "sns_posts" && p.id === gone), false);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'sns-deleted'").get(pid) as { message: string }).message, /Xで消した投稿を、画面と数字の集計から外しました（訪問 0人）: 直す前の版の動画/);
});

test("SNSで消した投稿: 投稿済みにだけ付けられる。消した投稿・投稿済みは、下書きの操作（文を変える・投稿済みにする・行を消す）を受け付けない", () => {
  const pid = addProject();
  const draft = addPost(pid, "下書き", "ai");
  assert.throws(() => markPostDeleted(draft), /投稿済みの投稿だけ/);
  const posted = addPost(pid, "出した", "ai");
  markPosted(posted);
  assert.throws(() => deletePost(posted), /下書きだけを消せます/);
  markPostDeleted(posted);
  assert.throws(() => markPostDeleted(posted), /投稿済みの投稿だけ/);
  assert.throws(() => markPosted(posted), /下書きでない投稿は、投稿済みにできません/);
  assert.throws(() => updatePostText(posted, "変える"), /投稿済みの文は変えられません/);
  assert.throws(() => deletePost(posted), /下書きだけを消せます/);
  assert.equal(status(posted), "deleted");
  // 下書きは今までどおり消せる
  deletePost(draft);
  assert.equal(db().prepare("SELECT 1 FROM sns_posts WHERE id = ?").get(draft), undefined);
});
