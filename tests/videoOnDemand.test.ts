import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { VIDEO_ON_DEMAND_PER_DAY, completeTask, startVideoForPromo, videoOnDemandToday, type TaskResult, type TaskRow } from "../src/lib/plan";
import { playVideoPath } from "../src/lib/playVideo";
import { promoVideo } from "../src/lib/sns";
import { startTrials } from "../src/lib/trials";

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

test("使える動画: 公開中の版と設計書が違う版の動画は使わない（平面の #90 の動画を、3D に作り直したあとの宣伝に使わない。12/8）", () => {
  const pid = addTool();
  const at = (version: number, design: string, days: number) => {
    db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, payload, decided_at) VALUES (?, 'dev', 'p', 'r', 'approved', ?, datetime('now', ?))").run(pid, JSON.stringify({ design }), `-${days} days`);
    db().prepare("DELETE FROM lp_versions WHERE project_id = ? AND version = ?").run(pid, version);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp, created_at) VALUES (?, ?, '{}', datetime('now', ?))").run(pid, version, `-${days} days`);
  };
  at(11, "平面", 3); at(12, "平面", 2); at(13, "立体", 1);
  const file = addVideo(pid);
  db().prepare("UPDATE play_videos SET version = 11 WHERE project_id = ?").run(pid);
  const live = (v: number) => { db().prepare("UPDATE projects SET public_version = ? WHERE id = ?").run(v, pid); return promoVideo(pid)?.file ?? null; };
  assert.deepEqual([live(11), live(12), live(13)], [file, file, null]);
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

test("動画を作ってから出す予定: 作っている間は実行中のまま試しを待たせ、出せたら「済み」、出せなければ理由を付けて「見送り」にする（#90 は投稿したのに、計画では見送りだった。12/8 に運営者が見つけた）", async () => {
  const keep = getSettings();
  const day = "2099-01-01";
  try {
    for (const [name, when, url] of [["出せた", NOON, "https://x.com/i/web/status/1"], ["時間の外", MIDNIGHT, ""], ["出せない", NOON, null]] as const) {
      clear();
      postable();
      const pid = addTool();
      db().prepare("DELETE FROM plan_trials").run();
      const plan = (db().prepare("SELECT id FROM daily_plans WHERE day = ?").get(day) as { id: number } | undefined)?.id ?? Number(db().prepare("INSERT INTO daily_plans (day, model_id, content) VALUES (?, 'test', '{}')").run(day).lastInsertRowid);
      const id = Number(db().prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, project_id, angle, status, done_at) VALUES (?, '18:40', 'promo', 'x', ?, '動画で見せる', 'running', datetime('now'))").run(plan, pid).lastInsertRowid);
      db().prepare("INSERT INTO plan_trials (plan_id, project_id, question, change, metric, judge_at, hours, min_visits) VALUES (?, ?, 'q', 'c', 'visits', datetime('now', '+2 days'), 24, 5)").run(plan, pid);
      const task = () => db().prepare("SELECT * FROM plan_tasks WHERE id = ?").get(id) as TaskRow & { result_url: string | null };
      const trial = () => db().prepare("SELECT status, started_at FROM plan_trials WHERE project_id = ?").get(pid) as { status: string; started_at: string | null };
      const ends: TaskResult[] = [];
      let made = () => {};
      startVideoForPromo(pid, "動画で見せる", null, null, {
        make: () => new Promise<number>((ok) => { made = () => { addVideo(pid); ok(1); }; }),
        now: () => when,
        post: async () => (url === null ? null : { id: 1, url, text: "出した文" }),
        end: (r) => { ends.push(r); completeTask(task(), r); },
      });
      startTrials();
      assert.deepEqual([task().status, trial().status, trial().started_at], ["running", "open", null], `${name}: 作っている途中`);
      made();
      await settle();
      assert.equal(ends.length, 1, name);
      if (name === "出せた") {
        assert.deepEqual([task().status, task().result, task().result_url, trial().status], ["done", "出した文", url, "open"]);
        assert.ok(trial().started_at, "投稿した時刻から試しを数え始める");
      } else {
        assert.deepEqual([task().status, trial().status], ["skipped", "expired"], name);
        assert.match(task().result ?? "", name === "時間の外" ? /時間の外なので出さなかった/ : /運営者に頼みました.*Buffer で出せなかった/);
      }
    }
    // 予定の記録・切り口の型の記録に失敗しても、出した投稿を運営者に頼み直さない（PR #359 の ai-review の指摘）
    clear();
    postable();
    const typed = addTool();
    const got: TaskResult[] = [];
    startVideoForPromo(typed, "動画で見せる", "result", null, { make: async () => { addVideo(typed); return 1; }, now: () => NOON, post: async () => ({ id: {} as unknown as number, url: "u", text: "t" }), end: (r) => got.push(r) });
    await settle();
    assert.deepEqual([asks(typed), got], [0, [{ status: "done", result: "t", url: "u" }]]);
    clear();
    postable();
    const pid = addTool();
    startVideoForPromo(pid, "動画で見せる", null, null, { make: async () => { addVideo(pid); return 1; }, now: () => NOON, post: async () => ({ id: 1, url: "u", text: "t" }), end: () => { throw new Error("記録の失敗"); } });
    await settle();
    assert.equal(asks(pid), 0);
    assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'plan-task-error' AND message LIKE '%記録の失敗%'").get(pid));
  } finally {
    saveSettings({ autoPost: keep.autoPost, killSwitch: keep.killSwitch, promoOff: keep.promoOff, monthlyBudgetJpy: keep.monthlyBudgetJpy, budgetAutopilot: keep.budgetAutopilot });
    clear();
  }
});
