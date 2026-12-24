import "./setup";
import { saveSettings as setPromoSettings } from "../src/lib/db";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { canRevive, getProject, reviveProject } from "../src/lib/loop";

// 撤退した案件を、集客に戻す（ページを公開のまま残したツールだけ。12/16 に運営者が決めた）

const add = (o: { kept?: number; slug?: string | null; stage?: string; demo?: number } = {}) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, public_kept, public_slug, demo, end_reason, spread_hit) VALUES ('t', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 'spread', ?, ?, ?, 'unspread', 0)")
    .run(o.stage ?? "killed", o.kept ?? 1, o.slug === undefined ? "p1" : o.slug, o.demo ?? 0).lastInsertRowid);

test("撤退してページを公開のまま残したツールは、集客に戻せる。撤退の理由は残し、戻したあとの数字で次の判定をする", () => {
  const id = add();
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, source, lp_version) VALUES (?, '2026-12-01', 12, 3, 0, 'real', 1)").run(id);
  assert.equal(canRevive(getProject(id)!), true);
  reviveProject(id);
  const p = getProject(id)!;
  assert.equal(p.stage, "live");
  assert.equal(p.end_reason, "unspread");
  assert.equal(p.judged_visits, 12);
  assert.ok(p.resumed_at);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'revive'").pluck().get(id) as string, /撤退から、集客に戻しました/);
});

test("ページを閉じた撤退・デモ・撤退でない案件は戻さない", () => {
  for (const id of [add({ kept: 0 }), add({ slug: null }), add({ demo: 1 }), add({ stage: "hold" })]) {
    assert.equal(canRevive(getProject(id)!), false);
    assert.throws(() => reviveProject(id), /ページを公開のまま残して撤退した案件ではありません/);
  }
});

// 眠っている作品の枠と、伸びたら自動で戻す（dormant.ts。12/16 に運営者が決めた）
import { DORMANT_SURGE_MIN, dormantPick, dormantSurges, isDormantDay } from "../src/lib/dormant";
import { swapDormant } from "../src/lib/plan";
import { addDays } from "../src/lib/dayContext";
import { jstToday, reviveSurging } from "../src/lib/loop";

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["metrics", "events", "sns_posts", "approvals", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const dormant = (o: { stage?: string; kept?: number; aim?: string; lastPost?: string | null } = {}) => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, public_kept, public_slug) VALUES ('眠り', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', ?, ?, 'px')")
    .run(o.stage ?? "hold", o.aim ?? "spread", o.kept ?? 1).lastInsertRowid);
  if (o.lastPost) db().prepare("INSERT INTO sns_posts (project_id, platform, code, text, author, status, posted_at) VALUES (?, 'x', ?, 't', 'ai', 'posted', ?)").run(id, `c${id}`, o.lastPost);
  return id;
};

test("眠っている作品の枠は、火曜と金曜（日本時間）", () => {
  assert.equal(isDormantDay("2026-12-15"), true);
  assert.equal(isDormantDay("2026-12-16"), false);
  assert.equal(isDormantDay("2026-12-18"), true);
});

test("眠っている作品は、お休みかページを残した撤退の「広がる」で、宣伝をいちばん長く出していないものから選ぶ", () => {
  reset();
  dormant({ stage: "killed", kept: 0, lastPost: "2026-11-01 10:00:00" }); // ページを閉じた撤退は選ばない
  dormant({ aim: "useful", lastPost: "2026-11-01 10:00:00" }); // 「広がる」でない
  dormant({ stage: "live", lastPost: "2026-11-01 10:00:00" }); // 集客中
  const newer = dormant({ lastPost: "2026-12-10 10:00:00" });
  const older = dormant({ stage: "killed", lastPost: "2026-12-01 10:00:00" });
  assert.equal(dormantPick()?.id, older);
  assert.equal(dormantPick((id) => id !== older)?.id, newer);
});

test("計画の入れ替え: 宣伝の予定のうち、いちばん遅い1件を眠っている作品に替える（文字だけの例外を確かめた予定・宣伝でない予定は替えない）", () => {
  reset();
  const live = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, public_slug) VALUES ('集客中', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread', 'py')").run().lastInsertRowid);
  const sleep = dormant({ lastPost: "2026-12-01 10:00:00" });
  const tasks = [
    { time: "12:00", kind: "promo" as const, platform: "threads", project_id: live, angle: "a", reason: "r" },
    { time: "21:00", kind: "promo" as const, platform: "threads", project_id: live, angle: "b", reason: "r", text_only_reason: "x" },
    { time: "21:30", kind: "promo" as const, platform: "threads", project_id: live, angle: "e", reason: "r", text_only_reason: "確かめていない" },
    { time: "19:00", kind: "promo" as const, platform: "threads", project_id: live, angle: "c", reason: "r" },
    { time: "22:30", kind: "plain" as const, platform: "threads", angle: "d", reason: "r" },
  ];
  // 例外を確かめた予定（21:00）だけを避ける。理由が書いてあっても確かめていない予定（21:30）は替えてよい（PR #453 の ai-review の指摘）
  const r = swapDormant(tasks, (t) => t.angle === "b");
  assert.deepEqual(r, { id: sleep, time: "21:30", platform: "threads" });
  assert.equal(tasks[2].project_id, sleep);
  assert.match(tasks[2].angle, /しばらく宣伝していなかった作品/);
  assert.equal(tasks[0].project_id, live);
  assert.equal(swapDormant([{ time: "12:00", kind: "plain", platform: "threads", angle: "a", reason: "r" }]), null);
});

test("眠っている作品が前の日に伸びたら、自動で集客に戻す（お休みも撤退も。枠に空きがなくても）", () => {
  reset();
  const today = jstToday();
  const visit = (id: number, day: string, v: number) => db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 'real', 1)").run(id, day, v);
  const held = dormant();
  visit(held, addDays(today, -3), 2);
  visit(held, addDays(today, -1), 40);
  const killed = dormant({ stage: "killed" });
  visit(killed, addDays(today, -1), DORMANT_SURGE_MIN);
  const small = dormant();
  visit(small, addDays(today, -1), DORMANT_SURGE_MIN - 1);
  const steady = dormant();
  for (let i = 1; i <= 8; i++) visit(steady, addDays(today, -i), 25); // ずっと25人なら、伸びたとはみなさない
  assert.deepEqual(dormantSurges(today).map((x) => x.id).sort((a, b) => a - b), [held, killed].sort((a, b) => a - b));
  assert.equal(reviveSurging(today), 2);
  assert.equal(getProject(held)!.stage, "live");
  assert.equal(getProject(killed)!.stage, "live");
  assert.equal(getProject(small)!.stage, "hold");
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'revive'").pluck().get(killed) as string, /眠っていた作品が、前の日に訪問20人/);
  // 運営者がその日のうちにお休みに戻したら、同じ伸びで二度は戻さない（PR #453 の ai-review の指摘）
  db().prepare("UPDATE projects SET stage = 'hold' WHERE id = ?").run(held);
  assert.equal(reviveSurging(today), 0);
  assert.equal(getProject(held)!.stage, "hold");
});

// 眠っている作品の枠の不具合の直し（提案箱 #246・#247。12/17）
import { DORMANT_REASON } from "../src/lib/dormant";
import { getSettings, saveSettings } from "../src/lib/db";
import { runTask, type TaskRow } from "../src/lib/plan";
import { metricsProjects } from "../src/lib/publish";

// このファイルは、公開のあとの宣伝（計画・新しい話・眠っている作品の枠・更新のお知らせ）の決まりを確かめる。宣伝を公開したときだけにする設定（12/24 から初めはオン）は外して確かめる
setPromoSettings({ promoLaunchOnly: false });

test("眠っている作品の枠で替えた宣伝は、お休みの作品でも「人が保留にした案件」として見送らない。ふつうの予定は今までどおり見送る（提案箱 #246）", async () => {
  const hold = add({ stage: "hold", slug: "p-hold" });
  const task = (reason: string) => ({ id: 0, plan_id: null, kind: "promo", platform: "threads", project_id: hold, angle: "a", reason }) as unknown as TaskRow;
  const normal = await runTask(task("ふつうの宣伝"));
  assert.deepEqual([normal.status, normal.result], ["skipped", "人が保留にした案件のため見送り"]);
  // 眠っている作品の枠の宣伝は、保留を理由には見送らず、その先の投稿の決まりまで進む（ここでは自動投稿をオフにして、そこで止まるのを確かめる）
  const before = getSettings().autoPost;
  saveSettings({ autoPost: false });
  try {
    const dormant = await runTask(task(`${DORMANT_REASON}（週2回。お休み・撤退にした「広がる」の作品にも、たまに宣伝を出す）`));
    assert.equal(dormant.status, "skipped");
    assert.equal(dormant.result, "自動投稿がオフのため見送り");
    // 宣伝でない予定は、理由の文が同じでも今までどおり見送る（PR #472 の ai-review の指摘）
    const improve = await runTask({ ...task(`${DORMANT_REASON}（週2回）`), kind: "improve" } as TaskRow);
    assert.deepEqual([improve.status, improve.result], ["skipped", "人が保留にした案件のため見送り"]);
  } finally {
    saveSettings({ autoPost: before });
  }
});

test("数字を取り込む案件: ページを公開のまま残して撤退したツールは取り込み、ページを閉じた撤退・撤退した事前登録のページは取り込まない（提案箱 #247）", () => {
  const live = add({ stage: "live", slug: "p-live" });
  const kept = add({ stage: "killed", kept: 1, slug: "p-kept" });
  const closed = add({ stage: "killed", kept: 0, slug: "p-closed" });
  const lpKept = add({ stage: "killed", kept: 1, slug: "p-lp" });
  db().prepare("UPDATE projects SET kind = 'lp' WHERE id = ?").run(lpKept);
  const ids = metricsProjects().map((p) => p.id);
  assert.ok(ids.includes(live));
  assert.ok(ids.includes(kept));
  assert.ok(!ids.includes(closed));
  assert.ok(!ids.includes(lpKept));
});
