import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { playCardArgs, replacesPlay, syncPlayCard, syncPlayCards, uploadPlayCard } from "../src/lib/playCard";
import { normalizeLp, type Lp } from "../lp-site/src/lp/content";
import { bannerFontSize, bannerLines, bannerText, usesToolBanner } from "../lp-site/src/lp/shareImage";

// 動くツールのサムネを、題名を大きく載せて遊んだ結果の画面を置くバナーにする（12/9 に運営者が決めた）

const base = { headline: "見出し", subheadline: "補足", pains: ["悩み"], features: [{ title: "特徴", body: "説明" }], cta: "使う", faq: [] };
const SB = "https://abcd1234.supabase.co/storage/v1/object/public/lp-images/p1/";

test("バナー: 題名は「、」の後ろと、漢字とカタカナの境目で分け、ひらがなの中では分けない", () => {
  assert.deepEqual(bannerLines("のびろ、お餅"), ["のびろ、", "お餅"]);
  assert.deepEqual(bannerLines("本番一発テーブルクロス引き"), ["本番一発", "テーブルクロス引き"]);
  assert.deepEqual(bannerLines("障子、ぜんぶ破っていい日"), ["障子、", "ぜんぶ破っていい日"]);
  assert.deepEqual(bannerLines("石割りガチャ"), ["石割りガチャ"]);
  assert.deepEqual(bannerLines("走れ、跳べ、よけろ、ゴールへ"), ["走れ、", "跳べ、", "よけろ、ゴールへ"], "3行を超えたら3行目につなげ、題名を捨てない");
  assert.deepEqual(bannerLines("超連続ABCチャレンジ"), ["超連続ABCチャレンジ"], "英数字との境目では分けない");
  // 長い行の字は、左の欄に収まるよう小さくする（分けられない長い行も、はみ出さないところまで）
  assert.equal(bannerFontSize(["石割り", "ガチャ"]), 116);
  assert.equal(bannerFontSize(["本番一発", "テーブルクロス引き"]), 68);
  const long = "あいうえおかきくけこさしすせそたちつてと";
  assert.equal(bannerFontSize([long]), 31);
  assert.ok(bannerFontSize([long]) * long.length <= 640, "20文字の行も左の欄に収まる");
  const longer = long + long;
  assert.equal(bannerFontSize([longer]), 15, "下限を設けず、40文字の行も収める");
  assert.ok(bannerFontSize([longer]) * longer.length <= 620);
});

test("バナー: 「―」の前を題名に、後ろを一言にする。後ろがなければ見出し", () => {
  const lp = normalizeLp(base);
  assert.deepEqual(bannerText(lp, "石割りガチャ ― その石ころの中に、何が眠ってる？"), { name: "石割りガチャ", catch: "その石ころの中に、何が眠ってる？" });
  assert.deepEqual(bannerText(lp, "のびろ、お餅"), { name: "のびろ、お餅", catch: "見出し" });
});

test("バナー: 画面の写真か遊んだ結果の画面があるツールだけ、バナーにする（事前登録のLPは今までどおり）", () => {
  const tool = { html: "<div>遊ぶ</div>" };
  const shot = { url: `${SB}v1-shot-0a1b2c3d.png`, width: 750, height: 1624 };
  assert.equal(usesToolBanner(normalizeLp({ ...base, tool, shot })), true);
  assert.equal(usesToolBanner(normalizeLp({ ...base, tool })), false, "写真がないツールは今までの形");
  assert.equal(usesToolBanner(normalizeLp({ ...base, shot })), false, "ツールでないページは今までの形");
});

test("バナー: 遊んだ結果の画面と背景は、公開用の保存領域のものが両方そろったときだけ受け取る", () => {
  const play = { card: { url: `${SB}v1-play-0a1b2c3d-card.jpg`, width: 540, height: 765 }, bg: { url: `${SB}v1-play-0a1b2c3d-bg.jpg` } };
  assert.deepEqual(normalizeLp({ ...base, play }).play, play);
  assert.equal(normalizeLp({ ...base, play: { ...play, bg: { url: "https://example.com/bg.jpg" } } }).play, undefined);
  assert.equal(normalizeLp({ ...base, play: { card: play.card } }).play, undefined);
  assert.equal(normalizeLp({ ...base, play: { ...play, card: { ...play.card, width: 0 } } }).play, undefined);
  assert.equal((normalizeLp(base) as Lp).play, undefined);
});

test("バナーの画面: 録画の上下の帯を切り落としてツールの枠だけにし、背景はぼかして横長にする", () => {
  const a = playCardArgs("in.jpg", "card.jpg", "bg.jpg");
  assert.ok(a.card.join(" ").includes("crop=1080:1530:0:270,scale=540:765"), a.card.join(" "));
  assert.ok(a.bg.join(" ").includes("crop=1080:1530:0:270,scale=1200:-2,crop=1200:630,boxblur"), a.bg.join(" "));
  assert.equal(a.card.at(-1), "card.jpg");
  assert.equal(a.bg.at(-1), "bg.jpg");
});

test("バナーの画面: 確かめを通った動画の最後の画面から作って上げる。ツールでない・動画がないときは作らない", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const ran: string[][] = [];
  const uploaded: string[] = [];
  const run = async (args: string[]) => { ran.push(args); fs.writeFileSync(args.at(-1)!, "jpg"); };
  const upload = async (p: string) => { uploaded.push(p); return `${SB}${p}`; };
  assert.equal(await uploadPlayCard({ id: pid, kind: "lp" }, 1, run, upload), null, "ツールでない");
  assert.equal(await uploadPlayCard({ id: pid, kind: "tool" }, 1, run, upload), null, "動画がない");
  // 確かめで問題が残った動画は使わない
  const file = `play-${pid}-123456.mp4`;
  fs.writeFileSync(path.join(dataDir("videos"), file), "mp4");
  fs.writeFileSync(path.join(dataDir("videos"), file.replace(/\.mp4$/, ".jpg")), "last screen");
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok) VALUES (?, 1, ?, 'h', 'c', '{}', '{}', 0)").run(pid, file);
  assert.equal(await uploadPlayCard({ id: pid, kind: "tool" }, 1, run, upload), null, "確かめで問題が残った動画");
  db().prepare("UPDATE play_videos SET ok = 1 WHERE project_id = ?").run(pid);
  const got = await uploadPlayCard({ id: pid, kind: "tool" }, 1, run, upload);
  assert.equal(ran.length, 2);
  assert.ok(ran[0].includes(path.join(dataDir("videos"), file.replace(/\.mp4$/, ".jpg"))), "動画の最後の画面から作る");
  assert.equal(uploaded.length, 2);
  assert.match(uploaded[0], new RegExp(`^p${pid}/v1-play-[0-9a-f]{8}-card\\.jpg$`));
  assert.match(uploaded[1], new RegExp(`^p${pid}/v1-play-[0-9a-f]{8}-bg\\.jpg$`));
  const vid = (db().prepare("SELECT id FROM play_videos WHERE project_id = ?").get(pid) as { id: number }).id;
  assert.deepEqual(got, { card: { url: `${SB}${uploaded[0]}`, width: 540, height: 765 }, bg: { url: `${SB}${uploaded[1]}` }, from: vid }, "元にした動画の番号も返す");
  // ほかの版の動画は使わない
  assert.equal(await uploadPlayCard({ id: pid, kind: "tool" }, 2, run, upload), null);
});

test("バナーの画面: 公開の設定がないときは、公開中のページを読みに行かない", async () => {
  assert.deepEqual(await syncPlayCards(), { changed: 0, failed: 0, firstError: null });
  assert.equal(await syncPlayCard(1), false);
});

test("バナーの画面: 同じか新しい動画の画面がすでに入っていれば、古い動画の画面で上書きしない", () => {
  const next = { card: { url: `${SB}c.jpg`, width: 540, height: 765 }, bg: { url: `${SB}b.jpg` }, from: 5 };
  assert.equal(replacesPlay(undefined, next), true, "まだ入っていない");
  assert.equal(replacesPlay({ card: {}, bg: {} }, next), true, "元の動画の番号がない古い形");
  assert.equal(replacesPlay({ from: 4 }, next), true, "前の動画");
  assert.equal(replacesPlay({ from: 5 }, next), false, "同じ動画");
  assert.equal(replacesPlay({ from: 7 }, next), false, "新しい動画が先に入っている");
});
