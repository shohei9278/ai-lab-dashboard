import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { getProject } from "../src/lib/loop";
import { playVideoPath } from "../src/lib/playVideo";
import { launchVideoOn, launchWithVideo, postXOnPublish } from "../src/lib/sns";

// 公開したときの X の宣伝を、遊ぶ様子の動画を付けて出す（12/9 に運営者が決めた。人が来たのは、新しいツールを初めて見せる動画の投稿だけだった）
// 役に立つツールも対象（提案箱 #198）

const noon = () => Date.parse("2026-12-09T12:00:00+09:00");
const addLive = (aim = "spread") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp_version, public_version, public_slug, lp) VALUES ('星', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, 1, 1, ?, ?)")
  .run(aim, `s${Date.now()}${Math.random()}`.replace(".", ""), JSON.stringify({ headline: "h", subheadline: "s", features: [], cta: "c" })).lastInsertRowid);
const addVideo = (pid: number) => {
  const name = `play-${pid}-1.mp4`;
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', '生まれた年の光', '{}', 1)").run(pid, name);
  const at = playVideoPath(name)!;
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, "mp4");
};
const events = (pid: number) => (db().prepare("SELECT message FROM events WHERE project_id = ? ORDER BY id").all(pid) as { message: string }[]).map((e) => e.message);
async function withBuffer(fn: () => Promise<void>) {
  process.env.BUFFER_API_KEY = "test-key";
  saveSettings({ autoPost: true, killSwitch: false, lpBaseUrl: "https://example.com", promoOff: "", monthlyBudgetJpy: 100000, budgetAutopilot: true, autopilotLevel: "saving" });
  try { await fn(); } finally { delete process.env.BUFFER_API_KEY; saveSettings({ budgetAutopilot: false, autopilotLevel: "normal" }); }
}

test("公開の動画: 遊ぶツールと役に立つツールで、Buffer がつながっているときだけ。事前登録のLPは対象外", async () => {
  const play = addLive(), useful = addLive("useful");
  const lp = addLive("useful");
  db().prepare("UPDATE projects SET kind = 'lp' WHERE id = ?").run(lp);
  assert.equal(launchVideoOn(getProject(play)!), false, "Buffer がなければ、今までどおり文だけ");
  assert.equal(launchVideoOn(getProject(useful)!), false, "Buffer がなければ、役に立つツールも文だけ");
  await withBuffer(async () => {
    assert.equal(launchVideoOn(getProject(play)!), true);
    assert.equal(launchVideoOn(getProject(useful)!), true, "役に立つツールも動画付きで出す（提案箱 #198）");
    assert.equal(launchVideoOn(getProject(lp)!), false, "事前登録のLPは対象外のまま");
  });
});

test("公開の動画: 動画がなければ「節約」中でも作って、動画付きで出す。文だけの投稿はしない", async () => {
  await withBuffer(async () => {
    const pid = addLive();
    const calls: string[] = [];
    await launchWithVideo(getProject(pid)!, noon, {
      make: async (id) => { calls.push(`make${id}`); addVideo(id); },
      post: async (id) => { calls.push(`video${id}`); return { id: 1, url: "u", text: "t" }; },
      text: async () => { calls.push("text"); },
    });
    assert.deepEqual(calls, [`make${pid}`, `video${pid}`]);
    assert.ok(events(pid).some((m) => /公開したので、遊ぶ様子の動画を作ります/.test(m)));
    // 使える動画がもうあれば、作らずに出す
    const ready = addLive();
    addVideo(ready);
    const c2: string[] = [];
    await launchWithVideo(getProject(ready)!, noon, { make: async () => { c2.push("make"); }, post: async () => { c2.push("video"); return { id: 1, url: "u", text: "t" }; } });
    assert.deepEqual(c2, ["video"]);
  });
});

test("公開の動画: 作れない・確かめで落ちた・Buffer で出せないときは、文とリンクだけで出す。22時を過ぎたらどちらも出さない。同時に2回は動かない", async () => {
  await withBuffer(async () => {
    const failed = addLive();
    const calls: string[] = [];
    await launchWithVideo(getProject(failed)!, noon, { make: async () => { throw new Error("録画に失敗"); }, post: async () => { calls.push("video"); return null; }, text: async () => { calls.push("text"); } });
    assert.deepEqual(calls, ["text"]);
    assert.ok(events(failed).some((m) => /録画に失敗/.test(m)));
    const rejected = addLive();
    const c2: string[] = [];
    await launchWithVideo(getProject(rejected)!, noon, { make: async (id) => addVideo(id), post: async () => { c2.push("video"); return null; }, text: async () => { c2.push("text"); } });
    assert.deepEqual(c2, ["video", "text"]);
    const late = addLive();
    const c3: string[] = [];
    await launchWithVideo(getProject(late)!, () => Date.parse("2026-12-09T22:05:00+09:00"), { make: async (id) => addVideo(id), post: async () => { c3.push("video"); return null; }, text: async () => { c3.push("text"); } });
    assert.deepEqual(c3, []);
    assert.ok(events(late).some((m) => /送りませんでした（投稿してよい時間/.test(m)));
    const twice = addLive();
    let made = 0;
    const deps = { make: async (id: number) => { made++; await new Promise((ok) => setTimeout(ok, 20)); addVideo(id); }, post: async () => ({ id: 1, url: "u", text: "t" }) };
    await Promise.all([launchWithVideo(getProject(twice)!, noon, deps), launchWithVideo(getProject(twice)!, noon, deps)]);
    assert.equal(made, 1);
  });
});

test("公開時の X の宣伝: 遊ぶツールは、その場で文を出さず、裏で動画を作り始める", async () => {
  await withBuffer(async () => {
    const pid = addLive();
    let started!: () => void;
    const begun = new Promise<void>((ok) => { started = ok; });
    await postXOnPublish(getProject(pid)!, noon, { make: async () => { started(); }, post: async () => null, text: async () => undefined });
    await begun;
    assert.equal(db().prepare("SELECT 1 FROM sns_posts WHERE project_id = ? AND platform = 'x' AND status = 'posted'").get(pid), undefined);
  });
});
