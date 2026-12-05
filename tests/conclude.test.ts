import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings, type ProjectRow } from "../src/lib/db";
import { UNDECIDED_HOLD_DAYS, holdsToReview, reviewHold, reviewUndecidedHolds, ruleConclusion } from "../src/lib/holdReview";
import { MAX_RETHINK, UNCLOSED_SQL, UNREACHED_AUTO_KILL_DAYS, concludeOrAsk, concludeProject, getProject, judgePrompt, keepsPublicAfterEnd, unreachedLongEnough } from "../src/lib/loop";
import { resultNote } from "../src/lib/projectStatus";

// 案件に結論を付ける（12/5 に運営者が決めた）
// - 撤退（結論）と公開の終了を切り分ける。ブラウザの中だけで動くツールは、撤退しても公開のまま
// - 再開日のないお休みは、14日で集客に戻すか撤退かを決める
const toolLp = (html: string) => JSON.stringify({ tool: { html } });
const add = (o: { stage?: string; kind?: string; lp?: string | null; needs?: string | null; slug?: string | null; spreadHit?: number | null; publishedAt?: string | null } = {}) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, public_slug, needs, spread_hit, published_at) VALUES ('t', 't', 'p', 's', 'h', 'r', ?, 'claude', ?, 'auto', ?, 1, ?, ?, ?, ?)",
).run(o.stage ?? "live", o.kind ?? "tool", o.lp === undefined ? toolLp("<div>ok</div>") : o.lp, o.slug === undefined ? `s-${Math.random().toString(36).slice(2)}` : o.slug, o.needs ?? null, o.spreadHit ?? null, o.publishedAt ?? null).lastInsertRowid);
const row = (id: number) => getProject(id)!;
const kinds = (id: number) => (db().prepare("SELECT kind FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string }[]).map((r) => r.kind);
saveSettings({ fullAuto: true });
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

test("ブラウザの中だけで動くツールだけ、撤退しても公開のまま残す", () => {
  assert.equal(keepsPublicAfterEnd(row(add())), true);
  assert.equal(keepsPublicAfterEnd(row(add({ kind: "lp", lp: "{}" }))), false);
  // その場で AI・外部の API・共有の保存・記録を使うツールは閉じる（要るもの・コードのどちらでも）
  for (const html of ["labAi.ask()", "labApi.get()", "labShared.save()", "labRecord.add()"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ lp: toolLp(`<script>${html}</script>`) }))), false, html);
  }
  for (const kind of ["ai", "api", "store", "record"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ needs: JSON.stringify([{ kind, what: "x", why: "y" }]) }))), false, kind);
  }
  // 素材など、ブラウザの外の仕組みでない要るものなら残す
  assert.equal(keepsPublicAfterEnd(row(add({ needs: JSON.stringify([{ kind: "other", what: "x", why: "y" }]) }))), true);
  // ツールのコードがないものは閉じる
  assert.equal(keepsPublicAfterEnd(row(add({ lp: null }))), false);
});

test("結論を付けると撤退になり、ツールは公開のまま（閉じ忘れとして拾わない）。LP は受付を終える側に回る", async () => {
  const tool = add();
  await concludeProject(tool, "当たらなかった");
  const t = row(tool);
  assert.equal(t.stage, "killed");
  assert.equal(t.public_kept, 1);
  assert.ok(t.end_reason);
  assert.ok(kinds(tool).includes("conclude") && kinds(tool).includes("keep-public"));
  assert.equal(resultNote(t), "公開のまま");
  const lp = add({ kind: "lp", lp: "{}" });
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'publish', 'm')").run(lp);
  await concludeProject(lp, "当たらなかった");
  const l = row(lp);
  assert.equal(l.stage, "killed");
  assert.equal(l.public_kept, 0);
  assert.equal(resultNote(l), "公開終了");
  const unclosed = (db().prepare(`SELECT id FROM projects p WHERE ${UNCLOSED_SQL}`).all() as { id: number }[]).map((r) => r.id);
  assert.ok(!unclosed.includes(tool));
  // テストでは公開用サイトの設定がないので、LP は閉じられないまま（1時間ごとのやり直しの対象）
  assert.ok(unclosed.includes(lp));
});

test("公開から決めた日数がたち、訪問がごく少ない（届かなかった）ときだけ、基準に届かなくても自動で撤退してよい", () => {
  const now = Date.now();
  const old = row(add({ publishedAt: utc(now - (UNREACHED_AUTO_KILL_DAYS + 1) * 86_400_000) }));
  const fresh = row(add({ publishedAt: utc(now - (UNREACHED_AUTO_KILL_DAYS - 1) * 86_400_000) }));
  const never = row(add({ publishedAt: null }));
  assert.equal(unreachedLongEnough(old, now), true);
  assert.equal(unreachedLongEnough(fresh, now), false);
  assert.equal(unreachedLongEnough(never, now), false);
  // 訪問が十分あれば「届かなかった」ではないので、人に回す側
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, lp_version, source) VALUES (?, '2026-11-01', 500, 0, 0, 1, 'real')").run(old.id);
  assert.equal(unreachedLongEnough(row(old.id), now), false);
});

test("再開日のないお休みは、14日たったものだけを古い順に見直す（再開日のあるもの・承認待ちのあるものは見ない）", () => {
  const now = Date.now();
  const hold = (days: number, until: string | null = null) => {
    const id = add({ stage: "hold" });
    db().prepare("UPDATE projects SET hold_until = ? WHERE id = ?").run(until, id);
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - days * 86_400_000));
    return id;
  };
  const older = hold(UNDECIDED_HOLD_DAYS + 5);
  const due = hold(UNDECIDED_HOLD_DAYS + 1);
  const young = hold(UNDECIDED_HOLD_DAYS - 1);
  const dated = hold(UNDECIDED_HOLD_DAYS + 3, "2099-01-01");
  const waiting = hold(UNDECIDED_HOLD_DAYS + 3);
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status) VALUES (?, 'decision', 'p', 'r', 'pending')").run(waiting);
  const list = holdsToReview(now).map((r) => r.id);
  assert.ok(list.indexOf(older) >= 0 && list.indexOf(older) < list.indexOf(due));
  for (const id of [young, dated, waiting]) assert.ok(!list.includes(id));
});

test("「広がる」の外れのお休みと、前に見直しで戻したのにまたお休みのものは、AIを呼ばずに撤退にする", async () => {
  assert.ok(ruleConclusion({ id: 0, spread_hit: 0 }, false));
  assert.ok(ruleConclusion({ id: 0, spread_hit: null }, true));
  assert.equal(ruleConclusion({ id: 0, spread_hit: null }, false), null);
  assert.equal(ruleConclusion({ id: 0, spread_hit: 1 }, false), null);
  const now = Date.now();
  const id = add({ stage: "hold", spreadHit: 0 });
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - 20 * 86_400_000));
  const p = holdsToReview(now).find((r) => r.id === id)!;
  assert.equal(await reviewHold(p, now), "kill");
  assert.equal(row(id).stage, "killed");
  assert.ok(kinds(id).includes("hold-review"));
});

test("1日に見直すのは決めた件数まで", async () => {
  // ここまでのテストで、今日の見直しは1件（上の「広がる」の外れ）
  const now = Date.now();
  const ids = [0, 1, 2, 3].map(() => {
    const id = add({ stage: "hold", spreadHit: 0 });
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - 30 * 86_400_000));
    return id;
  });
  const r = await reviewUndecidedHolds(now);
  assert.equal(r.killed + r.resumed, 2);
  const killed = ids.filter((id) => (row(id) as ProjectRow).stage === "killed");
  assert.equal(killed.length, 2);
});

test("集客の見直しは2回まで。上限に達したら、判断の選択肢から rethink を外す", () => {
  const id = add({ publishedAt: utc(Date.now() - 10 * 86_400_000) });
  db().prepare("UPDATE projects SET aim = 'useful' WHERE id = ?").run(id);
  for (const t of ["visits", "slow", "early"] as const) assert.match(judgePrompt(row(id), t).system, /continue\|improve\|collect\|rethink\|kill/);
  db().prepare("UPDATE projects SET rethink_count = ? WHERE id = ?").run(MAX_RETHINK, id);
  for (const t of ["visits", "slow", "early"] as const) {
    const sys = judgePrompt(row(id), t).system;
    assert.match(sys, /"decision":"continue\|improve\|collect\|kill"/);
    assert.doesNotMatch(sys, /^- rethink:/m);
    assert.match(sys, /rethink は選べない/);
  }
});

test("全自動でない（設定がオフ・承認モード）の案件は、承認なしで撤退にせず、撤退の判断を人に回す", async () => {
  const manual = add();
  db().prepare("UPDATE projects SET mode = 'manual' WHERE id = ?").run(manual);
  assert.equal(await concludeOrAsk(manual, "当たらなかった"), "asked");
  assert.equal(row(manual).stage, "deciding");
  const a = db().prepare("SELECT status, payload FROM approvals WHERE project_id = ?").get(manual) as { status: string; payload: string };
  assert.equal(a.status, "pending");
  assert.equal(JSON.parse(a.payload).decision, "kill");
  saveSettings({ fullAuto: false });
  const auto = add();
  assert.equal(await concludeOrAsk(auto, "当たらなかった"), "asked");
  saveSettings({ fullAuto: true });
  assert.equal(await concludeOrAsk(add(), "当たらなかった"), "killed");
});
