import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { GuardError } from "../src/lib/ai";
import { HOLD_REVIEWS_PER_DAY, UNDECIDED_HOLD_DAYS, WAIT_MAX_DAYS, holdsToReview, liveRoom, reviewHold, reviewUndecidedHolds, ruleDecision } from "../src/lib/holdReview";
import { LESSON_RETRIES_PER_DAY, MAX_COLLECT, slotCounts, MAX_RETHINK, cappedChoices, lessonsToRetry, UNCLOSED_SQL, UNREACHED_AUTO_KILL_DAYS, concludeOrAsk, concludeProject, getProject, judgePrompt, keepsPublicAfterEnd, retryMissingLessons, reviewAutoPublished, unreachedLongEnough } from "../src/lib/loop";
import { resultNote } from "../src/lib/projectStatus";
import { heldProjectsText } from "../src/lib/plan";

// 案件に結論を付ける（12/5 に運営者が決めた）
// - 撤退（結論）と公開の終了を切り分ける。ブラウザの中だけで動くツールは、撤退しても公開のまま
// - 再開日のないお休みは、7日で集客に戻すか撤退かを決める（利用0・利用率が低いとはっきりしたものは、日数を待たずに撤退）
const toolLp = (html: string) => JSON.stringify({ tool: { html } });
const add = (o: { stage?: string; kind?: string; lp?: string | null; needs?: string | null; slug?: string | null; spreadHit?: number | null; publishedAt?: string | null } = {}) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, lp, lp_version, public_slug, needs, spread_hit, published_at) VALUES ('t', 't', 'p', 's', 'h', 'r', ?, 'claude', ?, 'auto', ?, 1, ?, ?, ?, ?)",
).run(o.stage ?? "live", o.kind ?? "tool", o.lp === undefined ? toolLp("<div>ok</div>") : o.lp, o.slug === undefined ? `s-${Math.random().toString(36).slice(2)}` : o.slug, o.needs ?? null, o.spreadHit ?? null, o.publishedAt ?? null).lastInsertRowid);
const row = (id: number) => getProject(id)!;
const kinds = (id: number) => (db().prepare("SELECT kind FROM events WHERE project_id = ? ORDER BY id").all(id) as { kind: string }[]).map((r) => r.kind);
saveSettings({ fullAuto: true });
// 集客中の空きの決まり（liveRoom）は、下の「空き」のテストで確かめる。ほかのテストでは空きがある状態にする
saveSettings({ maxLive: 1000 });
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

test("ツールは、撤退しても公開のまま残す。外部の API・記録を使うツールと LP は閉じる（12/20 から、その場で AI・共有の保存を使うツールも残す）", () => {
  assert.equal(keepsPublicAfterEnd(row(add())), true);
  assert.equal(keepsPublicAfterEnd(row(add({ kind: "lp", lp: "{}" }))), false);
  // 外部の API・記録を使うツールは閉じる（要るもの・コードのどちらでも）
  for (const html of ["labApi.get()", "labRecord.add()"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ lp: toolLp(`<script>${html}</script>`) }))), false, html);
  }
  for (const kind of ["api", "record"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ needs: JSON.stringify([{ kind, what: "x", why: "y" }]) }))), false, kind);
  }
  // その場で AI・みんなで共有する保存を使うツールは残す（#90 は共有の保存と AI を使っていて、撤退で閉じ、眠っている作品の宣伝に入らなかった）
  for (const html of ["labAi.ask()", "labShared.save()"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ lp: toolLp(`<script>${html}</script>`) }))), true, html);
  }
  for (const kind of ["ai", "store"]) {
    assert.equal(keepsPublicAfterEnd(row(add({ needs: JSON.stringify([{ kind, what: "x", why: "y" }]) }))), true, kind);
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

test("再開日のないお休みは、7日たったものだけを古い順に AI で見直す（再開日のあるもの・承認待ちのあるものは見ない）", () => {
  assert.equal(UNDECIDED_HOLD_DAYS, 7);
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
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id IN (?, ?, ?, ?, ?)").run(older, due, young, dated, waiting);
});

test("朝の計画の材料: 集客お休みの案件を「人が決めたもの」とは書かず、お休みの理由（60文字まで）と見直しの日数の目安を添える（提案箱 #203）", () => {
  const rested = add({ stage: "hold" });
  const long = add({ stage: "hold" });
  db().prepare("UPDATE projects SET hold_reason = ? WHERE id = ?").run("「広がる」の判定: 3日で訪問2人で、訪問が少なく判断できなかった", rested);
  db().prepare("UPDATE projects SET hold_reason = ? WHERE id = ?").run("あ".repeat(80), long);
  const text = heldProjectsText();
  assert.ok(!text.includes("人が決めたもの"));
  assert.ok(text.startsWith(`集客お休みの案件（宣伝も改善も予定に入れない。再開日がなければ、お休みから${UNDECIDED_HOLD_DAYS}日を目安にお休みの見直しが戻すか撤退かを決める。利用が0か利用率が目標の半分未満なら早めに撤退し、見直しの順番待ちで遅れることもある）`));
  assert.ok(text.includes(`#${rested} `) && text.includes("再開日なし・理由: 「広がる」の判定: 3日で訪問2人で、訪問が少なく判断できなかった"));
  assert.ok(text.includes(`理由: ${"あ".repeat(60)}）`) && !text.includes("あ".repeat(61)));
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id IN (?, ?)").run(rested, long);
});

// 数字を入れる（公開からの合計）
const metric = (id: number, visits: number, uses: number) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, ad_spend_jpy, lp_version, source) VALUES (?, '2026-12-01', ?, ?, 0, 1, 'real')").run(id, visits, uses);

test("お休みの見直しの決まりは利用率で見る。利用0・利用率が低いのは日数を待たずに撤退、利用率が目標以上なら7日で集客に戻す（12/5 に運営者が決めた）", () => {
  const withNums = (visits: number, uses: number, kind = "tool") => {
    const id = add({ stage: "hold", kind, lp: kind === "lp" ? "{}" : undefined });
    metric(id, visits, uses);
    return row(id);
  };
  // ツールの目標は30%。利用0は訪問10人から、低い（15%未満）は訪問20人から決める
  assert.equal(ruleDecision(withNums(10, 0), false, false)?.decision, "kill");
  assert.equal(ruleDecision(withNums(9, 0), false, false), null);
  assert.equal(ruleDecision(withNums(20, 2), false, false)?.decision, "kill");
  assert.equal(ruleDecision(withNums(19, 2), false, false), null);
  // 利用率が目標以上なら、7日たってから集客に戻す（お休みにした理由を尊重する）
  const high = withNums(21, 11);
  assert.equal(ruleDecision(high, false, false), null);
  assert.equal(ruleDecision(high, true, false)?.decision, "resume");
  // その間（15〜30%）は AI が決める
  assert.equal(ruleDecision(withNums(20, 4), true, false), null);
  // 前に見直しで戻したのにまたお休み: 利用率が目標以上でなければ撤退、目標以上なら AI が決める
  assert.equal(ruleDecision(withNums(20, 4), true, true)?.decision, "kill");
  assert.equal(ruleDecision(withNums(3, 0), true, true)?.decision, "kill");
  assert.equal(ruleDecision(high, true, true), null);
  // 訪問が少なくても、実際の利用率が目標以上なら AI に任せる（少ない訪問だけを理由に撤退にしない。PR #319 の ai-review の指摘）
  assert.equal(ruleDecision(withNums(5, 2), true, true), null);
  assert.equal(ruleDecision(withNums(5, 1), true, true)?.decision, "kill");
  // LP は目標が3%なので、訪問10人の登録0では決めない
  assert.equal(ruleDecision(withNums(10, 0, "lp"), true, false), null);
  assert.equal(ruleDecision(withNums(100, 0, "lp"), false, false)?.decision, "kill");
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
});

test("決まりで決まるお休みは、AIを呼ばず、1日の件数にも数えない。利用0なら7日を待たずに撤退する", async () => {
  db().prepare("DELETE FROM events WHERE kind IN ('hold-review', 'hold-review-error', 'hold-review-rule')").run();
  const now = Date.now();
  const held = (days: number, visits: number, uses: number) => {
    const id = add({ stage: "hold" });
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - days * 86_400_000));
    metric(id, visits, uses);
    return id;
  };
  const zero = held(2, 12, 0);
  const high = held(UNDECIDED_HOLD_DAYS + 1, 21, 11);
  const highYoung = held(2, 21, 11);
  const mid = held(UNDECIDED_HOLD_DAYS + 1, 20, 4);
  let called = 0;
  const r = await reviewUndecidedHolds(now, (async () => { called++; return { decision: "kill", reason: "届け方を変えても届かない" }; }) as never);
  assert.equal(row(zero).stage, "killed");
  assert.ok(kinds(zero).includes("hold-review-rule"));
  assert.equal(row(high).stage, "live");
  assert.ok(kinds(high).includes("hold-review-resume"));
  assert.equal(row(highYoung).stage, "hold");
  // AI を呼んだのは、決まりで決まらない mid の1件だけ
  assert.equal(called, 1);
  assert.equal(row(mid).stage, "killed");
  assert.deepEqual(r, { resumed: 1, killed: 2 });
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id = ?").run(highYoung);
});

test("決まりのとおりにできなかった案件は、その案件だけ今日は飛ばして次へ進み、AI の見直しの枠には数えない（PR #319 の ai-review の指摘）", async () => {
  db().prepare("DELETE FROM events WHERE kind IN ('hold-review', 'hold-review-error', 'hold-rule-error')").run();
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
  const now = Date.now();
  const held = (visits: number, uses: number) => {
    const id = add({ stage: "hold" });
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - 2 * 86_400_000));
    metric(id, visits, uses);
    return id;
  };
  const bad = held(12, 0);
  const good = held(12, 0);
  // bad だけ、撤退の途中で失敗する（承認待ちを作るところで、表がないふりをする）
  db().prepare("UPDATE projects SET mode = 'manual' WHERE id = ?").run(bad);
  db().exec("CREATE TRIGGER fail_bad BEFORE INSERT ON approvals WHEN NEW.project_id = " + bad + " BEGIN SELECT RAISE(ABORT, 'テストの失敗'); END");
  try {
    const r = await reviewUndecidedHolds(now, (async () => { throw new Error("AI は呼ばない"); }) as never);
    assert.equal(r.killed, 1);
    assert.equal(row(good).stage, "killed");
    assert.ok(kinds(bad).includes("hold-rule-error"));
    assert.ok(!kinds(bad).includes("hold-review-error"));
    // 今日はもう、その案件で決まりを試さない
    const before = kinds(bad).filter((k) => k === "hold-rule-error").length;
    await reviewUndecidedHolds(now, (async () => { throw new Error("AI は呼ばない"); }) as never);
    assert.equal(kinds(bad).filter((k) => k === "hold-rule-error").length, before);
  } finally {
    db().exec("DROP TRIGGER fail_bad");
  }
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage IN ('hold', 'deciding')").run();
});

test("1日に AI で見直すのは決めた件数まで", async () => {
  db().prepare("DELETE FROM events WHERE kind IN ('hold-review', 'hold-review-error')").run();
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
  const now = Date.now();
  assert.equal(HOLD_REVIEWS_PER_DAY, 10);
  const ids = Array.from({ length: HOLD_REVIEWS_PER_DAY + 2 }, () => {
    const id = add({ stage: "hold" });
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - 30 * 86_400_000));
    return id;
  });
  let called = 0;
  const r = await reviewUndecidedHolds(now, (async () => { called++; return { decision: "kill", reason: "届かなかった" }; }) as never);
  assert.equal(called, HOLD_REVIEWS_PER_DAY);
  assert.equal(r.killed, HOLD_REVIEWS_PER_DAY);
  assert.equal(ids.filter((id) => row(id).stage === "killed").length, HOLD_REVIEWS_PER_DAY);
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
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

// PR #318 の ai-review の指摘
const heldFor = (days: number) => {
  const id = add({ stage: "hold" });
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(Date.now() - days * 86_400_000));
  return id;
};
const resetReviews = () => db().prepare("DELETE FROM events WHERE kind IN ('hold-review', 'hold-review-error')").run();

test("お休みの見直し: AIの返事を待つ間に人が案件を変えたら、その判断は使わない", async () => {
  resetReviews();
  const id = heldFor(20);
  const p = holdsToReview().find((r) => r.id === id)!;
  // 返事を待つ間に、人が再開日を決めた
  const ask = (async () => {
    db().prepare("UPDATE projects SET hold_until = '2099-01-01' WHERE id = ?").run(id);
    return { decision: "kill", reason: "届かなかった" };
  }) as never;
  assert.equal(await reviewHold(p, Date.now(), ask), "changed");
  assert.equal(row(id).stage, "hold");
  assert.equal(row(id).hold_until, "2099-01-01");
  // 人が集客に戻していたら、始める前に飛ばす（AIを呼ばない）
  const id2 = heldFor(20);
  const p2 = holdsToReview().find((r) => r.id === id2)!;
  db().prepare("UPDATE projects SET stage = 'live' WHERE id = ?").run(id2);
  let called = 0;
  assert.equal(await reviewHold(p2, Date.now(), (async () => { called++; return { decision: "kill", reason: "x" }; }) as never), "changed");
  assert.equal(called, 0);
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id IN (?, ?)").run(id, id2);
});

test("お休みの見直し: 1件のAIの判断に失敗しても、その案件だけ今日は飛ばして次へ進む。予算の上限・緊急停止なら全体を止める", async () => {
  resetReviews();
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
  const bad = heldFor(30);
  const good = heldFor(20);
  const ask = (async (o: { projectId: number }) => {
    if (o.projectId === bad) throw new Error("形式が正しくない");
    return { decision: "resume", reason: "季節が来た" };
  }) as never;
  const r = await reviewUndecidedHolds(Date.now(), ask);
  assert.deepEqual(r, { resumed: 1, killed: 0 });
  assert.equal(row(bad).stage, "hold");
  assert.equal(row(good).stage, "live");
  assert.ok(kinds(bad).includes("hold-review-error"));
  // 失敗した案件は、今日はもう見直さない（AIを呼び続けない）
  let called = 0;
  await reviewUndecidedHolds(Date.now(), (async () => { called++; return { decision: "kill", reason: "x" }; }) as never);
  assert.equal(called, 0);
  // 予算の上限なら、全体を止めて記録もしない
  resetReviews();
  const errs = kinds(bad).filter((k) => k === "hold-review-error").length;
  await reviewUndecidedHolds(Date.now(), (async () => { throw new GuardError("今月のAI予算の上限に達しています"); }) as never);
  assert.equal(kinds(bad).filter((k) => k === "hold-review-error").length, errs);
  assert.equal(row(bad).stage, "hold");
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id = ?").run(bad);
});

test("撤退のあとも公開のまま残したツールを、人が「出すべきでなかった」と止めたら、公開を閉じる", async () => {
  const id = add();
  db().prepare("UPDATE projects SET auto_published = 1 WHERE id = ?").run(id);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'publish', 'm')").run(id);
  await concludeProject(id, "当たらなかった");
  assert.equal(row(id).public_kept, 1);
  await reviewAutoPublished(id, "bad", "見せるべきでなかった", true);
  assert.equal(row(id).stage, "killed");
  assert.equal(row(id).public_kept, 0);
  assert.equal(resultNote(row(id)), "公開終了");
  // テストでは公開用サイトの設定がないので閉じられず、1時間ごとのやり直しの対象になる
  const unclosed = (db().prepare(`SELECT id FROM projects p WHERE ${UNCLOSED_SQL}`).all() as { id: number }[]).map((r) => r.id);
  assert.ok(unclosed.includes(id));
});

test("撤退のときに書けなかった教訓は、1日に決めた件数まで書き直す", async () => {
  db().prepare("DELETE FROM events WHERE kind = 'lesson-retry'").run();
  // 撤退から時間がたったものだけが対象なので、ここまでのテストの撤退を2時間前にする
  db().prepare("UPDATE events SET at = datetime('now', '-2 hours') WHERE kind = 'conclude'").run();
  const before = (db().prepare("SELECT COUNT(*) AS n FROM projects p WHERE stage = 'killed' AND EXISTS (SELECT 1 FROM events e WHERE e.project_id = p.id AND e.kind = 'lesson-error') AND NOT EXISTS (SELECT 1 FROM lessons l WHERE l.project_id = p.id)").get() as { n: number }).n;
  assert.ok(before > LESSON_RETRIES_PER_DAY); // ここまでのテストの撤退は、AIのキーがないので教訓を書けていない
  const retries = () => (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'lesson-retry'").get() as { n: number }).n;
  await retryMissingLessons();
  // テストではAIのキーがないので、1件目で止まる（予算・キーの止まりは全体を止めて、次の日にやり直す）
  assert.ok(retries() >= 1 && retries() <= LESSON_RETRIES_PER_DAY);
  // 今日の上限まで書き直したら、それ以上はしない
  while (retries() < LESSON_RETRIES_PER_DAY) db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (NULL, 'system', 'lesson-retry', 'm')").run();
  await retryMissingLessons();
  assert.equal(retries(), LESSON_RETRIES_PER_DAY);
});

test("続けると決める前の「様子を見る」は2回まで。全自動の案件は、自動の改善の上限に達したら改善も選べない（12/5 に運営者が決めた）", () => {
  const id = add({ publishedAt: utc(Date.now() - 10 * 86_400_000) });
  db().prepare("UPDATE projects SET aim = 'useful' WHERE id = ?").run(id);
  assert.deepEqual(cappedChoices(row(id)), {});
  assert.match(judgePrompt(row(id), "visits").system, /"decision":"continue\|improve\|collect\|rethink\|kill"/);
  db().prepare("UPDATE projects SET collect_count = ?, improve_count = 10 WHERE id = ?").run(MAX_COLLECT, id);
  const c = cappedChoices(row(id));
  assert.ok(c.collect && c.improve && !c.rethink);
  const sys = judgePrompt(row(id), "visits").system;
  assert.match(sys, /"decision":"continue\|rethink\|kill"/);
  assert.doesNotMatch(sys, /^- collect:/m);
  assert.doesNotMatch(sys, /^- improve:/m);
  assert.match(sys, /回数の上限で選べないもの: collect/);
  // 育てる段階では、様子を見る・改善は数えない（見直しの上限だけ）
  db().prepare("UPDATE projects SET growth_phase = 1 WHERE id = ?").run(id);
  assert.deepEqual(cappedChoices(row(id)), {});
  // 全自動でない案件の改善は、今までどおり人の判断に回すので外さない
  db().prepare("UPDATE projects SET growth_phase = 0, mode = 'manual' WHERE id = ?").run(id);
  assert.ok(!cappedChoices(row(id)).improve);
});

test("教訓の書き直しは、最後の撤退から時間がたち、それより後の教訓がないものだけ。今日試したものは除き、試したことがないものから選ぶ（PR #318 の ai-review の指摘）", () => {
  const ev = (id: number, kind: string, at: string) => db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', ?, 'm', ?)").run(id, kind, at);
  const killedWith = (lessonAt: string | null) => {
    const id = add({ stage: "killed" });
    if (lessonAt) db().prepare("INSERT INTO lessons (project_id, text, at) VALUES (?, 't', ?)").run(id, lessonAt);
    ev(id, "conclude", "2026-12-01 00:00:00");
    ev(id, "lesson-error", "2026-12-01 00:00:01");
    return id;
  };
  const oldLesson = killedWith("2026-11-20 00:00:00"); // 続けると決めたときの教訓だけ
  const done = killedWith("2026-12-01 00:00:05"); // 撤退の教訓がある
  const triedToday = killedWith(null);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'lesson-retry', 'm')").run(triedToday);
  const triedBefore = killedWith(null);
  ev(triedBefore, "lesson-retry", "2026-12-02 00:00:00");
  const never = killedWith(null);
  // 教訓を書いている途中でサーバーが止まり、失敗の記録がないもの（撤退から時間がたっていれば書き直す）
  const crashed = add({ stage: "killed" });
  ev(crashed, "conclude", "2026-12-01 00:00:00");
  // 撤退したばかりのもの（まだ教訓を書いている途中かもしれないので、書き直さない）
  const justNow = add({ stage: "killed" });
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'conclude', 'm')").run(justNow);
  const ids = lessonsToRetry(1000).map((r) => r.id);
  assert.ok(ids.includes(oldLesson) && ids.includes(crashed));
  assert.ok(!ids.includes(justNow));
  assert.ok(!ids.includes(done) && !ids.includes(triedToday));
  assert.ok(ids.indexOf(never) < ids.indexOf(triedBefore));
});

test("撤退にするときに、公開を残すかも一緒に決める。人が止めたときは残さない（PR #318 の ai-review の指摘）", async () => {
  const kept = add();
  await concludeProject(kept, "当たらなかった");
  assert.equal(row(kept).public_kept, 1);
  const stopped = add();
  db().prepare("UPDATE projects SET auto_published = 1 WHERE id = ?").run(stopped);
  await reviewAutoPublished(stopped, "bad", "", true);
  assert.equal(row(stopped).stage, "killed");
  assert.equal(row(stopped).public_kept, 0);
});

test("お休みの見直し: 集客に戻すのは、集客中に空きがあるときだけ。空きがなければ空き待ちにして AI を呼ばず、空きができたら戻す（12/6 に運営者が決めた）", async () => {
  db().prepare("DELETE FROM events WHERE kind IN ('hold-review', 'hold-review-error', 'hold-rule-error', 'hold-review-wait')").run();
  db().prepare("UPDATE projects SET stage = 'killed' WHERE stage = 'hold'").run();
  const now = Date.now();
  // 作っている途中の案件も上限に数える（loop.ts の slotCounts）
  const live = slotCounts().normal;
  saveSettings({ maxLive: live });
  const held = (visits: number, uses: number, days: number) => {
    const id = add({ stage: "hold" });
    db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'hold', 'm', ?)").run(id, utc(now - days * 86_400_000));
    metric(id, visits, uses);
    return id;
  };
  // 作った順とお休みの古さを逆にする（あとに作った mid のほうが、お休みが古い）
  const high = held(21, 11, UNDECIDED_HOLD_DAYS + 1); // 決まりで戻すもの
  const mid = held(20, 4, UNDECIDED_HOLD_DAYS + 3); // AI が決めるもの
  assert.equal(liveRoom(row(high)).room, 0);
  let asked = "";
  const ask = (async (o: { system: string }) => { asked = o.system; return { decision: "wait", reason: "季節が来る" }; }) as never;
  const r = await reviewUndecidedHolds(now, ask);
  assert.deepEqual(r, { resumed: 0, killed: 0 });
  assert.equal(row(high).stage, "hold");
  assert.ok(kinds(high).includes("hold-review-wait"));
  // 空きがないときは、AI に resume を選ばせない
  assert.match(asked, /いまは集客中に空きがない.*resume は選べない/);
  assert.match(asked, /"decision":"wait\|kill"/);
  assert.equal(row(mid).stage, "hold");
  assert.ok(kinds(mid).includes("hold-review-wait"));
  // 空き待ちのものは、AI を呼ばずに待つ（同じ記録も重ねない）
  let called = 0;
  await reviewUndecidedHolds(now, (async () => { called++; return { decision: "kill", reason: "x" }; }) as never);
  assert.equal(called, 0);
  assert.equal(kinds(high).filter((k) => k === "hold-review-wait").length, 1);
  // 空きが1件できたら、利用率の高いほうから1件だけ戻す（お休みが古いのは mid だが、利用率は high が高い。12/6 に運営者が決めた）
  saveSettings({ maxLive: live + 1 });
  const r2 = await reviewUndecidedHolds(now, (async () => { throw new Error("AI は呼ばない"); }) as never);
  assert.equal(r2.resumed, 1);
  assert.equal(row(high).stage, "live");
  assert.equal(row(mid).stage, "hold");
  // 空き待ちになってから WAIT_MAX_DAYS 日たっても空かなければ、決まりで撤退にする（AI を呼ばない。12/6 に運営者が決めた）
  saveSettings({ maxLive: live + 1 }); // high が戻ったので、また空きがない
  assert.equal(liveRoom(row(mid)).room, 0);
  // 期限は、空き待ちを記録した時刻から数える（now を取ったあとに秒をまたいで記録しても落ちないよう、記録の時刻を起点にする。PR #335 の ai-review の指摘）
  const since = Date.parse(`${(db().prepare("SELECT MIN(at) AS at FROM events WHERE project_id = ? AND kind = 'hold-review-wait'").get(mid) as { at: string }).at.replace(" ", "T")}Z`);
  const r3 = await reviewUndecidedHolds(since + WAIT_MAX_DAYS * 86_400_000 - 1000, (async () => { throw new Error("AI は呼ばない"); }) as never);
  assert.deepEqual(r3, { resumed: 0, killed: 0 });
  assert.equal(row(mid).stage, "hold");
  const r4 = await reviewUndecidedHolds(since + WAIT_MAX_DAYS * 86_400_000, (async () => { throw new Error("AI は呼ばない"); }) as never);
  assert.equal(r4.killed, 1);
  assert.notEqual(row(mid).stage, "hold");
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hold-review-rule' AND message LIKE '%空きを待ったが、集客中に空きが出なかった%'").get(mid));
  saveSettings({ maxLive: 1000 });
  db().prepare("UPDATE projects SET stage = 'killed' WHERE id IN (?, ?)").run(high, mid);
});
