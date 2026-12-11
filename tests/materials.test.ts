import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { markSeen, materialReach } from "../src/lib/materials";
import { ideaOutsideText } from "../src/lib/loop";
import { outsideText } from "../src/lib/outside";
import { researchText } from "../src/lib/research";

// 材料が実際に AI に届いているか（材料ごとに「集めた数」と「AI に渡した数」を数える。12/5 に運営者が決めた）
const row = (key: string) => materialReach().find((r) => r.key === key)!;

test("材料: 外の声・調べものは、場面を付けて AI に渡す文を作ったときだけ、渡した印を残す（同じ場面は回数だけ増やす）", () => {
  db().exec("DELETE FROM material_seen");
  const start = row("voice");
  const v1 = Number(db().prepare("INSERT INTO external_voices (source, text) VALUES ('sns', '使いにくい')").run().lastInsertRowid);
  const v2 = Number(db().prepare("INSERT INTO external_voices (source, text, at) VALUES ('sns', '古い声', datetime('now', '-40 days'))").run().lastInsertRowid);
  const r1 = Number(db().prepare("INSERT INTO research (question, status) VALUES ('季節は？', 'answered')").run().lastInsertRowid);
  const before = row("voice");
  // 場面がなければ（画面の表示など）印を残さない
  outsideText();
  researchText();
  assert.equal(row("voice").passed, before.passed);
  outsideText(undefined, "朝の計画");
  outsideText(undefined, "朝の計画");
  researchText(undefined, "判断");
  const n = (db().prepare("SELECT n FROM material_seen WHERE kind = 'voice' AND item_id = ? AND scene = '朝の計画'").get(v1) as { n: number }).n;
  assert.equal(n, 2);
  const voice = row("voice");
  assert.equal(voice.passed, before.passed + 1);
  // 直近30日より前に集めた声は、集めた数にも渡した数にも入れない
  assert.ok(db().prepare("SELECT 1 FROM material_seen WHERE kind = 'voice' AND item_id = ?").get(v2));
  assert.equal(voice.collected, start.collected + 1);
  assert.deepEqual(voice.scenes.find((x) => x.scene === "朝の計画")?.n, voice.passed);
  assert.ok(row("research").scenes.some((x) => x.scene === "判断"));
  assert.ok(db().prepare("SELECT 1 FROM material_seen WHERE kind = 'research' AND item_id = ?").get(r1));
  db().prepare("DELETE FROM external_voices WHERE id IN (?, ?)").run(v1, v2);
  db().prepare("DELETE FROM research WHERE id = ?").run(r1);
});

test("材料: 集めた数・渡した数・まだの数。教訓はデモ案件のものを数えない。話題の投稿と欲しい声は、アイデア出しに渡した時刻で数える", () => {
  db().exec("DELETE FROM material_seen");
  const before = row("lesson");
  const demo = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, demo) VALUES ('t', 't', 'p', 's', 'h', 'r', 'killed', 'claude', 1)").run().lastInsertRowid);
  const l1 = Number(db().prepare("INSERT INTO lessons (text) VALUES ('見られた数より使われた数')").run().lastInsertRowid);
  const l2 = Number(db().prepare("INSERT INTO lessons (text) VALUES ('二つ目')").run().lastInsertRowid);
  db().prepare("INSERT INTO lessons (project_id, text) VALUES (?, 'デモの教訓')").run(demo);
  markSeen("lesson", [l1, l1], "アイデア出し");
  // あとで無効にした教訓も、集めた数・渡した数から消さない（PR #326 の ai-review の指摘）
  db().prepare("UPDATE lessons SET active = 0 WHERE id = ?").run(l1);
  const lesson = row("lesson");
  assert.equal(lesson.collected, before.collected + 2);
  assert.equal(lesson.passed, 1);
  assert.deepEqual(lesson.scenes, [{ scene: "アイデア出し", n: 1 }]);
  // 欲しい声: 渡した時刻があるものを渡したとする
  const wBefore = row("wants");
  const tid = `t${Date.now()}`;
  db().prepare("INSERT INTO user_wants (tweet_id, url, text, status, idea_used_at) VALUES (?, 'u', '家計簿を簡単に', 'ok', datetime('now'))").run(`${tid}a`);
  db().prepare("INSERT INTO user_wants (tweet_id, url, text, status) VALUES (?, 'u', '献立を決めたい', 'ok')").run(`${tid}b`);
  const w = row("wants");
  assert.equal(w.collected, wBefore.collected + 2);
  assert.equal(w.passed, wBefore.passed + 1);
  // 話題の投稿: 集めた数には、リンク先の画面を撮れなかった投稿も入れる（渡さないので「まだ」に残る。PR #326 の ai-review の指摘）
  const vBefore = row("viral");
  db().prepare("INSERT INTO viral_posts (tweet_id, url, status, page_shot, idea_used_at) VALUES (?, 'u', 'ok', 1, datetime('now'))").run(`${tid}v1`);
  db().prepare("INSERT INTO viral_posts (tweet_id, url, status, page_shot) VALUES (?, 'u', 'ok', 0)").run(`${tid}v2`);
  const v = row("viral");
  assert.equal(v.collected, vBefore.collected + 2);
  assert.equal(v.passed, vBefore.passed + 1);
  db().prepare("DELETE FROM viral_posts WHERE tweet_id IN (?, ?)").run(`${tid}v1`, `${tid}v2`);
  db().prepare("DELETE FROM user_wants WHERE tweet_id IN (?, ?)").run(`${tid}a`, `${tid}b`);
  db().prepare("DELETE FROM lessons WHERE id IN (?, ?) OR project_id = ?").run(l1, l2, demo);
  db().prepare("DELETE FROM projects WHERE id = ?").run(demo);
});

test("材料: アイデア出しに渡す外の声・調べものにも、「アイデア出し」の場面で渡した印を残す（提案箱 #202）", () => {
  db().exec("DELETE FROM material_seen");
  const v = Number(db().prepare("INSERT INTO external_voices (source, text) VALUES ('sns', 'アイデア出しの声')").run().lastInsertRowid);
  const r = Number(db().prepare("INSERT INTO research (question, status) VALUES ('アイデア出しの調べもの', 'answered')").run().lastInsertRowid);
  const text = ideaOutsideText();
  assert.ok(text.includes(`【声${v}】`));
  assert.ok(db().prepare("SELECT 1 FROM material_seen WHERE kind = 'voice' AND item_id = ? AND scene = 'アイデア出し'").get(v));
  assert.ok(db().prepare("SELECT 1 FROM material_seen WHERE kind = 'research' AND item_id = ? AND scene = 'アイデア出し'").get(r));
  assert.ok(row("voice").scenes.some((x) => x.scene === "アイデア出し"));
  assert.ok(row("research").scenes.some((x) => x.scene === "アイデア出し"));
  assert.ok(row("research").where.startsWith("アイデア出し"));
  db().prepare("DELETE FROM external_voices WHERE id = ?").run(v);
  db().prepare("DELETE FROM research WHERE id = ?").run(r);
});
