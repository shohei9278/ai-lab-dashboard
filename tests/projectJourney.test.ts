import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { JOURNEY_MAX_ITEMS, buildJourney, cut, versionNote, projectJourney, type JourneyInput } from "../src/lib/projectJourney";
import { getProject } from "../src/lib/loop";

// 案件のあゆみ（誕生 → 公開 → 反応 → 直し → 結果 → 教訓。12/1 に運営者が決めた）

const base = (p: Partial<JourneyInput["p"]> = {}, x: Partial<JourneyInput> = {}): JourneyInput => ({
  p: {
    created_at: "2026-11-20 01:00:00", published_at: null, public_slug: null, auto_published: 0, stage: "idea", end_reason: null, judged_at: null,
    aim: "spread", genre: "ガチャ", idea_model: "claude-opus-5-5", hypothesis: "結果を見せ合いたくなる", spread_hit: null, ...p,
  },
  author: "Claude", convNoun: "使った人", versions: [], trials: [], visits: 0, conversions: 0, firstVisitDay: null, posts: 0, lessons: [], ...x,
});
const byKey = (steps: ReturnType<typeof buildJourney>) => Object.fromEntries(steps.map((s) => [s.key, s]));

test("あゆみ: 6つの段を決まった順に出す", () => {
  assert.deepEqual(buildJourney(base()).map((s) => s.key), ["born", "published", "reaction", "fix", "result", "lesson"]);
});

test("あゆみ: アイデアの段階は、誕生だけが済み", () => {
  const s = byKey(buildJourney(base()));
  assert.equal(s.born.done, true);
  assert.equal(s.born.title, "Claudeのアイデア");
  assert.deepEqual(s.born.items, ["ねらい: 広がる・ガチャ", "確かめたいこと: 結果を見せ合いたくなる"]);
  assert.equal(s.born.at, "11-20");
  for (const k of ["published", "reaction", "fix", "result", "lesson"]) assert.equal(s[k].done, false, k);
  assert.equal(s.published.title, "まだ公開していない");
  assert.equal(s.reaction.title, "公開してから");
});

test("あゆみ: 作者を伏せるとき・運営者の企画のときの誕生", () => {
  assert.match(byKey(buildJourney(base({}, { author: null }))).born.title, /伏せています/);
  assert.equal(byKey(buildJourney(base({ idea_model: "owner" }))).born.title, "運営者の企画から作った");
  // 運営者の企画は、作者を伏せている間も「運営者の企画」と出す（案件の画面の企画の欄と同じ。運営者がこのままでよいと決めた）
  assert.equal(byKey(buildJourney(base({ idea_model: "owner" }, { author: null }))).born.title, "運営者の企画から作った");
});

test("あゆみ: 公開したあとの版と試しを、新しい順に直しに並べる（公開の前の版は入れない）", () => {
  const s = byKey(buildJourney(base(
    { stage: "live", published_at: "2026-11-21 03:00:00", public_slug: "x", auto_published: 1 },
    {
      versions: [
        { version: 1, created_at: "2026-11-20 05:00:00", note: "最初の版", check_verdict: null },
        { version: 2, created_at: "2026-11-23 05:00:00", note: "ボタンを大きく", check_verdict: "better" },
      ],
      trials: [{ id: 1, created_at: "2026-11-24 00:00:00", question: "動画で紹介すると訪問が増えるか", status: "open", verdict: null, started_at: null }],
      visits: 30, conversions: 4, firstVisitDay: "2026-11-21", posts: 2,
    },
  )));
  assert.equal(s.published.title, "人の承認なしで、AI が公開した");
  assert.equal(s.published.at, "11-21");
  assert.equal(s.reaction.done, true);
  assert.equal(s.reaction.title, "訪問 30人・使った人 4人");
  assert.deepEqual(s.reaction.items, ["最初の訪問: 11-21", "宣伝の投稿: 2件"]);
  assert.equal(s.fix.title, "直し 1回・試し 1件");
  assert.deepEqual(s.fix.items, ["11-24 試し: 動画で紹介すると訪問が増えるか（開始待ち）", "11-23 第2版: ボタンを大きく（良くなった）"]);
  assert.equal(s.result.done, false);
  assert.match(s.result.title, /^まだ/);
});

test("あゆみ: 直しと教訓は多ければ上限までにして、残りの数を書く", () => {
  const versions = Array.from({ length: 5 }, (_, i) => ({ version: i + 2, created_at: `2026-11-2${i + 2} 00:00:00`, note: `直し${i + 2}`, check_verdict: null }));
  const lessons = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, at: `2026-11-2${i} 00:00:00`, text: `教訓${i}` }));
  const s = byKey(buildJourney(base({ stage: "killed", end_reason: "unreached", published_at: "2026-11-21 00:00:00", public_slug: "x", judged_at: "2026-11-29 00:00:00" }, { versions, lessons })));
  assert.equal(s.fix.items.length, JOURNEY_MAX_ITEMS + 1);
  assert.equal(s.fix.items[0], "11-26 第6版: 直し6");
  assert.equal(s.fix.items.at(-1), "ほか 2件");
  assert.equal(s.lesson.title, "残した教訓 4件");
  assert.equal(s.fix.title, "直し 5回");
  assert.deepEqual(s.lesson.items, ["教訓3", "教訓2", "教訓1", "ほか 1件"]);
  assert.equal(s.result.done, true);
  assert.equal(s.result.title, "撤退（届かなかった）");
  assert.equal(s.result.at, "11-29");
});

test("あゆみ: 公開せずに見送った案件・終わって教訓がない案件", () => {
  const s = byKey(buildJourney(base({ stage: "rejected" })));
  assert.equal(s.published.title, "公開せずに見送った");
  assert.equal(s.reaction.title, "公開しなかった");
  assert.equal(s.fix.title, "直さなかった");
  assert.equal(s.result.title, "見送り");
  assert.equal(s.lesson.title, "この案件から残した教訓はない");
  assert.equal(byKey(buildJourney(base({ stage: "killed", published_at: "2026-11-21 00:00:00", public_slug: "x" }))).fix.title, "直さなかった");
  assert.equal(byKey(buildJourney(base({ stage: "continued", published_at: "2026-11-21 00:00:00", public_slug: "x", spread_hit: 1 }))).result.items[0], "「広がる」の判定: 当たり");
});

test("あゆみ: 記録から組み立てる（投稿は投稿済みだけ・教訓は今も使っているものだけ）", () => {
  const conn = db();
  const id = Number(conn.prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, published_at, public_slug) VALUES ('あゆみの試し', 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', '2026-11-21 00:00:00', 'ayumi')").run().lastInsertRowid);
  conn.prepare("INSERT INTO lp_versions (project_id, version, lp, note, created_at) VALUES (?, 1, '{}', '最初', '2026-11-20 00:00:00'), (?, 2, '{}', '直した', '2026-11-22 00:00:00')").run(id, id);
  conn.prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, '2026-11-21', 0, 0, 'real'), (?, '2026-11-22', 5, 1, 'real')").run(id, id);
  conn.prepare("INSERT INTO sns_posts (project_id, code, platform, angle, text, status) VALUES (?, 'a1', 'x', 'a', 't', 'posted'), (?, 'a2', 'x', 'a', 't', 'draft')").run(id, id);
  conn.prepare("INSERT INTO lessons (project_id, text, active) VALUES (?, '使っている教訓', 1), (?, '保留した教訓', 0)").run(id, id);
  const s = byKey(projectJourney(getProject(id)!, { author: "Claude", convNoun: "使った人" }));
  assert.equal(s.reaction.title, "訪問 5人・使った人 1人");
  assert.deepEqual(s.reaction.items, ["最初の訪問: 11-22", "宣伝の投稿: 1件"]);
  assert.equal(s.fix.title, "直し 1回");
  assert.deepEqual(s.lesson.items, ["使っている教訓"]);
});

test("あゆみ: 公開したら、0人でも訪問と利用の両方を出す（済みにするのは、どちらかが1人以上のとき）", () => {
  const pub = { stage: "live" as const, published_at: "2026-11-21 00:00:00", public_slug: "x" };
  const zero = byKey(buildJourney(base(pub))).reaction;
  assert.equal(zero.title, "訪問 0人・使った人 0人");
  assert.equal(zero.done, false);
  const conv = byKey(buildJourney(base(pub, { conversions: 2 }))).reaction;
  assert.equal(conv.title, "訪問 0人・使った人 2人");
  assert.equal(conv.done, true);
});

test("あゆみ: 判断待ちも「まだ（…）」の形で出す", () => {
  const s = byKey(buildJourney(base({ stage: "deciding", published_at: "2026-11-21 00:00:00", public_slug: "x" })));
  assert.equal(s.result.title, "まだ（判断待ち）");
  assert.equal(s.result.done, false);
});

test("あゆみ: 長い文は「…」も含めて上限の文字数に収め、絵文字の途中で切らない", () => {
  assert.equal(cut("あ".repeat(90), 90), "あ".repeat(90));
  const long = cut("あ".repeat(91), 90);
  assert.equal(Array.from(long).length, 90);
  assert.ok(long.endsWith("…"));
  assert.equal(cut("😀😀😀😀", 3), "😀😀…");
  assert.equal(cut("😀😀😀", 3), "😀😀😀");
  // 国旗・肌の色付き・家族の絵文字は、見た目の1文字として数え、途中で切らない
  assert.equal(cut("🇯🇵🇯🇵🇯🇵", 2), "🇯🇵…");
  assert.equal(cut("👍🏽👍🏽👍🏽", 2), "👍🏽…");
  assert.equal(cut("👨‍👩‍👧👨‍👩‍👧", 2), "👨‍👩‍👧👨‍👩‍👧");
});

test("あゆみ: ねらいがなくても、ジャンルがあれば出す", () => {
  assert.deepEqual(byKey(buildJourney(base({ aim: null, genre: "診断", hypothesis: "" }))).born.items, ["ジャンル: 診断"]);
  assert.deepEqual(byKey(buildJourney(base({ aim: null, genre: null, hypothesis: "" }))).born.items, []);
});

test("あゆみ: 時刻が同じ直しと教訓は、番号の大きいほうを先にする（読み込んだ順で変わらない）", () => {
  const at = "2026-11-25 00:00:00";
  const pub = { stage: "live" as const, published_at: "2026-11-21 00:00:00", public_slug: "x" };
  const versions = [2, 3, 4, 5].map((v) => ({ version: v, created_at: at, note: `直し${v}`, check_verdict: null }));
  const lessons = [1, 2, 3, 4].map((id) => ({ id, at, text: `教訓${id}` }));
  for (const order of [(a: unknown[]) => a, (a: unknown[]) => [...a].reverse()]) {
    const s = byKey(buildJourney(base(pub, { versions: order(versions) as typeof versions, lessons: order(lessons) as typeof lessons })));
    assert.deepEqual(s.fix.items, ["11-25 第5版: 直し5", "11-25 第4版: 直し4", "11-25 第3版: 直し3", "ほか 1件"]);
    assert.deepEqual(s.lesson.items, ["教訓4", "教訓3", "教訓2", "ほか 1件"]);
  }
});

test("あゆみ: 公開日時の記録がない古い案件は、いちばん古い版より後の版を直しとして数える（版の並びによらない）", () => {
  const old = { stage: "live" as const, published_at: null, public_slug: "x" };
  const versions = [3, 1, 4, 2].map((v) => ({ version: v, created_at: `2026-11-2${v} 00:00:00`, note: `版${v}`, check_verdict: null }));
  const s = byKey(buildJourney(base(old, { versions })));
  assert.equal(s.fix.title, "直し 3回");
  assert.deepEqual(s.fix.items, ["11-24 第4版: 版4", "11-23 第3版: 版3", "11-22 第2版: 版2"]);
  assert.equal(byKey(buildJourney(base(old))).fix.title, "まだ直していない");
});

test("あゆみ: 版のメモの頭の言葉は、括弧の短い印にして中身に文字数を使う", () => {
  assert.deepEqual(versionNote("自動改善: ボタンを大きくする"), { body: "ボタンを大きくする", by: "AI が自動で" });
  assert.deepEqual(versionNote("あなたの指示: 色を変えて"), { body: "色を変えて", by: "運営者の指示" });
  assert.deepEqual(versionNote("指示: 見出しを短く"), { body: "見出しを短く", by: null });
  assert.deepEqual(versionNote("最初の版"), { body: "最初の版", by: null });
  const pub = { stage: "live" as const, published_at: "2026-11-21 00:00:00", public_slug: "x" };
  const versions = [
    { version: 2, created_at: "2026-11-22 00:00:00", note: "自動改善: " + "あ".repeat(70), check_verdict: "better" },
    { version: 3, created_at: "2026-11-23 00:00:00", note: "あなたの指示: 色を変えて", check_verdict: null },
  ];
  const items = byKey(buildJourney(base(pub, { versions }))).fix.items;
  assert.equal(items[0], "11-23 第3版: 色を変えて（運営者の指示）");
  assert.equal(items[1], `11-22 第2版: ${"あ".repeat(59)}…（AI が自動で・良くなった）`);
  assert.ok(!items.join("").includes("あなた"));
});
