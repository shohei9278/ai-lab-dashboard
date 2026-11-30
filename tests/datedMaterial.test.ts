import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { db } from "../src/lib/db";
import { outsideText } from "../src/lib/outside";
import { researchText } from "../src/lib/research";
import { meetingMaterial } from "../src/lib/weekly";

// 定例会議などに渡す外の声・調べたこと・提案に日付を付ける（11/30。直し済みの #113 と同じ問題を、古い声から #129 として出し直したため。運営者が直すと決めた）

test("外の声と調べたことに、いつのものかを付ける", () => {
  db().exec("DELETE FROM external_voices; DELETE FROM research");
  db().prepare("INSERT INTO external_voices (at, project_id, source, text) VALUES ('2026-11-26 03:00:00', NULL, 'owner', '#73 で丸を描く途中に画面がずれた')").run();
  db().prepare("INSERT INTO research (at, question, status, summary, done_at) VALUES ('2026-11-25 01:00:00', 'canvas とスクロールの競合', 'answered', 'モバイル全般で起きうる', '2026-11-25 02:00:00')").run();
  assert.match(outsideText(), /【声\d+】2026-11-26・.*丸を描く途中/);
  assert.match(researchText(), /【調べもの\d+】2026-11-25に調べた・問い: canvas/);
});

test("定例会議: 提案に入った日と、やった日を付け、やった提案と同じ問題は、やったあとの根拠があるときだけ出す決まりを渡す", () => {
  db().exec("DELETE FROM plan_requests");
  db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status, created_at, decided_at) VALUES ('丸を描く途中のずれを防ぐ', 'h', 'w', 'review', 'system', 'done', datetime('now', '-4 days'), datetime('now', '-3 days'))").run();
  const m = meetingMaterial("2000-01-01");
  assert.match(m, /\d{4}-\d\d-\d\d 「丸を描く途中のずれを防ぐ」（仕組み向け）→ やった（\d{4}-\d\d-\d\d）/);
  // 入ったのが45日より前でも、最近やった提案は載せる（PR #268 の ai-review の指摘）
  db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status, created_at, decided_at) VALUES ('古くて最近やった提案', 'h', 'w', 'review', 'system', 'done', datetime('now', '-60 days'), datetime('now', '-1 days'))").run();
  db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status, created_at, decided_at) VALUES ('古くて前にやった提案', 'h', 'w', 'review', 'system', 'done', datetime('now', '-60 days'), datetime('now', '-50 days'))").run();
  const m2 = meetingMaterial("2000-01-01");
  assert.match(m2, /古くて最近やった提案/);
  assert.doesNotMatch(m2, /古くて前にやった提案/);
  const weekly = fs.readFileSync(new URL("../src/lib/weekly.ts", import.meta.url), "utf8");
  assert.match(weekly, /「やった」になっている提案と同じ問題は、やった日より後に起きた根拠/);
});

test("日付は年も付ける（年をまたいでも前後が分かる）。SNS のコメントにも日付を付ける（PR #268 の ai-review の指摘）", () => {
  db().exec("DELETE FROM external_voices; DELETE FROM sns_comments");
  db().prepare("INSERT INTO external_voices (at, project_id, source, text) VALUES ('2025-12-31 03:00:00', NULL, 'owner', '年末の声')").run();
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id) VALUES ('コメントの案件', 't', 'p', 's', 'h', 'r', 'live', 'claude')").run().lastInsertRowid);
  const post = Number(db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, status, author) VALUES (?, 'threads', 'dated-c1', 'x', 'posted', 'ai')").run(pid).lastInsertRowid);
  db().prepare("INSERT INTO sns_comments (post_id, project_id, platform, ext_id, author, text, commented_at) VALUES (?, ?, 'threads', 'c1', 'someone', '直したあともずれる', '2026-01-02T01:00:00.000Z')").run(post, pid);
  const t = outsideText();
  assert.match(t, /【声\d+】2025-12-31・.*年末の声/);
  assert.match(t, /2026-01-02・#\d+ SNSのコメント: 直したあともずれる/);
  // 投稿日が分からないコメントは、取り込んだ日を投稿日として書かない
  db().prepare("INSERT INTO sns_comments (post_id, project_id, platform, ext_id, author, text, fetched_at) VALUES (?, ?, 'threads', 'c2', 'someone', '前に投稿されたコメント', '2026-11-30 01:00:00')").run(post, pid);
  assert.match(outsideText(), /投稿日不明（取り込み 2026-11-30）・#\d+ SNSのコメント: 前に投稿されたコメント/);
});
