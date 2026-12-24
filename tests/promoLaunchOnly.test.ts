import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { DORMANT_REASON } from "../src/lib/dormant";
import { announceHitUpdate } from "../src/lib/hitUpdate";
import { runTask, swapDormant } from "../src/lib/plan";
import { LAUNCH_ONLY, promoNews } from "../src/lib/promoNews";

// 宣伝の投稿は、作品を公開したときの1件だけにする（12/24 に運営者が決めた。タイムラインを作品の一覧のように見せるため）

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const add = (publishedAgoH: number, stage = "live") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, published_at, public_slug) VALUES ('遊び', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'auto', 'spread', ?, ?)")
  .run(stage, utc(Date.now() - publishedAgoH * 3_600_000), `p${Math.floor(Math.random() * 1e9)}`).lastInsertRowid);

test("宣伝は公開したときだけ: 初めからオン。新作の日・大きめの更新のあとでも、公開のあとの宣伝の話はない", () => {
  reset();
  assert.equal(getSettings().promoLaunchOnly, true);
  const fresh = add(3);
  assert.equal(promoNews(fresh), null, "公開から3時間でも、2件目の宣伝はしない");
  const old = add(24 * 10);
  db().prepare("INSERT INTO events (at, project_id, actor, kind, message) VALUES (?, ?, 'system', 'hit-update-published', 'x')").run(utc(Date.now() - 3_600_000), old);
  assert.equal(promoNews(old), null);
  // 外せば、前の決まり（新作の日・大きめの更新）に戻る
  saveSettings({ promoLaunchOnly: false });
  try {
    assert.equal(promoNews(fresh)?.kind, "launch");
    assert.equal(promoNews(old)?.kind, "update");
  } finally {
    saveSettings({ promoLaunchOnly: true });
  }
});

test("宣伝は公開したときだけ: 朝の計画の宣伝の予定は、眠っている作品の枠も含めて見送る。眠っている作品への入れ替えもしない", async () => {
  reset();
  const fresh = add(3);
  const task = (reason: string | null) => ({ id: 1, plan_id: 1, kind: "promo", platform: "threads", project_id: fresh, angle: "遊び方", reason, status: "pending", at_time: "19:00" }) as unknown as Parameters<typeof runTask>[0];
  assert.deepEqual(await runTask(task("新作の日")), { status: "skipped", result: LAUNCH_ONLY });
  assert.deepEqual(await runTask(task(`${DORMANT_REASON}（週2回）`)), { status: "skipped", result: LAUNCH_ONLY });
  const sleep = add(24 * 30, "hold");
  const tasks = () => [{ time: "20:00", kind: "promo" as const, platform: "threads", project_id: fresh, angle: "a", reason: "r" }];
  // 同じ条件で、設定を外せば眠っている作品に入れ替わる（入れ替えの条件がそろっていることを先に確かめる。PR #529 の ai-review の指摘）
  saveSettings({ promoLaunchOnly: false });
  try {
    assert.equal(swapDormant(tasks())?.id, sleep);
  } finally {
    saveSettings({ promoLaunchOnly: true });
  }
  assert.equal(swapDormant(tasks()), null);
});

test("宣伝は公開したときだけ: 大きめの更新のお知らせは出さず、下書きも作らずに、運営者へ知らせる", async () => {
  reset();
  const id = add(24 * 10);
  const drafts: string[] = [];
  const posts: string[] = [];
  const notes: string[] = [];
  await announceHitUpdate(id, { title: "練習モード", announce: "a" }, {
    draft: async (_: number, h: string) => { drafts.push(h); },
    post: async (_: number, pl: string) => { posts.push(pl); return null; },
    notify: (t: string) => { notes.push(t); },
    platforms: () => ["threads", "bluesky"],
  } as Parameters<typeof announceHitUpdate>[2]);
  assert.deepEqual([drafts.length, posts.length], [0, 0]);
  assert.match(notes[0], /宣伝は作品を公開したときだけにしているので、お知らせは出していません/);
});
