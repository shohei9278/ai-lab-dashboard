import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SEED_HIT_CORE, addColumns, db } from "../src/lib/db";
import { coreEditBlock, dueCore, hitCore, hitCoreLine, seriesDueIdeaText, seriesOnlyIdeaText, setHitCore, type SeriesDue } from "../src/lib/hitSeries";
import { SERIES_ONLY_RULE, getProject, pickCore, seriesCoreScoreText } from "../src/lib/loop";

// 当たりの作品の芯（12/18 に運営者が決めた）
// - 芯を作品に1つ置き、シリーズ・学んだ新作の案を出す AI と、採点する AI に同じ文を渡す（前は AI ごとに芯を推測し、見方がそろっていなかった）
// - 渡す教訓は、育てる段階に入ったときに書いた「なぜ当たったか」（いちばん新しい教訓は、落ち方の話や公開前の直しの指示のことがある）

const add = (o: { id?: number; title?: string; reason?: string; hit?: boolean } = {}) =>
  Number(db().prepare(`INSERT INTO projects (${o.id ? "id, " : ""}title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, spread_hit, growth_phase, published_at)
    VALUES (${o.id ? "?, " : ""}?, 't', 'p', 's', 'h', ?, 'live', 'claude', 'tool', 'auto', 'spread', ?, ?, datetime('now', '-5 days'))`)
    .run(...(o.id ? [o.id] : []), o.title ?? "当たりの遊び", o.reason ?? "r", o.hit === false ? null : 1, o.hit === false ? 0 : 1).lastInsertRowid);
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try {
    for (const t of ["lessons", "events", "projects"]) db().prepare(`DELETE FROM ${t}`).run();
  } finally {
    db().pragma("foreign_keys = ON");
  }
};
const due = (id: number, kind: SeriesDue["kind"] = "series"): SeriesDue => ({ id, title: "当たりの遊び", peak: 1400, peakDay: "2026-12-14", recent: 30, kind });

test("芯: 列を足すとき、#101 の芯を運営者の言葉で入れる（番号と題名が本番と同じときだけ）", () => {
  reset();
  add({ id: 101, title: "三塁手30人連続アウト" });
  add({ id: 90, title: "ほかの案件" });
  for (const c of ["hit_core_at", "hit_core_by", "hit_core"]) db().exec(`ALTER TABLE projects DROP COLUMN ${c}`);
  addColumns(db());
  assert.deepEqual(hitCore(101), { id: 101, text: SEED_HIT_CORE, by: "human", via: "own" });
  assert.equal(hitCore(90), null);
  assert.ok(db().prepare("SELECT 1 FROM events WHERE project_id = 101 AND kind = 'hit-core'").get());
});

test("芯: シリーズ（シリーズのシリーズも）は、元の当たりの芯を使う。AI は運営者が書いた芯を上書きしない", () => {
  reset();
  const root = add();
  const child = add({ reason: `#${root} のシリーズ。捕手に変える` });
  const grand = add({ reason: `#${child} のシリーズ。外野手に変える` });
  assert.equal(hitCore(child), null);
  assert.equal(hitCoreLine(child), "");
  assert.equal(setHitCore(child, "AI が書いた子の芯", "ai"), true);
  assert.deepEqual(hitCore(child), { id: child, text: "AI が書いた子の芯", by: "ai", via: "own" });
  setHitCore(root, "実際の数字で、プロの目線を味わう", "human");
  for (const id of [child, grand]) assert.deepEqual(hitCore(id), { id: root, text: "実際の数字で、プロの目線を味わう", by: "human", via: "series" });
  assert.match(hitCoreLine(grand), new RegExp(`運営者が決めた。元の当たり #${root} の芯。.*: 実際の数字で、プロの目線を味わう`));
  // AI は運営者の芯を上書きしない。運営者は AI の芯を直せる
  assert.equal(setHitCore(root, "AI の芯", "ai"), false);
  assert.equal(getProject(root)!.hit_core, "実際の数字で、プロの目線を味わう");
  assert.equal(setHitCore(child, "運営者が直した子の芯", "human"), true);
  assert.equal(getProject(child)!.hit_core_by, "human");
  assert.throws(() => setHitCore(root, "  ", "human"));
});

test("芯: シリーズの案出し・採点・学んだ新作に、同じ芯の文を渡す。芯がなければ前と同じ言い方", () => {
  reset();
  const id = add();
  // 芯がないとき
  assert.doesNotMatch(seriesOnlyIdeaText(due(id)), /当たった芯（(運営者|AI)/);
  assert.match(seriesCoreScoreText(id), /教訓に書いた所/);
  assert.match(SERIES_ONLY_RULE(id), /当たった理由になった所/);
  setHitCore(id, "実際の数字で、プロの目線を味わう", "human");
  const core = "当たった芯（運営者が決めた。シリーズ・学んだ新作で必ず残すもの）: 実際の数字で、プロの目線を味わう";
  const only = seriesOnlyIdeaText(due(id));
  assert.ok(only.includes(core));
  assert.match(only, /題材が元の作品に近くてもよい/);
  const score = seriesCoreScoreText(id);
  assert.ok(score.includes(core));
  assert.match(score, /題材や操作の細部（何を投げるか・誰と競うか など）ではない/);
  assert.match(score, /題材が #\d+ に近いこと（同じ競技の別の場面など）では減点しない/);
  assert.match(SERIES_ONLY_RULE(id), /シリーズの指示に書いた芯/);
  const learn = seriesDueIdeaText([{ ...due(id, "learn"), why: "3作目", lesson: null, core: hitCoreLine(id) }]);
  assert.ok(learn.includes(core));
  assert.match(learn, /芯は残し、題材と遊び方を変える/);
});

test("芯: シリーズに渡す教訓は、育てる段階に入ったときの「なぜ当たったか」（いちばん新しい教訓ではない）", () => {
  reset();
  const id = add();
  const lesson = (text: string, at: string) => db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, at) VALUES (?, ?, 'f', ?, ?)").run(id, text, text, at);
  lesson("公開前の直しの指示", "2026-12-14 10:00:00");
  db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (?, 'system', 'grow', '育てる段階', '2026-12-15 13:33:00')").run(id);
  lesson("実際の数字が、自分なら捕れるかを刺激した", "2026-12-15 13:33:30");
  lesson("動画で広がった作品は2日でほぼ途絶える", "2026-12-17 10:00:00");
  const only = seriesOnlyIdeaText(due(id));
  assert.match(only, /なぜ当たったか（教訓）: #\d+: 実際の数字が、自分なら捕れるかを刺激した/);
  assert.doesNotMatch(only, /途絶える|直しの指示/);
  // 育てる段階に入った記録がなければ、前と同じくいちばん新しいもの
  db().prepare("DELETE FROM events WHERE project_id = ?").run(id);
  assert.match(seriesOnlyIdeaText(due(id)), /なぜ当たったか（教訓）: #\d+: 動画で広がった作品は2日でほぼ途絶える/);
});

test("芯: 会議を始めたときに読んだ芯を、その回の案出し・採点に使う（途中で直しても、その回は変わらない。PR #477 の ai-review の指摘）", () => {
  reset();
  const id = add();
  setHitCore(id, "始めたときの芯", "human");
  const d: SeriesDue = { ...due(id), core: hitCoreLine(id) };
  setHitCore(id, "途中で直した芯", "human");
  assert.match(seriesOnlyIdeaText(d), /: 始めたときの芯/);
  assert.match(seriesCoreScoreText(id, dueCore(d)), /: 始めたときの芯/);
  assert.doesNotMatch(seriesOnlyIdeaText(d) + seriesCoreScoreText(id, dueCore(d)), /途中で直した芯/);
  // 芯があるときは、手軽さ・分かりやすさを芯と呼ばない
  assert.doesNotMatch(seriesOnlyIdeaText(d), /当たった芯（手軽さ/);
  // 読んでいなければ、今の芯
  assert.match(seriesOnlyIdeaText(due(id)), /: 途中で直した芯/);
});

test("芯: 学んだ新作の reason の書き方は、芯がなくても同じに頼む。AI の答えに芯がなければ保存しない", () => {
  reset();
  const id = add();
  const learn = seriesDueIdeaText([{ ...due(id, "learn"), why: "3作目", lesson: null, core: "" }]);
  assert.match(learn, /reason の最初に「#番号 から学んだ」と書き/);
  assert.doesNotMatch(learn, /芯は残し/);
  assert.equal(pickCore({ core: "  プロの目線を味わう  " }), "プロの目線を味わう");
  for (const core of [undefined, "", "   ", 3]) assert.equal(pickCore({ core }), null);
  assert.equal(pickCore({ core: "あ".repeat(300) })!.length, 200);
});

test("芯: 学んだ新作（「#番号 から学んだ」）とそのシリーズは、学んだ元の当たりの芯を引き継ぐ。学んだ新作に運営者が芯を書けば、そちらを使う（12/18 に運営者が決めた）", () => {
  reset();
  const root = add();
  const series = add({ reason: `#${root} のシリーズ。捕手に変える` });
  setHitCore(root, "実際の数字で、プロの目線を味わう", "human");
  // シリーズ（series）から学んだ新作 → その新作のシリーズ
  const learned = add({ reason: `#${series} から学んだ。野球の外で、F1 のピット作業に変える`, hit: false });
  const learnedSeries = add({ reason: `#${learned} のシリーズ。消防のはしご車に変える`, hit: false });
  for (const id of [learned, learnedSeries]) assert.deepEqual(hitCore(id), { id: root, text: "実際の数字で、プロの目線を味わう", by: "human", via: "learn" });
  assert.match(hitCoreLine(learnedSeries), new RegExp(`学んだ元の当たり #${root} の芯。.*: 実際の数字で、プロの目線を味わう`));
  // 当たったときに AI は書かない（引き継いだ芯がある）。運営者が学んだ新作の芯を書けば、その作品とそのシリーズで使う
  assert.equal(setHitCore(learned, "F1 の0.1秒を、ピットクルーの目線で味わう", "human"), true);
  assert.deepEqual(hitCore(learnedSeries), { id: learned, text: "F1 の0.1秒を、ピットクルーの目線で味わう", by: "human", via: "series" });
  assert.deepEqual(hitCore(learned), { id: learned, text: "F1 の0.1秒を、ピットクルーの目線で味わう", by: "human", via: "own" });
  // 元の芯は変わらない
  assert.deepEqual(hitCore(series)?.text, "実際の数字で、プロの目線を味わう");
});

test("芯: 学んだ新作に前の決まりで AI が書いた芯があっても、学んだ元の当たりの芯を先に使う。運営者が書いた芯はいちばん先（PR #480 の ai-review の指摘）", () => {
  reset();
  const root = add();
  setHitCore(root, "実際の数字で、プロの目線を味わう", "human");
  const learned = add({ reason: `#${root} から学んだ。F1 に変える` });
  const kid = add({ reason: `#${learned} のシリーズ。消防に変える`, hit: false });
  db().prepare("UPDATE projects SET hit_core = 'AI が前に書いた芯', hit_core_by = 'ai' WHERE id = ?").run(learned);
  for (const id of [learned, kid]) assert.equal(hitCore(id)?.text, "実際の数字で、プロの目線を味わう");
  // 学んだ元に芯がなければ、AI が書いた芯を使う
  db().prepare("UPDATE projects SET hit_core = NULL, hit_core_by = NULL WHERE id = ?").run(root);
  assert.deepEqual(hitCore(learned), { id: learned, text: "AI が前に書いた芯", by: "ai", via: "own" });
  assert.deepEqual(hitCore(kid), { id: learned, text: "AI が前に書いた芯", by: "ai", via: "series" });
});

test("芯: 書けるかは作品の親子関係で見る。シリーズの作品は、芯を引き継いでいても書けず、元の当たりの画面に案内する（PR #480 の ai-review の指摘）", () => {
  reset();
  const root = add();
  setHitCore(root, "実際の数字で、プロの目線を味わう", "human");
  const learned = add({ reason: `#${root} から学んだ。F1 に変える`, hit: false });
  const kid = add({ reason: `#${learned} のシリーズ。消防に変える` });
  const plain = add({ hit: false });
  const row = (id: number) => getProject(id)!;
  assert.equal(coreEditBlock(row(root), true), null);
  assert.equal(coreEditBlock(row(learned), false), null);
  assert.equal(hitCore(kid)?.via, "learn");
  assert.equal(coreEditBlock(row(kid), true), `シリーズの芯は、元の当たり #${learned} の画面で直してください`);
  assert.match(coreEditBlock(row(plain), false) ?? "", /当たりの作品と、当たりから学んだ新作だけ/);
});
