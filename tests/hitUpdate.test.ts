import "./setup";
import { saveSettings as setPromoSettings } from "../src/lib/db";
import { atNight } from "./nightClock";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addDays } from "../src/lib/dayContext";
import { HIT_UPDATE_GAP_DAYS, announceHint, finishHitUpdates, hitUpdateDue, hitUpdateInstruction, trimHitUpdate, HIT_UPDATE_TITLE_MAX } from "../src/lib/hitUpdate";
import { jstToday, makeHitUpdateNow } from "../src/lib/loop";

// このファイルは、公開のあとの宣伝（計画・新しい話・眠っている作品の枠・更新のお知らせ）の決まりを確かめる。宣伝を公開したときだけにする設定（12/24 から初めはオン）は外して確かめる
setPromoSettings({ promoLaunchOnly: false });

// 当たった作品の大きめの更新（12/19 に運営者が決めた）
// - 落ち始めたか、遊んだ人の声が届いた当たりに、AI が足す遊び方を1つ決めてルーティンに頼む（全体で1日1件・同じ作品は7日あける）
// - 差し替えは運営者が遊んで決める。承認して差し替わったら、お知らせの投稿を作り、答え合わせを付ける

const reset = () => {
  db().pragma("foreign_keys = OFF");
  try {
    for (const t of ["metrics", "lessons", "events", "ai_calls", "approvals", "sns_posts", "external_voices", "lp_versions", "projects"]) db().prepare(`DELETE FROM ${t}`).run();
  } finally {
    db().pragma("foreign_keys = ON");
  }
};
const addHit = (o: { hit?: boolean; kind?: string; stage?: string } = {}) => {
  const id = Number(db().prepare(`INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, spread_hit, published_at, public_slug, public_version, lp_version, lp)
    VALUES ('捕手30人連続アウト', 't', 'p', '捕って二塁へ投げる', 'h', 'r', ?, 'claude', ?, 'auto', 'spread', ?, datetime('now', '-10 days'), 'catcher', 3, 3, ?)`)
    .run(o.stage ?? "live", o.kind ?? "tool", o.hit === false ? null : 1, JSON.stringify({ headline: "h", tool: { html: "<button>投げる</button>", shareText: "s" } })).lastInsertRowid);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, review) VALUES (?, 3, '{}', '{}')").run(id);
  return id;
};
const visit = (id: number, day: string, visits: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, 'real', 3)").run(id, day, visits);
const voice = (id: number, text: string) => db().prepare("INSERT INTO external_voices (project_id, source, text) VALUES (?, 'sns', ?)").run(id, text);

test("大きめの更新を考える当たり: 声が届いた・落ち始めた公開中のツールの当たりだけ。判断待ち・間隔・1日1件で止める", () => {
  reset();
  const today = jstToday();
  const a = addHit();
  const b = addHit();
  addHit({ hit: false }); // 当たりでない
  addHit({ kind: "lp" }); // ツールでない
  visit(b, addDays(today, -3), 1000);
  visit(b, addDays(today, -1), 300);
  // 声も落ち始めもない当たりは考えない
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [b]);
  assert.equal(hitUpdateDue(today)[0].trigger, "falling");
  // 文のある声が届いた作品を先にする（選ぶだけの答えは数えない）
  db().prepare("INSERT INTO external_voices (project_id, source, choice, text) VALUES (?, 'site', 'fun', '')").run(a);
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [b]);
  voice(a, "変化球の練習モードがほしい");
  assert.deepEqual(hitUpdateDue(today).map((d) => [d.id, d.trigger]), [[a, "voice"], [b, "falling"]]);
  // 判断待ちがある作品は考えない
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'publish', 'p', 'r')").run(a);
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [b]);
  db().prepare("DELETE FROM approvals").run();
  // 前の更新を頼んでから HIT_UPDATE_GAP_DAYS 日たっていない作品は考えない（声は、そのあとに届いたものだけ数える）
  db().prepare(`INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hit-update', 'm', datetime('now', '-${HIT_UPDATE_GAP_DAYS - 1} days'))`).run(a);
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [b]);
  db().prepare(`UPDATE events SET at = datetime('now', '-${HIT_UPDATE_GAP_DAYS + 1} days') WHERE project_id = ?`).run(a);
  db().prepare(`UPDATE external_voices SET at = datetime('now', '-${HIT_UPDATE_GAP_DAYS + 2} days') WHERE project_id = ?`).run(a);
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [b], "声は前の更新より前のものなので数えない");
  voice(a, "もう一つ要望");
  assert.deepEqual(hitUpdateDue(today).map((d) => d.id), [a, b], "前の更新のあとに届いた声は数える");
  // 全体で1日1件まで
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'hit-update', 'm')").run(b);
  assert.deepEqual(hitUpdateDue(today), []);
});

test("大きめの更新の指示と長さ: 今の遊び方を残すことを頭に付け、上限で切る", () => {
  const u = trimHitUpdate({ title: "あ".repeat(100), why: "w", instruction: "1. 変化球を足す", announce: "変化球の練習モード" });
  assert.equal(u.title.length, HIT_UPDATE_TITLE_MAX);
  assert.match(hitUpdateInstruction({ title: "変化球", instruction: "1. 変化球を足す" }), /^大きめの更新「変化球」を足す（当たった作品に遊び方を足す。今の遊び方・見た目・記録・シェアはそのまま残し/);
  assert.match(announceHint("変化球の練習モード"), /新しく「変化球の練習モード」を足した/);
});

const fakeAi = (answer: unknown) => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  globalThis.fetch = (async () => new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify(answer), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  return () => {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  };
};
const withRoutine = async (fn: () => Promise<void>) => {
  const st = getSettings();
  process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01TOOLS/fire";
  process.env.CLAUDE_TOOL_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_TOOL_TOKEN = "x".repeat(40);
  saveSettings({ hitUpdate: true, toolRoutineNormal: true, killSwitch: false, dailyEnabled: true, loopModel: "gpt-6.2-sol" });
  try {
    await fn();
  } finally {
    delete process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL;
    delete process.env.CLAUDE_TOOL_ROUTINE_TOKEN;
    delete process.env.LAB_TOOL_TOKEN;
    saveSettings({ hitUpdate: st.hitUpdate, toolRoutineNormal: st.toolRoutineNormal, killSwitch: st.killSwitch, dailyEnabled: st.dailyEnabled, loopModel: st.loopModel });
  }
};

test("大きめの更新を頼む: AI が決めた1件を、差し替えの判断を人に回す開発待ちにする。同じ日に2件目は考えない", async () => {
  reset();
  const id = addHit();
  voice(id, "変化球で一回も成功できず、練習モードがあるともっと楽しい");
  await withRoutine(async () => {
    const restore = fakeAi({ skip: null, title: "球種を選べる練習モード", why: "苦手な球種を練習しに戻ってくる", instruction: "1. 最初の画面に練習モードのボタンを足す\n2. 球種を選んで何回でも投げられる", announce: "球種を選んで何回でも練習できるモード", check: { why: "w", metric: "revisit", min_visits: 30, days: 7 } });
    try {
      const approvalId = await makeHitUpdateNow();
      assert.ok(approvalId);
      const a = db().prepare("SELECT kind, status, proposal, payload FROM approvals WHERE id = ?").get(approvalId) as { kind: string; status: string; proposal: string; payload: string };
      assert.equal(a.kind, "dev");
      assert.equal(a.status, "pending");
      assert.match(a.proposal, /大きめの更新「球種を選べる練習モード」を足す/);
      const payload = JSON.parse(a.payload) as { instruction: string; update: { title: string; announce: string; trigger: string; plan: { metric: string; before: number }; done?: string }; improve?: unknown };
      assert.match(payload.instruction, /^大きめの更新「球種を選べる練習モード」を足す/);
      assert.equal(payload.update.trigger, "voice");
      assert.equal(payload.update.plan.metric, "revisit");
      assert.equal(payload.update.plan.before, 3);
      // 自動の改善（improve）にはしない（チェックを通っても、人の承認なしで差し替えない）
      assert.equal(payload.improve, undefined);
      // 同じ日には、ほかの当たりも考えない
      const other = addHit();
      voice(other, "別の要望");
      assert.equal(await makeHitUpdateNow(), null);
    } finally {
      restore();
    }
  });
});

test("大きめの更新を頼む: AI が足さないと決めたら、開発待ちを作らず、間隔をあける", async () => {
  reset();
  const id = addHit();
  voice(id, "楽しかった");
  await withRoutine(async () => {
    const restore = fakeAi({ skip: "足してほしい遊び方の声がない" });
    try {
      assert.equal(await makeHitUpdateNow(), null);
      assert.equal(db().prepare("SELECT COUNT(*) FROM approvals").pluck().get(), 0);
      assert.match(db().prepare("SELECT message FROM events WHERE kind = 'hit-update-skip'").pluck().get() as string, /足してほしい遊び方の声がない/);
      assert.deepEqual(hitUpdateDue(addDays(jstToday(), 1)), [], "次の日も、同じ作品は間隔をあける");
    } finally {
      restore();
    }
  });
});

test("大きめの更新を頼む: AI が考えている間に「悪い」と印を付けたら、頼まない", async () => {
  reset();
  const id = addHit();
  voice(id, "要望");
  await withRoutine(async () => {
    const restore = fakeAi({ skip: null, title: "練習モード", why: "w", instruction: "1. 足す", announce: "a" });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      db().prepare("UPDATE projects SET human_review = 'bad' WHERE id = ?").run(id);
      return inner(...args);
    }) as typeof fetch;
    try {
      assert.equal(await makeHitUpdateNow(), null);
      assert.equal(db().prepare("SELECT COUNT(*) FROM approvals").pluck().get(), 0);
      assert.match(db().prepare("SELECT message FROM events WHERE kind = 'hit-update-skip'").pluck().get() as string, /考えている間に頼めない状態になった/);
    } finally {
      restore();
    }
  });
});

const addUpdateDev = (id: number) => Number(db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, payload, decided_at) VALUES (?, 'dev', 'approved', 'p', 'r', ?, datetime('now'))").run(id, JSON.stringify({
  instruction: "大きめの更新「練習モード」を足す",
  update: { title: "練習モード", why: "w", announce: "球種を選んで練習できるモード", trigger: "voice", plan: { why: "w", part: "練習モード", metric: "revisit", minVisits: 30, days: 7, defaulted: [], before: 3, at: new Date().toISOString() } },
})).lastInsertRowid);

test("大きめの更新を出したあと: 運営者が承認して差し替わったら、お知らせを作り、答え合わせを付ける。1回だけ", async () => {
  reset();
  const id = addHit();
  const dev = addUpdateDev(id);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp, review) VALUES (?, 4, '{}', '{}')").run(id);
  // 差し替えの判断の前は待つ
  const pub = Number(db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, lp_version) VALUES (?, 'publish', 'pending', '修正したツールに差し替える', 'r', 4)").run(id).lastInsertRowid);
  const drafts: string[] = [];
  const notes: string[] = [];
  const deps = { draft: async (_: number, h: string) => { drafts.push(h); }, post: async () => null, notify: (t: string) => { notes.push(t); }, now: () => Date.parse("2026-12-19T12:00:00+09:00") };
  assert.equal(await finishHitUpdates(deps), 0);
  db().prepare("UPDATE approvals SET status = 'approved', decided_at = datetime('now') WHERE id = ?").run(pub);
  db().prepare("UPDATE projects SET public_version = 4, lp_version = 4 WHERE id = ?").run(id);
  assert.equal(await finishHitUpdates(deps), 1);
  assert.equal(drafts.length, 1);
  assert.match(drafts[0], /新しく「球種を選んで練習できるモード」を足した/);
  assert.match(notes[0], /大きめの更新「練習モード」を出しました/);
  assert.match(notes[0], /X のお知らせは下書きを作りました/);
  // 答え合わせは、差し替わったのを見つけた時刻から始める（承認の時刻ではない）
  const check = JSON.parse(db().prepare("SELECT improve_check FROM lp_versions WHERE project_id = ? AND version = 4").pluck().get(id) as string) as { metric: string; at: string };
  assert.equal(check.metric, "revisit");
  assert.equal(check.at, new Date(Date.parse("2026-12-19T12:00:00+09:00")).toISOString());
  assert.equal(db().prepare("SELECT json_extract(payload, '$.update.done') FROM approvals WHERE id = ?").pluck().get(dev), "published");
  assert.equal(db().prepare("SELECT json_extract(payload, '$.update.announced') FROM approvals WHERE id = ?").pluck().get(dev), 1);
  assert.equal(await finishHitUpdates(deps), 0, "2回目は出さない");
  assert.equal(drafts.length, 1);
  // お知らせの途中で止まった（announced が false のまま）ものは、次の見回りでお知らせから出し直す
  db().prepare("UPDATE approvals SET payload = json_set(payload, '$.update.announced', json('false')) WHERE id = ?").run(dev);
  await finishHitUpdates(deps);
  assert.equal(drafts.length, 2);
  assert.equal(db().prepare("SELECT json_extract(payload, '$.update.announced') FROM approvals WHERE id = ?").pluck().get(dev), 1);
});

test("大きめの更新のお知らせ: 投稿を止めている作品は、お知らせを出さずに運営者へ知らせる。下書きに失敗したら、作ったとは知らせない", async () => {
  reset();
  const { announceHitUpdate } = await import("../src/lib/hitUpdate");
  const id = addHit();
  const drafts: string[] = [];
  const notes: string[] = [];
  db().prepare("UPDATE projects SET sns_paused = 1 WHERE id = ?").run(id);
  await announceHitUpdate(id, { title: "練習モード", announce: "a" }, { draft: async (_: number, h: string) => { drafts.push(h); }, notify: (t: string) => { notes.push(t); } });
  assert.equal(drafts.length, 0);
  assert.match(notes[0], /投稿を止めているので、お知らせは出していません/);
  db().prepare("UPDATE projects SET sns_paused = 0 WHERE id = ?").run(id);
  await announceHitUpdate(id, { title: "練習モード", announce: "a" }, { draft: async () => { throw new Error("AI が使えない"); }, notify: (t: string) => { notes.push(t); } });
  assert.match(notes[1], /X のお知らせの下書きは作れませんでした/);
});

test("大きめの更新を出したあと: 差し替えを却下したら、お知らせは出さず、もう見ない", async () => {
  reset();
  const id = addHit();
  const dev = addUpdateDev(id);
  db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, lp_version, decided_at) VALUES (?, 'publish', 'rejected', '修正したツールに差し替える', 'r', 4, datetime('now'))").run(id);
  const drafts: string[] = [];
  assert.equal(await finishHitUpdates({ draft: async (_: number, h: string) => { drafts.push(h); }, notify: () => {} }), 0);
  assert.equal(drafts.length, 0);
  assert.equal(db().prepare("SELECT json_extract(payload, '$.update.done') FROM approvals WHERE id = ?").pluck().get(dev), "rejected");
});

test("大きめの更新のお知らせ: Buffer につながっていれば X にもその場で出し、下書きは作らない。つながっていなければ X は下書き", async () => {
  reset();
  const { announceHitUpdate } = await import("../src/lib/hitUpdate");
  const id = addHit();
  const st = getSettings();
  saveSettings({ autoPost: true, killSwitch: false });
  try {
    const noon = () => Date.parse("2026-12-19T12:00:00+09:00");
    const run = async (bufferReady: boolean) => {
      const posted: string[] = [];
      const drafts: string[] = [];
      const notes: string[] = [];
      await announceHitUpdate(id, { title: "図鑑", announce: "石の図鑑" }, {
        platforms: () => ["x", "threads"], bufferReady: () => bufferReady, now: noon,
        post: async (_: number, pl: string) => { posted.push(pl); return { id: 1, url: "u" }; },
        draft: async (_: number, h: string) => { drafts.push(h); }, notify: (t: string) => { notes.push(t); },
      });
      return { posted, drafts, notes };
    };
    const on = await run(true);
    assert.deepEqual(on.posted, ["x", "threads"]);
    assert.equal(on.drafts.length, 0);
    assert.match(on.notes[0], /お知らせをX・Threadsに出しました/);
    const off = await run(false);
    assert.deepEqual(off.posted, ["threads"]);
    assert.equal(off.drafts.length, 1);
    assert.match(off.notes[0], /お知らせをThreadsに出しました。X のお知らせは下書きを作りました/);
    // 夜中（0時16分）に出たときも、その場で出す（12/20 に運営者が8〜22時の決まりを外した。#102 の更新のお知らせが X の下書きのまま出なかった）
    const night: string[] = [];
    const nightDrafts: string[] = [];
    await atNight(() => announceHitUpdate(id, { title: "図鑑", announce: "石の図鑑" }, {
      platforms: () => ["x", "threads"], bufferReady: () => true,
      post: async (_: number, pl: string) => { night.push(pl); return { id: 1, url: "u" }; },
      draft: async (_: number, h: string) => { nightDrafts.push(h); }, notify: () => {},
    }));
    assert.deepEqual(night, ["x", "threads"]);
    assert.equal(nightDrafts.length, 0);
  } finally {
    saveSettings({ autoPost: st.autoPost, killSwitch: st.killSwitch });
  }
});
