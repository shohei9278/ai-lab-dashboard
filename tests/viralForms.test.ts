import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { askIdeas, ideaMaterials } from "../src/lib/loop";
import { FORM_MIN_POSTS, countedForms, formUseStats, latestForms, maybeViralForms, parseForms, spreadingForms, viralFormsText, writeForms } from "../src/lib/viralForms";

// いま広がっている型（12/11 に運営者が決めた）

type Opts = { author?: string | null; likes?: number; postedDaysAgo?: number; atDaysAgo?: number; app?: string; type?: string; status?: string };
const add = (n: number, o: Opts = {}) =>
  Number(db().prepare("INSERT INTO viral_posts (tweet_id, url, source, status, author, likes, at, posted_at, analysis) VALUES (?, ?, 'search', ?, ?, ?, datetime('now', ?), datetime('now', ?), ?)")
    .run(`87000000000${String(n).padStart(4, "0")}`, `https://x.com/i/web/status/${n}`, o.status ?? "ok", o.author === undefined ? `人${n}` : o.author, o.likes ?? 2000, `-${o.atDaysAgo ?? 0} days`, `-${o.postedDaysAgo ?? 3} days`,
      JSON.stringify({ genre: "スロット", format: "動画", hook: "回した結果", visual: "v", why: "w", takeaway: "t", angle: "a", app: o.app ?? `作品${n}`, type: o.type ?? "launch" })).lastInsertRowid);
const reset = () => {
  for (const t of ["viral_posts", "viral_forms"]) db().prepare(`DELETE FROM ${t}`).run();
  db().prepare("DELETE FROM events WHERE kind LIKE 'viral-forms%'").run();
};
const form = (works: unknown, name = "人生スロット") => ({ name, how: "回すと1つの結果が出る", why: "結果を見せたくなる", works });
const answer = (...forms: unknown[]) => (async () => ({ forms })) as never;
const days = (n: number) => Date.now() + n * 86_400_000;

test("AI の答えは、渡した投稿の番号だけを残し、1つの投稿は1つの型にだけ入れ、投稿が2件に満たない型は捨てる", () => {
  const known = new Set([1, 2, 3, 4]);
  assert.deepEqual(parseForms({ forms: [form([[1, 2, 99], [3], ["4"], [3]]), form([[1], [4]], "重なり"), { ...form([[4]]), name: "" }, "x"] }, known).map((f) => [f.name, f.works]), [["人生スロット", [[1, 2], [3]]]]);
  // 捨てた型に入っていた投稿は、あとの型で使える。番号だけの配列は、別々の作品とみなす
  assert.deepEqual(parseForms({ forms: [form([[1]], "1件だけ"), form([1, 2])] }, known).map((f) => f.works), [[[1], [2]]]);
  assert.deepEqual(parseForms({ forms: "なし" }, known), []);
});

test("広がっているかは、いいね1000以上の投稿を、投稿した人と作品の数で、コードで数える", async () => {
  reset();
  const a = [add(1, { likes: 76000 }), add(2), add(3, { postedDaysAgo: 1 })];
  const low = [add(4), add(5), add(6, { likes: 999 })]; // 3人目はいいねが足りない
  const same = [add(7), add(8, { author: "人7" }), add(9, { author: "人7" })]; // 同じ人の3作
  const oneWork = [add(10), add(11, { type: "share" }), add(12, { type: "share" })]; // 1つの作品を3人が投稿しただけ
  const old = [add(13), add(14), add(15, { postedDaysAgo: 31 })]; // 1つは30日より前
  const noName = [add(16), add(17), add(18, { author: null })]; // 投稿した人が分からない
  let sent = "";
  await writeForms(Date.now(), (async (o: { user: string }) => { sent = o.user; return { forms: [form(low.map((x) => [x]), "いいね"), form(same.map((x) => [x]), "同じ人"), form([oneWork], "1作品"), form(old.map((x) => [x]), "古い"), form(noName.map((x) => [x]), "名前なし"), form(a.map((x) => [x]))] }; }) as never);
  assert.match(sent, /^<external>/);
  assert.match(sent, /（使った人の投稿）作品11/);
  assert.doesNotMatch(sent, /作品15（/, "30日より前の投稿は読ませない");
  assert.match(sent, /作品6（/, "いいね100以上なら、型に分けるのには使う");
  const hot = spreadingForms();
  assert.deepEqual(hot.map((f) => [f.name, f.people, f.workCount, f.maxLikes]), [["人生スロット", 3, 3, 76000]]);
  assert.deepEqual(countedForms().filter((f) => f.name === "古い").map((f) => f.people), [2]);
  // いまの数で数え直す: 投稿を消したら、広がっているとは言わない
  db().prepare("DELETE FROM viral_posts WHERE id = ?").run(a[2]);
  assert.equal(spreadingForms().length, 0);
  // 記録（来訪者にも見える）には、型の名前を書かない
  const ev = (db().prepare("SELECT message FROM events WHERE kind = 'viral-forms'").get() as { message: string }).message;
  assert.match(ev, /型6個・いま広がっている型1個/);
  assert.doesNotMatch(ev, /スロット/);
});

test("もう止まった型は、30日の合計が多くても「いま広がっている」に入れない。最近10日の人数が多い順に並べる（12/11 に運営者が決めた）", async () => {
  reset();
  const mk = (base: number, ...posted: number[]) => posted.map((d, i) => [add(base + i, { postedDaysAgo: d })]);
  await writeForms(Date.now(), answer(
    form(mk(600, 11, 12, 13, 14, 15), "止まった"),
    form(mk(620, 2, 12, 13, 14, 15), "最近は1人だけ"),
    form(mk(640, 2, 3, 12, 13, 14), "続いている"),
    form(mk(660, 1, 2, 3), "伸びている"),
  ));
  assert.deepEqual(spreadingForms().map((f) => [f.name, f.recent, f.before, f.people]), [["伸びている", 3, 0, 3], ["続いている", 2, 3, 5]]);
  assert.match(viralFormsText(spreadingForms()), /型2「続いている」: [^\n]*最近10日で2人・その前の20日で3人/);
  // 日がたって、最近10日から外れたら、広がっているとは言わない
  assert.deepEqual(spreadingForms(days(10)).map((f) => f.name), []);
});

test("アイデア出しに渡すのは、人数の多い順に5つまで（12/11 に運営者が決めた）", async () => {
  reset();
  // 型1〜6 が、それぞれ 8人〜3人
  const forms = [8, 7, 6, 5, 4, 3].map((n, k) => form(Array.from({ length: n }, (_, i) => [add(500 + k * 10 + i)]), `型${k + 1}`));
  let system = "";
  await writeForms(Date.now(), (async (o: { system: string }) => { system = o.system; return { forms: [...forms].reverse() }; }) as never);
  assert.deepEqual(spreadingForms().map((f) => f.name), ["型1", "型2", "型3", "型4", "型5"]);
  assert.match(system, /呼び名を長くしただけの大きな分類も同じ/);
});

test("14日より前のまとめは使わない。型がないという答えは残し、使えない答えは失敗にする", async () => {
  reset();
  const a = [add(1, { postedDaysAgo: 0 }), add(2, { postedDaysAgo: 0 }), add(3, { postedDaysAgo: 0 })];
  await writeForms(Date.now(), answer(form(a.map((x) => [x]))));
  assert.equal(countedForms(days(13)).length, 1);
  assert.equal(countedForms(days(15)).length, 0);
  await assert.rejects(writeForms(Date.now(), answer(form([[999], [998]]))), /使える型がありません/);
  assert.equal(spreadingForms().length, 1, "失敗したら、前のまとめのまま");
  await writeForms(Date.now(), answer());
  assert.deepEqual(latestForms()!.forms, []);
  assert.equal(viralFormsText(spreadingForms()), "");
});

test("アイデア出しには、12件の投稿とは別に渡す。実験枠には渡さない", async () => {
  reset();
  const a = [add(1), add(2), add(3)];
  await writeForms(Date.now(), answer(form(a.map((x) => [x]))));
  const m = ideaMaterials(false, false);
  assert.deepEqual(m.forms.map((f) => f.name), ["人生スロット"]);
  assert.deepEqual(ideaMaterials(false, false, false).forms, [], "実験枠だけの回");
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む", forms_used: [1, 1, 5, "1"] }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const at = latestForms()!.at;
    assert.equal(m.formsAt, at);
    // 応答を待つ間に型がまとめ直されても、渡した型の名前と、そのまとめの時刻で残す（PR #397 の ai-review の指摘）
    await writeForms(Date.now() + 60_000, answer(form(a.map((x) => [x]), "まとめ直した型")));
    assert.notEqual(latestForms()!.at, at);
    const got = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], m);
    // 使った型は、渡した番号だけを名前にして、まとめた時刻と一緒に残す（12/12 に運営者が決めた）
    assert.deepEqual([got[0].forms_used, got[0].forms_at], [["人生スロット"], at]);
    assert.match(sent[0], /\\"forms_used\\":\[型の番号\]/);
    assert.match(sent[0], /いま広がっている型[\s\S]*<external>- 型1「人生スロット」: 回すと1つの結果が出る[^<]*最近10日で3人・その前の20日で0人・作品3つ[^<]*<\/external>/);
    const ex = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], true, undefined, undefined, [false], m);
    assert.doesNotMatch(sent.at(-1)!, /いま広がっている型|forms_used/);
    assert.equal(ex[0].forms_used, undefined, "実験枠には型を渡さないので、残さない");
    // 型を渡さない回では、使ったかを残さない（型を渡した回かを見分けるため）
    const none = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { ...m, forms: [] });
    assert.doesNotMatch(sent.at(-1)!, /forms_used/);
    assert.equal(none[0].forms_used, undefined);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("見回り: 3日に1回、投稿が増えていればまとめる。まとめ待ちの投稿がある間・アイデア出しが休みの間はしない。失敗したら1日あける", async () => {
  reset();
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  // 日本時間の正午（検索の時刻の6時を過ぎている）で数える
  const noon = Date.parse(`${new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date())}T12:00:00+09:00`);
  const at = (n: number) => noon + n * 86_400_000;
  let calls = 0;
  const ok = (async () => { calls++; return { forms: [] }; }) as never;
  const open = () => null;
  try {
    for (let i = 1; i < FORM_MIN_POSTS; i++) add(i, { atDaysAgo: 2 });
    assert.equal(await maybeViralForms(at(0), ok, open), false, "投稿が少ない");
    add(FORM_MIN_POSTS, { atDaysAgo: 2 });
    const q = add(100, { status: "queued" });
    assert.equal(await maybeViralForms(at(0), ok, open), false, "まとめ待ちの投稿がある");
    db().prepare("DELETE FROM viral_posts WHERE id = ?").run(q);
    assert.equal(await maybeViralForms(at(0), ok, () => "お休み"), false, "アイデア出しが休んでいる");
    const bad = (async () => { calls++; throw new Error("読めません"); }) as never;
    assert.equal(await maybeViralForms(at(0), bad, open), false);
    assert.equal(calls, 1);
    db().prepare("UPDATE events SET at = datetime(?, 'unixepoch') WHERE kind = 'viral-forms-error'").run(Math.floor(noon / 1000));
    assert.equal(await maybeViralForms(at(0.3), ok, open), false, "失敗から1日たっていない");
    db().prepare("DELETE FROM events WHERE kind = 'viral-forms-error'").run();
    assert.equal(await maybeViralForms(at(0), ok, open), true);
    assert.equal(calls, 2);
    // まとめたあとに5件増えても、3日たつまではしない
    const later = (n: number) => db().prepare("UPDATE viral_posts SET at = datetime(?, 'unixepoch') WHERE id = ?").run(Math.floor(at(1) / 1000), add(n));
    for (let i = 201; i <= 204; i++) later(i);
    assert.equal(await maybeViralForms(at(3), ok, open), false, "増えた投稿が4件");
    later(205);
    assert.equal(await maybeViralForms(at(2), ok, open), false, "まだ2日");
    assert.equal(await maybeViralForms(at(3), ok, open), true);
    assert.equal(calls, 3);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep;
  }
});

test("型を使った案の数え方: 型を渡した回の案だけを、型ごとと、使った・使わなかったで数える（12/12 に運営者が決めた）", async () => {
  reset();
  db().prepare("DELETE FROM idea_candidates").run();
  const a = [add(1), add(2), add(3)];
  await writeForms(Date.now(), answer(form(a.map((x) => [x])), form([[a[0]]], "別の型")));
  const at = latestForms()!.at;
  const put = (payload: object, avg: number | null, selected = 0, practice = 0, explore = 0) =>
    db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, avg_score, selected, practice, explore) VALUES ('b', 'A', 'm', 't', ?, ?, ?, ?, ?)").run(JSON.stringify(payload), avg, selected, practice, explore);
  put({ forms_used: ["人生スロット"], forms_at: at }, 7, 1);
  put({ forms_used: ["人生スロット"], forms_at: at }, 6);
  put({ forms_used: ["人生スロット"], forms_at: "2026-01-01 00:00:00" }, 8); // 前のまとめの型（名前が同じでも、型ごとには数えない）
  put({ forms_used: [], forms_at: at }, 5);
  put({ forms_used: [] }, null); // 採点の前に止まった案（平均に入れない）
  put({}, 9, 1); // 型を渡していない回の案
  put({ forms_used: ["人生スロット"], forms_at: at }, 9, 0, 1); // 練習の回
  put({ forms_used: ["人生スロット"], forms_at: at }, 9, 0, 0, 1); // 実験枠
  const st = formUseStats();
  assert.deepEqual(st.byName.get("人生スロット"), { ideas: 2, picked: 1, avg: 6.5 });
  assert.equal(st.byName.get("別の型"), undefined);
  assert.deepEqual(st.used, { ideas: 3, picked: 1, avg: 7 });
  assert.deepEqual(st.unused, { ideas: 2, picked: 0, avg: 5 });
  db().prepare("DELETE FROM idea_candidates").run();
});
