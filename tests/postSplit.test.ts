import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { afterSplitText, splitAfterRethink } from "../src/lib/postSplit";
import { getProject, judgePrompt } from "../src/lib/loop";

// 集客を見直したあとの訪問を、どの投稿から来たかで分ける（提案箱 #260）
const since = "2026-12-10 03:00:00";
const day = "2026-12-10";

test("見直した後の訪問を、新しい投稿・前の投稿・それ以外に分ける", () => {
  const s = splitAfterRethink(since, day, { visits: 120, conversions: 6 }, [
    // 見直す前の投稿: 見直した日より前の分は数えず、見直した日からの分だけ「前の投稿から」に入る
    { platform: "x", angle: "前の切り口", posted_at: "2026-12-01 01:00:00", visits: 150, conversions: 5, day_counts: JSON.stringify({ "2026-12-01": [50, 1], "2026-12-10": [60, 2], "2026-12-11": [40, 1] }) },
    // 見直した後の投稿
    { platform: "threads", angle: "新しい切り口", posted_at: "2026-12-10 05:00:00", visits: 0, conversions: 0, day_counts: JSON.stringify({}) },
    { platform: "x", angle: "新しい切り口2", posted_at: "2026-12-11 05:00:00", visits: 7, conversions: 1, day_counts: null }, // 取り込みの前は累計を使う
    // 日ごとの記録がない前の投稿は、分けられないので数だけ書く
    { platform: "bluesky", angle: "古い", posted_at: "2026-11-30 05:00:00", visits: 30, conversions: 0, day_counts: null },
  ]);
  assert.deepEqual(s.oldPosts, { visits: 100, conversions: 3 });
  assert.deepEqual(s.newTotal, { visits: 7, conversions: 1 });
  assert.equal(s.newPosts.length, 2);
  assert.deepEqual(s.newPosts[0], { platform: "threads", angle: "新しい切り口", visits: 0, conversions: 0 });
  assert.equal(s.oldUnknown, 1);
  assert.deepEqual(s.other, { visits: 13, conversions: 2 });
  const text = afterSplitText(s, "利用");
  assert.match(text, /見直した後に出した投稿から: 2件・訪問7・利用1/);
  assert.match(text, /threads「新しい切り口」: 訪問0・利用0/);
  assert.match(text, /見直す前に出した投稿から（流入が続いている分）: 訪問100・利用3（ほかに日ごとの記録がなく分けられない投稿 1件）/);
  assert.match(text, /投稿のリンク以外（検索・直接など）: 訪問13・利用2/);
});

test("それ以外は負にならない（日ごとの人数の数え方の違いで、投稿の分が全体より多いとき）", () => {
  const s = splitAfterRethink(since, day, { visits: 10, conversions: 0 }, [
    { platform: "x", angle: "a", posted_at: "2026-12-01 01:00:00", visits: 20, conversions: 1, day_counts: JSON.stringify({ "2026-12-10": [20, 1] }) },
  ]);
  assert.deepEqual(s.other, { visits: 0, conversions: 0 });
});

test("判断のAIに、見直す前の投稿からの流入を、見直しの効果と分けて渡す", () => {
  const id = Number(db().prepare(
    "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, growth_focus_at) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'auto', '{}', 1, ?)",
  ).run(since).lastInsertRowid);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source, lp_version) VALUES (?, ?, ?, ?, 'real', 1)").run(id, "2026-12-11", 1741, 3);
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, angle, text, status, posted_at, visits, conversions, day_counts) VALUES (?, 'x', ?, '前の切り口', 'old', 'posted', '2026-12-01 01:00:00', 1800, 3, ?)")
    .run(id, `c-${id}-old`, JSON.stringify({ "2026-12-01": [100, 0], "2026-12-11": [1700, 3] }));
  db().prepare("INSERT INTO sns_posts (project_id, platform, code, angle, text, status, posted_at, visits, conversions, day_counts) VALUES (?, 'x', ?, '新しい切り口', 'new', 'posted', '2026-12-11 01:00:00', 0, 0, '{}')")
    .run(id, `c-${id}-new`);
  const sys = judgePrompt(getProject(id)!, "visits");
  const all = `${sys.system}\n${sys.user}`;
  assert.match(all, /見直した後（日付で切った全体）: 訪問 1741人/);
  assert.match(all, /見直した後に出した投稿から: 1件・訪問0・利用0/);
  assert.match(all, /見直す前に出した投稿から（流入が続いている分）: 訪問1700・利用3/);
  assert.match(all, /見直しの効果は「見直した後に出した投稿から」の数字で判断する/);
});
