import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { VIDEO_ON_DEMAND_PER_DAY, startVideoForPromo, videoOnDemandToday } from "../src/lib/plan";

// 動画の宣伝で使える動画がないときに、その場で作る（12/6 に運営者が決めた。1日の上限つき）
const addTool = (kind = "tool") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, 'spread')").run(kind).lastInsertRowid);
const asks = (pid: number) => (db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE project_id = ? AND target = 'human'").get(pid) as { n: number }).n;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok)); };
// 頼んだお願いも消す（似た題のお願いは重ねて入れない決まりがあるため。voices.ts の addProposal）
const clear = () => {
  db().prepare("DELETE FROM events WHERE kind IN ('play-video-promo', 'play-video-promo-ask')").run();
  db().prepare("DELETE FROM plan_requests WHERE title LIKE '%画像・動画を付けて%'").run();
};

test("動画をその場で作る: 動くツールでなければ・緊急停止・作っている途中なら作らない", () => {
  clear();
  let made = 0;
  const make = async () => { made++; return 1; };
  assert.equal(startVideoForPromo(addTool("lp"), "動画で見せる", null, null, make), false);
  const keep = getSettings().killSwitch;
  saveSettings({ killSwitch: true });
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, make), false);
  saveSettings({ killSwitch: keep });
  assert.equal(made, 0);
  // 作っている途中（makePlayVideo が断る）なら false
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, () => { throw new Error("いま作っています"); }), false);
  assert.equal(videoOnDemandToday(), 0);
});

test("動画をその場で作る: 1日の上限まで作り、確かめで問題が残ったら運営者に頼む（頼んだ記録は上限に数えない）", async () => {
  clear();
  const pid = addTool();
  let made = 0;
  assert.equal(startVideoForPromo(pid, "割れる瞬間を動画で見せる", null, null, async () => { made++; return 1; }), true);
  await settle();
  assert.equal(made, 1);
  // 確かめを通った動画がないので、運営者に頼む
  assert.equal(asks(pid), 1);
  assert.equal(videoOnDemandToday(), 1);
  // 1日の上限に届いたら、作らない
  assert.equal(VIDEO_ON_DEMAND_PER_DAY, 1);
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, async () => { made++; return 1; }), false);
  assert.equal(made, 1);
  clear();
});

test("動画をその場で作る: 作るのに失敗したら、運営者に頼む", async () => {
  clear();
  const pid = addTool();
  assert.equal(startVideoForPromo(pid, "動画で見せる", null, null, async () => { throw new Error("録画に失敗"); }), true);
  await settle();
  assert.equal(asks(pid), 1);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'play-video-promo-ask' AND message LIKE '%録画に失敗%'").get(pid));
  clear();
});
