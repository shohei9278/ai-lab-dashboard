import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GuardError } from "../src/lib/ai";
import { db, saveSettings } from "../src/lib/db";
import { lookGuide } from "../src/lib/lookCheck";
import { LOOK_SCORES } from "../src/lib/lookScores";
import { devRequestText, getProject } from "../src/lib/loop";
import { PLAY_EXAMPLES, PLAY_IMAGES, PLAY_VIDEOS, PlayMediaError, parsePlayLook, pickMedia, playExamplesText, playStats, playText, readPlayLook, sheetOf, type PlayLook, type PlayShot } from "../src/lib/reactionMedia";
import { backfillViralReactions, ideaViral, keepPrevTags, playTargets, unusedIdeaViral, viralIdeaText, type ViralAnalysis } from "../src/lib/viralPosts";
import { filesOf, type ReactionTweet } from "../src/lib/xReactions";

// 大きく伸びた作品の、遊んでいる途中の画面を、反応に付いた画像・動画から読む（12/8 に運営者が決めた）
const SCORES = Object.fromEntries(Object.keys(LOOK_SCORES).map((k) => [k, 2])) as PlayLook["scores"];
const ANSWER = { shown: [1, 2], eye: "真上から、猫が画面の大部分", motion: "触った所の毛が動く", surface: "写真のような毛並み", share: "手が触れた瞬間", apply: "主役を大きく置く", scores: SCORES };
const SHOTS: PlayShot[] = [{ label: "動画（1秒おき）", type: "image/jpeg", data: Buffer.from("a") }, { label: "画像", type: "image/png", data: Buffer.from("b") }];
const PLAY: PlayLook = { at: "2026-12-08T00:00:00Z", videos: 1, images: 1, eye: ANSWER.eye, motion: ANSWER.motion, surface: ANSWER.surface, share: ANSWER.share, apply: ANSWER.apply, scores: SCORES };
const img = (u: string) => ({ type: "photo", media_url_https: u });
const vid = (...v: [string, number, string?][]) => ({ type: "video", video_info: { variants: v.map(([url, bitrate, t]) => ({ url, bitrate, content_type: t ?? "video/mp4" })) } });

test("画像・動画の置き場所: X の置き場の https だけ。画像は小さめ、動画はいちばん軽い mp4。形が違うものは飛ばす", () => {
  const files = (media: unknown) => filesOf({ extendedEntities: { media } });
  assert.deepEqual(files([img("https://pbs.twimg.com/media/a.jpg")]), [{ type: "image", url: "https://pbs.twimg.com/media/a.jpg?name=small" }]);
  assert.deepEqual(files([vid(["https://video.twimg.com/b.mp4", 900], ["https://video.twimg.com/s.mp4", 200], ["https://video.twimg.com/p.m3u8", 0, "application/x-mpegURL"])]), [{ type: "video", url: "https://video.twimg.com/s.mp4" }]);
  for (const bad of [img("http://pbs.twimg.com/a.jpg"), img("https://pbs.twimg.com.example.com/a.jpg"), img("https://127.0.0.1/a.jpg"), img("x"), vid(["https://example.com/a.mp4", 1]), { type: "video" }, null, 1]) assert.deepEqual(files([bad]), []);
  assert.deepEqual([filesOf({}), files("x")], [[], []]);
});

test("見せるものの選び方: 引用・シェアを返信より先に、いいねの多い順。1つの投稿から1つ・同じものは1つ・数の上限まで", () => {
  const t = (id: string, kind: ReactionTweet["kind"], likes: number, ...files: ReactionTweet["files"] & object): ReactionTweet => ({ id, text: "", likes, kind, media: null, files });
  const i = (u: string) => ({ type: "image" as const, url: u }), v = (u: string) => ({ type: "video" as const, url: u });
  const r = pickMedia([t("1", "reply", 99, i("r")), t("2", "quote", 1, i("q1"), i("q2")), t("3", "share", 5, i("s")), t("4", "share", 4, i("s")), t("5", "quote", 3, v("v"))]);
  assert.deepEqual([r.images.map((x) => x.url), r.videos.map((x) => x.url)], [["s", "q1", "r"], ["v"]]);
  const many = pickMedia(Array.from({ length: 20 }, (_, k) => t(String(k), "quote", k, i(`i${k}`), v(`v${k}`))));
  assert.deepEqual([many.images.length, many.videos.length, many.videos[0].url], [PLAY_IMAGES, PLAY_VIDEOS, "v19"]);
});

test("AI の答え: 作品の写っていたものだけを数え、長さを切る。写っていなければ null、形が違えば聞き直す（undefined）", () => {
  const now = new Date("2026-12-08T00:00:00Z");
  assert.deepEqual(parsePlayLook("```json\n" + JSON.stringify(ANSWER) + "\n```", SHOTS, now), { ...PLAY, at: now.toISOString() });
  const odd = parsePlayLook(JSON.stringify({ ...ANSWER, shown: [2, 2, 9, "1"], eye: "長".repeat(500), share: 1, scores: { full: 9, texture: null } }), SHOTS)!;
  assert.deepEqual([odd.videos, odd.images, odd.eye.length, odd.share, odd.scores.full, odd.scores.texture], [0, 1, 200, "", null, null]);
  assert.equal(parsePlayLook(JSON.stringify({ ...ANSWER, shown: [] }), SHOTS), null);
  assert.equal(parsePlayLook(JSON.stringify({ ...ANSWER, eye: "", motion: "" }), SHOTS), null);
  for (const bad of ["", "{", "[]", JSON.stringify({ eye: "x" })]) assert.equal(parsePlayLook(bad, SHOTS), undefined, bad);
});

test("読み方: 答えの形が違えば1回だけ聞き直す。置き場所があるのに1つも読めなければ失敗にし、画像・動画がなければ AI を呼ばない", async () => {
  const run = (answers: string[], shots = SHOTS, tweets: ReactionTweet[] = []) => { let n = 0; return readPlayLook("猫", tweets, "m", { load: async () => shots, look: (async () => answers[n++] ?? "") as never }).then((r) => [r?.eye ?? null, n]); };
  assert.deepEqual(await run(["x", JSON.stringify(ANSWER)]), [ANSWER.eye, 2]);
  assert.deepEqual(await run(["x", "y", JSON.stringify(ANSWER)]), [null, 2]);
  assert.deepEqual(await run([], []), [null, 0]);
  await assert.rejects(run([], [], [{ id: "1", text: "", likes: 1, kind: "quote", media: "image", files: [{ type: "image", url: "u" }] }]), PlayMediaError);
});

test("動画は、1秒おきのコマを並べた1枚の絵にする。作業用のファイルは残さない", async (t) => {
  if (spawnSync("ffmpeg", ["-version"]).status !== 0) return t.skip("ffmpeg がない");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rm-test-")), src = path.join(dir, "v.mp4");
  const left = () => fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith("reaction-")).length;
  try {
    spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=360x640:rate=10:duration=4", "-pix_fmt", "yuv420p", src]);
    const before = left();
    const sheet = (await sheetOf(fs.readFileSync(src)))!;
    assert.ok(sheet[0] === 0xff && sheet[1] === 0xd8, "JPEG");
    assert.equal(await sheetOf(Buffer.from("動画でない")), null);
    assert.equal(left(), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const BASE = { genre: "遊び", format: "f", hook: "h", visual: "v", why: "w", takeaway: "t", angle: "a", app: "石を割る", fun: "look" };
let seq = 0;
const add = (extra: Record<string, unknown> = {}, o: { likes?: number; shot?: number | null; days?: number } = {}) =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, author, text, analysis) VALUES (?, 'u', 'search', 'ok', ?, datetime('now', ?), ?, '@maker', 'できた https://game.example.com', ?)")
    .run(`83000000${++seq}`, o.likes ?? 9000, `-${o.days ?? 1} days`, o.shot === undefined ? 1 : o.shot, JSON.stringify({ ...BASE, ...extra })).lastInsertRowid);
const analysisOf = (id: number) => JSON.parse((db().prepare("SELECT analysis FROM viral_posts WHERE id = ?").get(id) as { analysis: string }).analysis) as ViralAnalysis;
const RX = { at: "", n: 9, media: { video: 1, image: 2 }, moments: [], tips: [], wants: [], share_form: "", takeaway: "" };
const reset = () => { db().prepare("DELETE FROM viral_posts").run(); db().prepare("DELETE FROM events WHERE kind IN ('viral-play', 'viral-reaction', 'viral-error')").run(); };

test("アイデア出しに渡す投稿: リンク先の画面を撮れていなくても、遊んでいる画面を見られた投稿は渡す。見せ方も文に入れる", () => {
  reset();
  const shot = add(), play = add({ play: PLAY }, { shot: 0 });
  add({ play: { at: "", none: true } }, { shot: 0 });
  add({}, { shot: null });
  assert.equal(unusedIdeaViral(), 2);
  const list = ideaViral(12, false);
  assert.deepEqual(list.map((x) => x.id).sort((a, b) => a - b), [shot, play]);
  const text = viralIdeaText(list);
  assert.match(text, /遊んでいる画面の見せ方（実際の画像・動画から）: 真上から、猫が画面の大部分 \/ 動き: 触った所の毛が動く \/ シェアされる瞬間: 手が触れた瞬間/);
  assert.doesNotMatch(text, /光と質感/);
  // 見せ方・活かせることも渡す。遊んでいる画面の記録がある投稿では、見せ方はその記録だけにする（12/8 に見つけた渡し忘れ）
  const line = (id: number) => text.split("\n").find((x) => x.includes(`【投稿${id}】`)) ?? "";
  assert.match(line(shot), /切り口: a \/ 見せ方: v \/ 活かせること: t/);
  assert.match(line(play), /切り口: a \/ 活かせること: t/);
  assert.doesNotMatch(line(play), /見せ方: v/);
  assert.deepEqual([playText(undefined), playText({ none: true })], ["", ""]);
});

test("画面を撮り直してまとめ直しても、反応のまとめと遊んでいる画面の記録は消さない（前は消えて、お金をかけて読み直していた）", () => {
  const prev = { ...BASE, reaction: RX, reactionRetryAt: "r", play: PLAY, playRetryAt: "p" } as unknown as ViralAnalysis;
  const out = keepPrevTags({ ...BASE, why: "新しい" } as unknown as ViralAnalysis, { traits: [] }, prev);
  assert.deepEqual([out.why, out.reaction, out.reactionRetryAt, out.play, out.playRetryAt], ["新しい", RX, "r", PLAY, "p"]);
  assert.equal("play" in keepPrevTags(BASE as unknown as ViralAnalysis, { traits: [] }, BASE as unknown as ViralAnalysis), false);
});

test("見回り: 反応を読み終えていれば、前にまとめた投稿の遊んでいる画面をいいねの多い順に1件ずつ読む。失敗は次の日に回し、予算の上限では印を付けない", async () => {
  reset();
  const keep = [process.env.TWITTERAPI_IO_KEY, process.env.ANTHROPIC_API_KEY];
  Object.assign(process.env, { TWITTERAPI_IO_KEY: "k", ANTHROPIC_API_KEY: "k" });
  saveSettings({ killSwitch: false });
  const low = add({ reaction: RX }, { likes: 6000 }), top = add({ reaction: RX }, { likes: 90000 });
  add({ reaction: RX, play: PLAY });
  add({ reaction: { ...RX, media: { video: 0, image: 0 } } });
  add({ reaction: { at: "", n: 1, none: true, checked: true } });
  assert.deepEqual(playTargets(9).map((r) => r.id), [top, low]);
  const page = { tweets: [{ id: "1", text: "見て", likeCount: 3, extendedEntities: { media: [img("https://pbs.twimg.com/media/a.jpg")] } }], has_next_page: false };
  const fetchOk = (async () => new Response(JSON.stringify(page), { headers: { "content-type": "application/json" } })) as typeof fetch;
  const go = (look: () => Promise<string>, load = async () => SHOTS) => backfillViralReactions({ fetch: fetchOk, sleep: async () => {}, load, look: look as never });
  try {
    assert.equal(await go(async () => { throw new GuardError("予算"); }), 0);
    assert.deepEqual([analysisOf(top).play, analysisOf(top).playRetryAt], [undefined, undefined]);
    assert.equal(await go(async () => JSON.stringify(ANSWER)), 1);
    const p = analysisOf(top);
    assert.ok(p.play && !("none" in p.play) && p.play.eye === ANSWER.eye);
    assert.deepEqual(p.reaction, RX, "反応のまとめは触らない");
    assert.equal(await go(async () => "", async () => []), 0);
    assert.ok(analysisOf(low).playRetryAt && !analysisOf(low).play);
    assert.deepEqual(playTargets(9), [], "失敗した投稿は次の日まで待つ");
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.playRetryAt', datetime('now', '-1 minute')) WHERE id = ?").run(low);
    assert.equal(await go(async () => JSON.stringify({ ...ANSWER, shown: [] })), 0);
    assert.deepEqual([analysisOf(low).play && "none" in analysisOf(low).play!, analysisOf(low).playRetryAt], [true, undefined], "作品が写っていなければ、読み直さない");
  } finally {
    ["TWITTERAPI_IO_KEY", "ANTHROPIC_API_KEY"].forEach((k, i) => { if (keep[i] === undefined) delete process.env[k]; else process.env[k] = keep[i]; });
  }
});

test("設計書と作る側: 「広がる」のツールにだけ、案件ごとに違う例を渡す。目安の数は、10件たまったら記録から数える", () => {
  reset();
  const tool = (aim: string, fun: string | null = null) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, fun_place) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', ?, ?)").run(aim, fun).lastInsertRowid);
  const a = getProject(tool("spread"))!, b = getProject(tool("spread"))!, words = getProject(tool("spread", "words"))!, useful = getProject(tool("useful"))!;
  assert.equal(playExamplesText(a), "", "記録がなければ渡さない");
  assert.match(lookGuide(a), /作品10件を見ると、9件は/);
  for (let i = 0; i < 12; i++) add({ play: { ...PLAY, eye: `見る${i}`, scores: { ...SCORES, full: i < 9 ? 3 : i < 11 ? 1 : null } } });
  for (let i = 0; i < 3; i++) add({ fun: "words", play: { ...PLAY, eye: `言葉${i}` } });
  assert.deepEqual(playStats(), { n: 11, full: 9 });
  assert.match(lookGuide(a), /作品11件の、遊んでいる画面を見ると、9件は/);
  const eyes = (p: typeof a) => [...playExamplesText(p).matchAll(/から）: ((?:見る|言葉)\d+)/g)].map((m) => m[1]);
  assert.equal(eyes(a).length, PLAY_EXAMPLES);
  assert.notDeepEqual(eyes(a), eyes(b));
  assert.deepEqual(eyes(words).sort(), ["言葉0", "言葉1", "言葉2"], "置き場が決まっていれば、同じ置き場の作品から");
  assert.equal(playExamplesText(useful), "");
  assert.match(playExamplesText(a), /題材・名前・絵柄・画面の並びは写さない/);
  assert.match(devRequestText(a.id, "d", null), /光と質感: 写真のような毛並み/);
  assert.doesNotMatch(devRequestText(useful.id, "d", null), /遊んでいる画面の見せ方/);
  reset();
});
