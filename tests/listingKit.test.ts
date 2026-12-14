import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { getProject } from "../src/lib/loop";
import { LISTING_BODY_MAX, LISTING_SHORT_MAX, buildListingKit, clipText, isListingLp, listingKit } from "../src/lib/listingKit";

// ゲーム紹介サイトへの掲載に出す一式（提案箱 #222）。LP の文の切り出しだけで、AI は呼ばない

const lp = (extra: Record<string, unknown> = {}) => ({
  headline: "石を割って鉱物を集めよう",
  subheadline: "ハンマーで石を叩くと、中からきれいな鉱物が出てきます",
  pains: [], cta: "遊ぶ", faq: [],
  features: [{ title: "すぐ遊べる", body: "ブラウザで開くだけ" }, { title: "図鑑", body: "集めた鉱物を見返せる" }],
  steps: [{ title: "石を選ぶ", body: "好きな石を選ぶ" }, { title: "叩く", body: "画面を押して叩く" }, { title: "集める", body: "出た鉱物を図鑑に" }, { title: "4つ目", body: "使わない" }],
  tool: { html: "<p></p>", shareText: "鉱物が出た！" },
  ...extra,
});

test("clipText: 収まれば変えず、長ければ文の区切りか … で切る", () => {
  assert.equal(clipText("短い", 10), "短い");
  assert.equal(clipText("一つ目の文です。二つ目の文はとても長いのでここで切れる", 20), "一つ目の文です。");
  assert.equal(clipText("区切りのないとても長い一続きの文章です", 10), "区切りのないとても…");
});

test("一式: 名前・一言・紹介文・遊び方3行・対応・URL・画像・動画を並べ、長さの上限を守る", () => {
  const items = buildListingKit({ title: "鉱物ハンマー", lp: lp({ subheadline: "あ".repeat(300) }), url: "https://example.com/p1", imageUrl: "https://img/card.jpg", videoUrl: "/api/videos/a.mp4" });
  const by = Object.fromEntries(items.map((i) => [i.key, i.text]));
  assert.deepEqual(items.map((i) => i.key), ["name", "short", "body", "how", "support", "url", "image", "video"]);
  assert.equal(by.name, "鉱物ハンマー");
  assert.equal(by.short, "石を割って鉱物を集めよう");
  assert.ok(by.body.length <= LISTING_BODY_MAX);
  assert.equal(by.how.split("\n").length, 3);
  assert.ok(by.how.startsWith("1. 石を選ぶ: 好きな石を選ぶ"));
});

test("一式: 見出しが長いときはシェアの文、手順がないときは特徴を使い、ないURLは出さない", () => {
  const items = buildListingKit({ title: "t", lp: lp({ headline: "見".repeat(50), steps: undefined }), url: null, imageUrl: null, videoUrl: null });
  const by = Object.fromEntries(items.map((i) => [i.key, i.text]));
  assert.equal(by.short, "鉱物が出た！");
  assert.ok(by.short.length <= LISTING_SHORT_MAX);
  assert.equal(by.how, "1. すぐ遊べる: ブラウザで開くだけ\n2. 図鑑: 集めた鉱物を見返せる");
  assert.equal(by.body, "ハンマーで石を叩くと、中からきれいな鉱物が出てきます。すぐ遊べる・図鑑。");
  assert.deepEqual(items.map((i) => i.key), ["name", "short", "body", "how", "support"]);
});

test("案件の一式: 公開中の版の LP と、その版の確かめを通った動画を使う。公開していないツールには出さない", async () => {
  const add = (pub: number | null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp, lp_version, public_version, public_slug) VALUES ('掲載', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, 2, ?, ?)").run(JSON.stringify(lp({ headline: "第2版（未公開）" })), pub, pub ? "p-listing" : null).lastInsertRowid);
  const id = add(1);
  db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, JSON.stringify(lp({ headline: "第1版" })));
  db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, ok) VALUES (?, 1, 'ok.mp4', 'h', 'c', '{}', 1), (?, 1, 'ng.mp4', 'h', 'c', '{}', 0), (?, 2, 'v2.mp4', 'h', 'c', '{}', 1)").run(id, id, id);
  const items = (await listingKit(getProject(id)!))!;
  const by = Object.fromEntries(items.map((i) => [i.key, i.text]));
  assert.equal(by.short, "第1版");
  assert.equal(by.video, "/api/videos/ok.mp4");
  assert.equal(await listingKit(getProject(add(null))!), null);
});

test("一式: 遊び方の各手順は文字数で切らない", () => {
  const long = "画面の左下にあるハンマーのボタンを押してから、石の真ん中をゆっくり三回叩くと割れやすくなります";
  const items = buildListingKit({ title: "t", lp: lp({ steps: [{ title: "叩く", body: long }] }), url: null, imageUrl: null, videoUrl: null });
  assert.equal(items.find((i) => i.key === "how")!.text, `1. 叩く: ${long}`);
});

test("一式: 組み立てに使う項目が壊れた LP は通さず、案件の画面に一式を出さない", async () => {
  assert.equal(isListingLp(lp()), true);
  assert.equal(isListingLp(lp({ steps: undefined, tool: undefined })), true);
  assert.equal(isListingLp(lp({ features: [{ body: "見出しがない" }] })), false);
  assert.equal(isListingLp(lp({ steps: [{ title: "a", body: 1 }] })), false);
  assert.equal(isListingLp(lp({ steps: "a" })), false);
  assert.equal(isListingLp(lp({ tool: { shareText: 1 } })), false);
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, lp, lp_version, public_version, public_slug) VALUES ('壊れたLP', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, 1, 1, 'p-broken')").run(JSON.stringify(lp({ features: [{ body: "x" }] }))).lastInsertRowid);
  assert.equal(await listingKit(getProject(id)!), null);
});
