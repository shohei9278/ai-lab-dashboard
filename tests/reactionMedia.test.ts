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
import { VIRAL_PLAY_TRIES, VIRAL_REACTIONS_PER_DAY, backfillViralReactions, ideaViral, keepPrevTags, playTargets, reactionTargets, unusedIdeaViral, viralIdeaText, type ViralAnalysis } from "../src/lib/viralPosts";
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
  const run = (answers: string[], shots = SHOTS, failed = 0, missed = false) => { let n = 0; return readPlayLook("猫", [], "m", { load: async () => ({ shots, failed }), look: (async () => answers[n++] ?? "") as never }, missed).then((r) => [r?.eye ?? null, n]); };
  assert.deepEqual(await run(["x", JSON.stringify(ANSWER)]), [ANSWER.eye, 2]);
  assert.deepEqual(await run(["x", "y", JSON.stringify(ANSWER)]), [null, 2]);
  assert.deepEqual(await run([], []), [null, 0]);
  await assert.rejects(run([], [], 1), PlayMediaError);
  // 読めなかった画像・動画や反応が残っていて、読めた分に作品が写っていなければ、「写っていない」と決めない（PR #361 の ai-review の指摘）
  const none = JSON.stringify({ ...ANSWER, shown: [] });
  assert.deepEqual(await run([none]), [null, 1]);
  await assert.rejects(run([none], SHOTS, 2), PlayMediaError);
  await assert.rejects(run([none], SHOTS, 0, true), PlayMediaError);
  await assert.rejects(run(["x", "y"], SHOTS, 1), PlayMediaError, "AI の答えを2回読めないときも同じ（PR #363 の ai-review の指摘）");
  assert.deepEqual(await run([JSON.stringify(ANSWER)], SHOTS, 2, true), [ANSWER.eye, 1], "写っていれば、読めなかったものがあっても使う");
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
  add({ play: { at: "", none: true } }, { shot: 0, likes: 500 }); // 大きく伸びた投稿（いいね1000以上）は、画面が分からなくても渡す（tests/viralHints.test.ts）
  add({}, { shot: null, likes: 500 });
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
  const keep = [process.env.TWITTERAPIS_KEY, process.env.ANTHROPIC_API_KEY];
  Object.assign(process.env, { TWITTERAPIS_KEY: "k", ANTHROPIC_API_KEY: "k" });
  saveSettings({ killSwitch: false });
  const low = add({ reaction: RX }, { likes: 6000 }), top = add({ reaction: RX }, { likes: 90000 });
  add({ reaction: RX, play: PLAY });
  add({ reaction: { ...RX, media: { video: 0, image: 0 } } });
  add({ reaction: { at: "", n: 1, none: true, checked: true } });
  assert.deepEqual(playTargets(9).map((r) => r.id), [top, low]);
  const page = { tweets: [{ id: "1", text: "見て", favorite_count: 3, extendedEntities: { media: [img("https://pbs.twimg.com/media/a.jpg")] } }], has_next_page: false };
  const fetchOk = (async () => new Response(JSON.stringify(page), { headers: { "content-type": "application/json" } })) as typeof fetch;
  const go = (look: () => Promise<string>, load = async () => ({ shots: SHOTS, failed: 0 })) => backfillViralReactions({ fetch: fetchOk, sleep: async () => {}, load, look: look as never });
  try {
    assert.equal(await go(async () => { throw new GuardError("予算"); }), 0);
    assert.deepEqual([analysisOf(top).play, analysisOf(top).playRetryAt], [undefined, undefined]);
    assert.equal(await go(async () => JSON.stringify(ANSWER)), 1);
    const p = analysisOf(top);
    assert.ok(p.play && !("none" in p.play) && p.play.eye === ANSWER.eye);
    assert.deepEqual(p.reaction, RX, "反応のまとめは触らない");
    assert.equal(await go(async () => "", async () => ({ shots: [], failed: 1 })), 0);
    assert.ok(analysisOf(low).playRetryAt && !analysisOf(low).play);
    assert.deepEqual(playTargets(9), [], "失敗した投稿は次の日まで待つ");
    db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.playRetryAt', datetime('now', '-1 minute')) WHERE id = ?").run(low);
    assert.equal(await go(async () => JSON.stringify({ ...ANSWER, shown: [] })), 0);
    assert.deepEqual([analysisOf(low).play && "none" in analysisOf(low).play!, analysisOf(low).playRetryAt], [true, undefined], "作品が写っていなければ、読み直さない");
    // 3回試してだめなら、もう読まない（毎日お金をかけて読み直さない）
    const third = add({ reaction: RX, playTries: VIRAL_PLAY_TRIES - 1 }, { likes: 7000 });
    assert.equal(await go(async () => "", async () => ({ shots: [], failed: 1 })), 0);
    assert.deepEqual([analysisOf(third).play && "none" in analysisOf(third).play!, analysisOf(third).playTries, playTargets(9)], [true, undefined, []]);
    // 読み直すと画像・動画がなくなっていた投稿は、「写っていない」と残して、読み続けない（PR #363 の ai-review の指摘）
    const gone = add({ reaction: RX }, { likes: 7500 });
    const fetchGone = (async () => new Response(JSON.stringify({ tweets: [{ id: "1", text: "見て", favorite_count: 3 }], has_next_page: false }), { headers: { "content-type": "application/json" } })) as typeof fetch;
    assert.equal(await backfillViralReactions({ fetch: fetchGone, sleep: async () => {}, load: async () => ({ shots: SHOTS, failed: 0 }), look: (async () => JSON.stringify(ANSWER)) as never }), 0);
    assert.deepEqual([analysisOf(gone).play && "none" in analysisOf(gone).play!, playTargets(9)], [true, []]);
    // 反応の文が少なくても、画像・動画があれば遊んでいる画面を読む（PR #361 の ai-review の指摘）
    const few = add({}, { likes: 8000 });
    assert.equal(await go(async () => JSON.stringify(ANSWER)), 1);
    const f = analysisOf(few);
    assert.ok(f.reaction && "none" in f.reaction && f.reaction.media?.image === 1 && f.play && !("none" in f.play));
    // 新しい反応が残っているのに1日の上限に届いた日は、前の投稿を先に読まない
    add({}, { likes: 6000 });
    add({ reaction: RX }, { likes: 99000 });
    for (let i = 0; i < VIRAL_REACTIONS_PER_DAY; i++) db().prepare("INSERT INTO events (actor, kind, message) VALUES ('system', 'viral-reaction', 'x')").run();
    let looked = 0;
    assert.equal(await go(async () => { looked++; return JSON.stringify(ANSWER); }), 0);
    assert.equal(looked, 0);
  } finally {
    ["TWITTERAPIS_KEY", "ANTHROPIC_API_KEY"].forEach((k, i) => { if (keep[i] === undefined) delete process.env[k]; else process.env[k] = keep[i]; });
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
  assert.deepEqual([eyes(words).slice(0, 3).sort(), eyes(words).length, eyes(words)[3].startsWith("見る")], [["言葉0", "言葉1", "言葉2"], PLAY_EXAMPLES, true], "置き場が決まっていれば、同じ置き場の作品を先に、足りない分はほかから");
  // 候補が7件・14件でも、案件ごとに例が変わり、どの作品も選ばれる（PR #361 の ai-review の指摘）
  for (const n of [7, 14]) {
    reset();
    for (let i = 0; i < n; i++) add({ play: { ...PLAY, eye: `見る${i}` } });
    const seen = Array.from({ length: n }, (_, i) => eyes({ ...a, id: 100 + i }));
    assert.equal(new Set(seen.map((x) => x.join())).size, n);
    assert.equal(new Set(seen.flat()).size, n);
  }
  assert.equal(playExamplesText(useful), "");
  assert.match(playExamplesText(a), /題材・名前・絵柄・画面の並びは写さない/);
  assert.match(devRequestText(a.id, "d", null), /光と質感: 写真のような毛並み/);
  assert.doesNotMatch(devRequestText(useful.id, "d", null), /遊んでいる画面の見せ方/);
  reset();
});

test("アイデア出しに渡す順: 渡したあとで画面を読めた投稿はもう一度渡し、記録のない投稿のために3件は空ける（12/9）", () => {
  reset();
  const used = (id: number, at: string) => db().prepare("UPDATE viral_posts SET idea_used_at = ? WHERE id = ?").run(at, id);
  const later = add({ play: { ...PLAY, at: "2026-12-08T13:00:00.000Z" } }), before = add({ play: { ...PLAY, at: "2026-12-01T00:00:00.000Z" } }), old = add();
  for (const id of [later, before, old]) used(id, "2026-12-05 00:00:00");
  assert.equal(unusedIdeaViral(), 1, "渡したあとで読めた投稿だけを、まだ渡していないと数える");
  const plays = Array.from({ length: 12 }, () => add({ play: PLAY })), plain = Array.from({ length: 5 }, () => add());
  const list = ideaViral(12, false).map((x) => x.id);
  assert.equal(list.length, 12);
  assert.deepEqual([list.filter((id) => plays.includes(id)).length, list.filter((id) => plain.includes(id)).length, list.includes(later)], [9, 3, false], "一度も渡していない投稿が先");
  ideaViral(12);
  const next = ideaViral(12, false).map((x) => x.id);
  assert.deepEqual([next.filter((id) => plays.includes(id) && !list.includes(id)).length, next.filter((id) => plain.includes(id) && !list.includes(id)).length, next.includes(later), next.length], [3, 2, true, 12], "使い切ったら、渡したことのある投稿で埋める");
  // まだ渡していない、記録のない投稿が1件だけでも、渡したことのあるものから足して、記録のある投稿は9件まで（PR #363 の ai-review の指摘）
  reset();
  for (let i = 0; i < 11; i++) add({ play: PLAY });
  add();
  for (let i = 0; i < 4; i++) used(add(), "2026-12-05 00:00:00");
  const hasPlay = () => ideaViral(12, false).filter((x) => x.play).length;
  assert.deepEqual([hasPlay(), ideaViral(12, false).length], [9, 12]);
  // 記録のない投稿が足りないときだけ、記録のある投稿が増える
  db().prepare("DELETE FROM viral_posts WHERE idea_used_at IS NOT NULL").run();
  assert.deepEqual([hasPlay(), ideaViral(12, false).length], [11, 12]);
  reset();
});

test("運営者が貼った投稿: 画面を撮れなければ、いいねの数に関係なく反応を読み、読めなくても「画面は見ていない」と添えて渡す（12/8 に運営者が決めた）", () => {
  reset();
  const manual = (id: number) => { db().prepare("UPDATE viral_posts SET source = 'manual' WHERE id = ?").run(id); return id; };
  const fresh = manual(add({}, { likes: 50, shot: 0 }));
  add({}, { likes: 50, shot: 0 }); // 自動の検索で拾った、いいねの少ない投稿
  manual(add({}, { likes: 50, shot: 1 }));
  assert.deepEqual(reactionTargets(9).map((r) => r.id), [fresh]);
  const ids = () => ideaViral(12, false).filter((x) => x.unseen).map((x) => x.id);
  assert.deepEqual(ids(), [], "反応を読むまでは待つ");
  const set = (v: object) => db().prepare("UPDATE viral_posts SET analysis = ? WHERE id = ?").run(JSON.stringify({ ...BASE, ...v }), fresh);
  set({ reaction: RX });
  assert.deepEqual([playTargets(9).map((r) => r.id), ids()], [[fresh], []], "画像・動画を読むまでは待つ");
  set({ reaction: RX, play: { at: "", none: true } });
  assert.deepEqual(ids(), [fresh]);
  set({ reaction: { at: "", n: 1, none: true, checked: true, media: { video: 0, image: 0 } } });
  assert.deepEqual(ids(), [fresh]);
  assert.match(viralIdeaText(ideaViral(12, false)), /切り口: a（実際の画面は見ていない。投稿の文と画像だけから書いたまとめ） \/ 見せ方: v/);
  set({});
  db().prepare("UPDATE viral_posts SET at = datetime('now', '-4 days') WHERE id = ?").run(fresh);
  assert.deepEqual(ids(), [fresh], "3日たっても反応を読めなければ、そのまま渡す");
  db().prepare("UPDATE viral_posts SET page_shot = NULL WHERE id = ?").run(fresh);
  assert.deepEqual(ids(), [fresh], "画面をまだ撮っていない投稿も、3日たてば渡す");
  db().prepare("UPDATE viral_posts SET page_shot = 0, at = datetime('now') WHERE id = ?").run(fresh);
  set({ reaction: { at: "", n: 0, none: true } });
  assert.deepEqual([reactionTargets(9).map((r) => r.id), ids()], [[fresh], []], "前に反応を読めなかった投稿は、読み直すまで待つ");
  set({ play: PLAY });
  assert.deepEqual([ids(), ideaViral(12, false).some((x) => x.id === fresh)], [[], true], "遊んでいる画面を読めたら、添え書きはしない");
  reset();
});
