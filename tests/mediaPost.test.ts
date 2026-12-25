import "./setup";
import { saveSettings as setPromoSettings } from "../src/lib/db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { askMediaPost, mediaPostHow, mediaPromoRule, runTask, xVideoAutoOn, type TaskRow } from "../src/lib/plan";
import { playVideoPath } from "../src/lib/playVideo";
import { claimsMedia, firstChannelMedia, wantsMedia, wantsVideo } from "../src/lib/sns";

// このファイルは、公開のあとの宣伝（計画・新しい話・眠っている作品の枠・更新のお知らせ）の決まりを確かめる。宣伝を公開したときだけにする設定（12/24 から初めはオン）は外して確かめる
setPromoSettings({ promoLaunchOnly: false });

// 画像・動画を見せたい宣伝は、自動では出さず運営者に頼む。画像・動画が付いているように書いた文は出さない（12/6 に運営者が決めた。自動の投稿は文だけ）
test("画像・動画: 見せたい宣伝の切り口と、付いているように書いた文を見分ける", () => {
  assert.equal(wantsMedia("石を割って中身が見える瞬間を、遊ぶ様子の実画面動画で見せる"), true);
  assert.equal(wantsMedia("完成見本の画像を添えて"), true);
  assert.equal(wantsMedia("「障子を、ぜんぶ破っていいページを作った」と一文で言い切る"), false);
  assert.equal(claimsMedia("結果が出たら、そのまま次のお餅へ（実際の画面です）。"), true);
  assert.equal(claimsMedia("動画で見せます"), true);
  assert.equal(claimsMedia("刷る前に、折った姿で確かめる。画面の上で見られます"), false);
  // 添付・実画面と書いた文も拾う。画像を扱うツールの説明（「画像」だけ）は拾わない（PR #329 の ai-review の指摘）
  assert.equal(claimsMedia("添付の画像をご覧ください"), true);
  assert.equal(claimsMedia("こちらが実画面です"), true);
  assert.equal(claimsMedia("写真から背景を消して、画像を軽くする道具です"), false);
  // 投稿の中の画像を指す言い方と、「実際の画面で見せる」切り口も拾う（PR #329 の ai-review の指摘）
  assert.equal(claimsMedia("こちらの画像をご覧ください"), true);
  assert.equal(claimsMedia("下の写真が完成例です"), true);
  assert.equal(wantsMedia("操作の流れを実際の画面で見せる"), true);
  // 写真の切り口も拾う。GIF は単語のときだけ（Gift Planner では拾わない。PR #329 の ai-review の指摘）
  assert.equal(wantsMedia("完成例の写真を添えて紹介する"), true);
  assert.equal(wantsMedia("GIFで見せる"), true);
  // 「映像」も拾う（PR #329 の ai-review の指摘）
  assert.equal(wantsMedia("プレイ映像で操作の流れを見せる"), true);
  assert.equal(claimsMedia("操作の流れは、この映像をご覧ください"), true);
  assert.equal(wantsMedia("ギフト選びを助ける Gift Planner を一文で紹介する"), false);
  assert.equal(claimsMedia("Gift Planner で、贈り物を3問で決められます"), false);
  assert.equal(claimsMedia("GIF で見せます"), true);
});

test("画像・動画: 見せたい宣伝は、提案箱で運営者に頼む（同じお願いは重ねない）", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('石割りガチャ', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const a = askMediaPost(id, "x", "石を割って中身が見える瞬間を、遊ぶ様子の実画面動画で見せる");
  assert.ok(a);
  const r = db().prepare("SELECT title, how, target, project_id FROM plan_requests WHERE id = ?").get(a) as { title: string; how: string; target: string; project_id: number };
  assert.equal(r.target, "human");
  assert.equal(r.project_id, id);
  assert.match(r.title, new RegExp(`#${id} の宣伝を、画像・動画を付けてXに出す`));
  assert.match(r.how, /遊ぶ様子の動画.*石を割って中身が見える瞬間/);
  // 使える動画がないときは、先に動画を作るよう書く。投稿文は動画の「投稿の下書きにする」から使い、AIの下書き（動画に触れない文）は使わない
  assert.match(r.how, /先に「動画を作る」/);
  assert.match(r.how, /「投稿の下書きにする」/);
  assert.match(r.how, /「AIに下書きを3つ作らせる」は.*使わない/);
  assert.equal(askMediaPost(id, "x", "もう一度"), null);
  db().prepare("DELETE FROM plan_requests WHERE project_id = ?").run(id);
});

test("画像・動画: 自動投稿がオフでも、月の予算の上限に達していても、場所のキーがなくても、見せたい宣伝は運営者に頼む（お願いは AI を呼ばない。PR #329 の ai-review の指摘）", async () => {
  const keep = getSettings();
  saveSettings({ autoPost: false, monthlyBudgetJpy: 1 });
  db().prepare("INSERT INTO ai_calls (purpose, model_id, input_tokens, output_tokens, cost_usd) VALUES ('試し', 'claude-opus-5-5', 0, 0, 10)").run();
  // 公開したばかり（新作の日）にしておく（宣伝は、新作の日と新しい話があるときだけ。promoNews.ts）
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, public_slug, published_at) VALUES ('雪玉', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'p-snow', datetime('now', '-1 hours'))").run().lastInsertRowid);
  try {
    const r = await runTask({ id: 0, plan_id: null, kind: "promo", platform: "x", project_id: id, angle: "雪玉を握る瞬間を実画面動画で見せる" } as unknown as TaskRow);
    assert.equal(r.status, "skipped");
    assert.match(r.result, /運営者に頼みました/);
    assert.ok(db().prepare("SELECT 1 FROM plan_requests WHERE project_id = ? AND target = 'human'").get(id));
  } finally {
    db().prepare("DELETE FROM ai_calls WHERE purpose = '試し'").run();
    db().prepare("DELETE FROM plan_requests WHERE project_id = ?").run(id);
    saveSettings({ autoPost: keep.autoPost, monthlyBudgetJpy: keep.monthlyBudgetJpy });
  }
});

test("画像・動画: 使える動画があれば、動画を作る手順は書かない（確かめで落ちた動画は数えない）", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('お餅', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  try {
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, 'f.mp4', 'h', 'c', '{}', 0)").run(id);
    assert.match(mediaPostHow(id, "お餅", "のびる瞬間を動画で見せる"), /先に「動画を作る」/);
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 2, ?, 'h', 'c', '{}', 1)").run(id, `play-${id}-1.mp4`);
    const file = playVideoPath(`play-${id}-1.mp4`)!; // 自動の宣伝と同じく、ファイルが残っている動画だけを数える
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "mp4");
    const how = mediaPostHow(id, "お餅", "のびる瞬間を動画で見せる");
    assert.doesNotMatch(how, /動画を作る/);
    assert.match(how, /切り口: のびる瞬間を動画で見せる/);
  } finally {
    db().prepare("DELETE FROM play_videos WHERE project_id = ?").run(id);
  }
});

test("画像・動画: 画像だけを見せたい宣伝は、画面を撮って付ける手順にし、動画を作るよう案内しない（PR #332 の ai-review の指摘）", () => {
  assert.equal(wantsVideo("完成見本の画像を添えて"), false);
  assert.equal(wantsVideo("スクショで結果画面を見せる"), false);
  assert.equal(wantsVideo("プレイ映像で操作の流れを見せる"), true);
  assert.equal(wantsVideo("GIFで見せる"), true);
  assert.equal(wantsVideo("Gift Planner の写真を添える"), false);
  // 「実画面」「実際の画面」だけでは動画とみなさない。「動画」とあれば動画（PR #332 の ai-review の指摘）
  assert.equal(wantsVideo("実画面のスクショを添える"), false);
  assert.equal(wantsVideo("操作の流れを実際の画面で見せる"), false);
  assert.equal(wantsVideo("石を割って中身が見える瞬間を、遊ぶ様子の実画面動画で見せる"), true);
  // 使える動画がない案件でも、画像だけなら「動画を作る」と書かない
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('障子', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const how = mediaPostHow(id, "障子", "破った障子の完成見本の画像を添えて");
  assert.doesNotMatch(how, /動画を作る/);
  assert.doesNotMatch(how, /投稿の下書きにする/);
  assert.match(how, /スクリーンショット/);
  assert.match(how, /切り口: 破った障子の完成見本の画像を添えて/);
  assert.doesNotMatch(mediaPostHow(id, "障子", "実画面のスクショを添える"), /動画を作る/);
});

test("画像・動画: 計画の指示は、X の動画の宣伝を自動で出せる日だけ、そう書く（runTask と同じ判定。提案箱 #185）", () => {
  const keep = getSettings();
  const keepKey = process.env.BUFFER_API_KEY;
  try {
    saveSettings({ autoPost: true, promoOff: "", killSwitch: false });
    delete process.env.BUFFER_API_KEY;
    assert.equal(xVideoAutoOn(), false);
    assert.match(mediaPromoRule(), /自動の投稿は文だけで、画像・動画は付けられない/);
    process.env.BUFFER_API_KEY = "test-key";
    assert.equal(xVideoAutoOn(), true);
    const rule = mediaPromoRule();
    assert.match(rule, /X で遊ぶ様子の動画を見せる宣伝.*Buffer で動画付きで出し、なければその場で作ってから出す/);
    assert.match(rule, /画像だけを見せたい宣伝と、X 以外の場所.*運営者への頼み/);
    assert.doesNotMatch(rule, /画像・動画は付けられない/);
    assert.doesNotMatch(rule, /遊ぶツール（ねらいが/);
    // すぐ出せる動画がある案件を書き、作る本数の上限に数えないと伝える（12/9 の計画が、動画のある #90 を文だけにした）
    assert.match(rule, /いま、すぐ出せる動画がある案件はない/);
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('クロス引き', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 'spread')").run().lastInsertRowid);
    const file = playVideoPath(`play-${id}-9.mp4`)!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "mp4");
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, ?, 'h', 'c', '{}', 1)").run(id, `play-${id}-9.mp4`);
    assert.ok(mediaPromoRule().includes(`いま、すぐ出せる動画がある案件: #${id}（クロス引き）。この案件の動画の宣伝は、動画を作る本数の上限に数えない（X の宣伝の投稿の枠は、ふだんどおり数える）`));
    db().prepare("UPDATE projects SET stage = 'hold' WHERE id = ?").run(id);
    assert.match(mediaPromoRule(), /いま、すぐ出せる動画がある案件はない/);
    // X の宣伝を止めていて、遊ぶツールの例外の枠だけで出せる日は、対象の案件を限ると書く（PR #352 のレビューの指摘）
    saveSettings({ promoOff: "x", xPlayPromo: true });
    assert.equal(xVideoAutoOn(), true);
    const playOnly = mediaPromoRule();
    assert.match(playOnly, /X で遊ぶ様子の動画を見せる宣伝（公開中のツールのうち、遊ぶツール（ねらいが 広がる・また来てもらう）の案件だけ/);
    assert.match(playOnly, /それ以外の案件の動画の宣伝は運営者への頼み/);
    // 例外の枠もオフなら、文だけと書く
    saveSettings({ xPlayPromo: false });
    assert.equal(xVideoAutoOn(), false);
    assert.match(mediaPromoRule(), /自動の投稿は文だけで、画像・動画は付けられない/);
    saveSettings({ promoOff: "" });
    // 自動投稿がオフの日は、今までどおり文だけと書く
    saveSettings({ autoPost: false });
    assert.match(mediaPromoRule(), /自動の投稿は文だけで、画像・動画は付けられない/);
  } finally {
    if (keepKey === undefined) delete process.env.BUFFER_API_KEY; else process.env.BUFFER_API_KEY = keepKey;
    saveSettings({ autoPost: keep.autoPost, promoOff: keep.promoOff, killSwitch: keep.killSwitch, xPlayPromo: keep.xPlayPromo });
  }
});

test("画像・動画を付けないと書いた宣伝: 付ける宣伝と読み違えない（「画像・動画は使わず」の #90 に動画が付いた。12/8 に運営者が見つけた）", () => {
  const read = (t: string) => [wantsMedia(t), wantsVideo(t), firstChannelMedia(t)];
  for (const t of [
    "「テーブルクロスを一発で引き抜く遊びを作りました」と言い切り、成功の目標を「弁償額0円」と一行で見せてリンクを添える。画像・動画は使わず、確認していないプレイ結果は書かない。",
    "動画なしで、一文とリンクだけ", "動画を付けない", "画像や動画は一切使わない", "動画ではなく、文字だけで言い切る", "遊ぶ様子の動画は添えず、文だけ", "実画面の動画・スクショなどは使用せず、一文で", "画像のない、文字だけの投稿", "GIFは不要",
    "動画は使わないと決めた。文とリンクだけで出す", "動画は使わないとする", "動画の添付はしない。文とリンクだけで出す", "画像の添付をせず、一文だけ", "画像は付けないと判断し、一文で言い切る",
  ]) assert.deepEqual(read(t), [false, false, null], t);
  // 片方だけを打ち消したときは、残ったほうで決める
  assert.deepEqual(read("動画は使わず、結果の画像を1枚見せる"), [true, false, "image"]);
  assert.deepEqual(read("画像ではなく、遊ぶ様子の動画を見せる"), [true, true, "video"]);
  // 打ち消していない書き方は、これまでどおり
  for (const t of ["動画を使わないと伝わらないので、動画を付ける", "動画を使わないと伝わらない遊びを短く見せる", "動画の添付はしないと伝わらない", "動画なしでは伝わらない遊び。短く見せる", "結果を伏せた動画を見せ、答えは書かない", "音を使わず、動画で見せる"]) assert.equal(wantsVideo(t), true, t);
  assert.equal(firstChannelMedia("未分類カード1枚を載せた画像を投稿する。答えは画像に書かず、同日の返信で出す"), "image");
});
