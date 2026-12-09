import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { playCardArgs, replacesPlay, syncPlayCard, syncPlayCards, uploadPlayCard } from "../src/lib/playCard";
import { isStorageUrl, normalizeLp, type Lp } from "../lp-site/src/lp/content";
import { BANNER_COL_H, bannerFontSize, bannerLines, bannerSizes, bannerText, usesToolBanner } from "../lp-site/src/lp/shareImage";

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

test("バナー: 一言は最初の「―」の後ろ全部（一言の中の「―」は残す）。中点の前後では行を分けない", () => {
  const lp = normalizeLp(base);
  assert.deepEqual(bannerText(lp, "脱出ゲーム ― あと一歩 ― ここからが本番"), { name: "脱出ゲーム", catch: "あと一歩 ― ここからが本番" });
  assert.deepEqual(bannerText(lp, "二行の\n題名 ― 一言"), { name: "二行の\n題名", catch: "一言" }, "区切りの前に改行があっても分ける");
  assert.deepEqual(bannerLines("超連続対戦・テーブルクロス"), ["超連続対戦・テーブルクロス"]);
});

test("バナー: 短い3行の題名と長い一言でも、下のサイト名の行にかからない高さに収める", () => {
  const lines = bannerLines("走れ、跳べ、進め");
  const band = "とても長い一言がここに入って帯いっぱいに何行にも折り返されるときにも下のサイト名の行にかからないかを見るための文です";
  const colW = 580;
  const s = bannerSizes(lines, band, colW, 30);
  const bandLines = Math.ceil(([...band].length * s.band) / (colW - 36));
  assert.ok(bandLines <= 3, `帯は3行まで（${bandLines}行）`);
  assert.ok(lines.length * s.title * 1.15 + bandLines * s.band * 1.4 + 16 + 36 <= BANNER_COL_H, `題名 ${s.title}px・帯 ${s.band}px`);
  // 短い一言なら、今までどおり幅で決まる大きさ
  assert.equal(bannerSizes(["石割り", "ガチャ"], "一言", colW, 30).title, 116);
});

test("画像の URL: 公開用の置き場の中だけを受け取り、「..」で外を指す書き方は通さない", () => {
  assert.equal(isStorageUrl(`${SB}v1-play-0a1b2c3d-card.jpg`), true);
  assert.equal(isStorageUrl("https://abcd1234.supabase.co/storage/v1/object/public/../../rest/v1/lps"), false);
  assert.equal(isStorageUrl("https://abcd1234.supabase.co/storage/v1/object/public/%2e%2e/%2e%2e/rest/v1/lps"), false);
  assert.equal(isStorageUrl("https://abcd1234.supabase.co:8443/storage/v1/object/public/a.jpg"), false);
  assert.equal(isStorageUrl("https://example.com/storage/v1/object/public/a.jpg"), false);
});

test("バナーの画面: 最後の画面の画像がない古い動画は、動画の終わりのコマから作る", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool')").run().lastInsertRowid);
  const file = `play-${pid}-654321.mp4`;
  fs.writeFileSync(path.join(dataDir("videos"), file), "mp4");
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok) VALUES (?, 1, ?, 'h', 'c', '{}', '{}', 1)").run(pid, file);
  const ran: string[][] = [];
  const run = async (args: string[]) => { ran.push(args); fs.writeFileSync(args.at(-1)!, `jpg ${ran.length}`); };
  const got = await uploadPlayCard({ id: pid, kind: "tool" }, 1, run, async (p) => `${SB}${p}`);
  assert.equal(ran.length, 3, "終わりのコマ・画面・背景");
  assert.deepEqual(ran[0].slice(0, 4), ["-sseof", "-0.5", "-i", path.join(dataDir("videos"), file)]);
  assert.ok(ran[0].includes("-update"), "最後に読めたコマを残す");
  assert.equal(ran[1][1], ran[0].at(-1), "取り出したコマから画面を作る");
  assert.ok(got && got.card.url.includes(`p${pid}/v1-play-`));
});

test("バナー: 帯の字は 20px より小さくせず、それでも3行を超える一言は3行に入る所で切って「…」を付ける", () => {
  const colW = 582;
  const long = "あ".repeat(90);
  const s = bannerSizes(["石割り", "ガチャ"], long, colW, 30);
  assert.equal(s.band, 20);
  assert.ok(s.text.endsWith("…"));
  assert.ok(Math.ceil(([...s.text].length * s.band) / (colW - 36)) <= 3, `${[...s.text].length}文字`);
  assert.equal(bannerSizes(["石割り"], "短い一言", colW, 30).text, "短い一言", "短い一言は切らない");
});
