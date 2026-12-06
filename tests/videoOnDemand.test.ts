import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { VIDEO_ON_DEMAND_PER_DAY, startVideoForPromo, videoOnDemandToday } from "../src/lib/plan";
import { playVideoPath } from "../src/lib/playVideo";
import { promoVideo } from "../src/lib/sns";

// 動画の宣伝で使える動画がないときに、その場で作る（12/6 に運営者が決めた。1日の上限つき）
const addTool = (kind = "tool") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?, 'spread')").run(kind).lastInsertRowid);
const asks = (pid: number) => (db().prepare("SELECT COUNT(*) AS n FROM plan_requests WHERE project_id = ? AND target = 'human'").get(pid) as { n: number }).n;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((ok) => setImmediate(ok)); };
// 頼んだお願いも消す（似た題のお願いは重ねて入れない決まりがあるため。voices.ts の addProposal）
const clear = () => {
  db().prepare("DELETE FROM events WHERE kind IN ('play-video-promo', 'play-video-promo-ask')").run();
  db().prepare("DELETE FROM plan_requests WHERE title LIKE '%画像・動画を付けて%'").run();
};
// 確かめを通った動画の記録とファイルを作る（file: false ならファイルは作らない）
let seq = 0;
const addVideo = (pid: number, file = true, caption = "割ると中から鉱物が出てきます") => {
  const name = `play-${pid}-${++seq}.mp4`;
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', ?, '{}', 1)").run(pid, name, caption);
  const at = playVideoPath(name)!;
  if (file) { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, "mp4"); }
  return name;
};
// 日本時間の昼（投稿してよい時間）と夜中（時間の外）
const NOON = Date.parse("2026-12-06T03:00:00Z");
const MIDNIGHT = Date.parse("2026-12-06T17:00:00Z");
const postable = () => saveSettings({ autoPost: true, killSwitch: false, promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: false });

test("使える動画: 確かめを通った動画を新しい順に見て、ファイルが残っていて投稿文の案がある最初の1本を選ぶ（PR #338 の ai-review の指摘）", () => {
  const pid = addTool();
  assert.equal(promoVideo(pid), null);
  const old = addVideo(pid);
  addVideo(pid, false); // いちばん新しい動画は、ファイルが消えている
  assert.equal(promoVideo(pid)?.file, old);
  const newer = addVideo(pid);
  assert.equal(promoVideo(pid)?.file, newer);
  addVideo(pid, true, " "); // 投稿文の案が空のものは使わない
  assert.equal(promoVideo(pid)?.file, newer);
});

test("動画をその場で作る: 動くツールでなければ・緊急停止・作っている途中なら作らない", () => {
  clear();
  let made = 0;
  const make = async () => { made++; return 1; };
  assert.equal(startVideoForPromo(addTool("lp"), "動画で見せる", null, null, { make }), false);
  const keep = getSettings().killSwitch;
  saveSettings({ killSwitch: true });
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, { make }), false);
  saveSettings({ killSwitch: keep });
  assert.equal(made, 0);
  // 作っている途中（makePlayVideo が断る）なら false
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, { make: () => { throw new Error("いま作っています"); } }), false);
  assert.equal(videoOnDemandToday(), 0);
});

test("動画をその場で作る: 1日の上限まで作り、確かめで問題が残ったら運営者に頼む（頼んだ記録は上限に数えない）", async () => {
  clear();
  const pid = addTool();
  let made = 0;
  assert.equal(startVideoForPromo(pid, "割れる瞬間を動画で見せる", null, null, { make: async () => { made++; return 1; } }), true);
  await settle();
  assert.equal(made, 1);
  // 確かめを通った動画がないので、運営者に頼む
  assert.equal(asks(pid), 1);
  assert.equal(videoOnDemandToday(), 1);
  // 1日の上限に届いたら、作らない
  assert.equal(VIDEO_ON_DEMAND_PER_DAY, 1);
  assert.equal(startVideoForPromo(addTool(), "動画で見せる", null, null, { make: async () => { made++; return 1; } }), false);
  assert.equal(made, 1);
  clear();
});

test("動画をその場で作る: 作るのに失敗したら、運営者に頼む", async () => {
  clear();
  const pid = addTool();
  assert.equal(startVideoForPromo(pid, "動画で見せる", null, null, { make: async () => { throw new Error("録画に失敗"); } }), true);
  await settle();
  assert.equal(asks(pid), 1);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'play-video-promo-ask' AND message LIKE '%録画に失敗%'").get(pid));
  clear();
});

test("動画をその場で作る: 確かめを通ったら、投稿してよい時間の中なら Buffer で出し、時間の外なら出さずに動画を残す（PR #338 の ai-review の指摘）", async () => {
  const keep = getSettings();
  postable();
  try {
    for (const [when, expectPost] of [[NOON, true], [MIDNIGHT, false]] as const) {
      clear();
      const pid = addTool();
      let posted = 0;
      const ok = startVideoForPromo(pid, "動画で見せる", null, null, {
        make: async () => { addVideo(pid); return 1; },
        now: () => when,
        post: async () => { posted++; return { id: 1, url: "https://x.com/i/web/status/1", text: "t" }; },
      });
      assert.equal(ok, true);
      await settle();
      assert.equal(posted, expectPost ? 1 : 0, String(when));
      assert.equal(asks(pid), 0);
      if (!expectPost) assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'play-video-promo-ask' AND message LIKE '%時間の外%'").get(pid));
    }
  } finally {
    saveSettings({ autoPost: keep.autoPost, killSwitch: keep.killSwitch, promoOff: keep.promoOff, monthlyBudgetJpy: keep.monthlyBudgetJpy, budgetAutopilot: keep.budgetAutopilot });
    clear();
  }
});

test("動画をその場で作る: 作っている間に自動投稿の決まりに当たったら（緊急停止・自動投稿オフ）出さずに運営者に頼み、Buffer で出せなかったときも頼む", async () => {
  const keep = getSettings();
  try {
    for (const change of [{ killSwitch: true }, { autoPost: false }, null]) {
      clear();
      postable();
      const pid = addTool();
      let posted = 0;
      startVideoForPromo(pid, "動画で見せる", null, null, {
        // 作っている間に設定が変わる
        make: async () => { addVideo(pid); if (change) saveSettings(change); return 1; },
        now: () => NOON,
        post: async () => { posted++; return null; },
      });
      await settle();
      assert.equal(posted, change ? 0 : 1, JSON.stringify(change));
      assert.equal(asks(pid), 1, JSON.stringify(change));
    }
  } finally {
    saveSettings({ autoPost: keep.autoPost, killSwitch: keep.killSwitch, promoOff: keep.promoOff, monthlyBudgetJpy: keep.monthlyBudgetJpy, budgetAutopilot: keep.budgetAutopilot });
    clear();
  }
});
