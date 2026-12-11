import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, type ProjectRow } from "../src/lib/db";
import { FUN_PLACES, FUN_PLACE_FLOOR, FUN_PLACE_MIN_TOP, FUN_SCALE_VERSION, attachFunPlaces, dealFunPlaces, funPlaceDesignText, funPlaceShares, shuffled, type FunPlace } from "../src/lib/funTraits";
import { askIdeas, insertProject, type Idea } from "../src/lib/loop";
import { TREND_USE_DAYS, funPlacePlan } from "../src/lib/viralTrends";

// 面白さの置き場の割り当て（12/8 に運営者が決めた。週のまとめを渡すだけでは、案が「見る・触る」に寄ったままだったため）

const TOP = { content: 15, look: 10, useful: 3, words: 3 }; // 12/8 の本番のまとめ（いいね1万以上の31件）
const count = (xs: FunPlace[]) => Object.fromEntries((Object.keys(FUN_PLACES) as FunPlace[]).map((k) => [k, xs.filter((x) => x === k).length]));

test("割合: よく伸びた投稿の置き場の割合から取り、少ない置き場にも下限を残す。件数が足りなければ割り当てない", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} と ${b}`);
  // 合計は1で、どの置き場も下限以上（PR #356 の ai-review の指摘）
  for (const c of [TOP, { content: 30 }, { content: 28, look: 1, words: 1 }, { content: 10, look: 10, words: 10, useful: 10 }, { content: 50, look: 6, words: 7, useful: 0 }] as Record<string, number>[]) {
    const v = Object.values(funPlaceShares(c)!);
    near(v.reduce((a, b) => a + b, 0), 1);
    assert.ok(v.every((x) => x >= FUN_PLACE_FLOOR - 1e-9), JSON.stringify(v));
  }
  const s = funPlaceShares(TOP)!;
  near(s.words, FUN_PLACE_FLOOR); near(s.useful, FUN_PLACE_FLOOR);
  near(s.content / s.look, 15 / 10);
  near(funPlaceShares({ content: 30 })!.content, 1 - 3 * FUN_PLACE_FLOOR);
  assert.equal(funPlaceShares({ content: FUN_PLACE_MIN_TOP - 1, unknown: 50 }), null, "置き場の分からない投稿は数えない");
  assert.equal(funPlaceShares({}), null);
});

test("配り方: 足りない置き場から順に決め、直近に割り当てた分と合わせて割合に近づける", () => {
  const s = funPlaceShares(TOP)!;
  assert.deepEqual(dealFunPlaces(2, s), ["content", "look"]);
  assert.deepEqual(count(dealFunPlaces(20, s)), { look: 6, content: 10, words: 2, useful: 2 });
  assert.equal(dealFunPlaces(1, s, { content: 5, look: 1 })[0], "look", "中身ばかり続いていたら、次は別の置き場");
  assert.deepEqual(dealFunPlaces(0, s), []);
});

test("使えるまとめがあるときだけ割り当てる。見るだけの案・7日より前の案は、割り当てた数に入れない", () => {
  const add = (place: string | null, practice = 0, at = "-1 days") => db().prepare("INSERT INTO idea_candidates (batch_id, label, author_model, title, payload, practice, at) VALUES ('b', 'A', 'm', 't', ?, ?, datetime('now', ?))").run(JSON.stringify(place ? { fun_place: place } : {}), practice, at);
  const trend = (scaleV: number) => db().prepare("INSERT INTO viral_trends (stats, summary) VALUES (?, '{\"patterns\":[],\"summary\":\"\"}')").run(JSON.stringify({ scaleV, viral: { top: { fun: TOP } } }));
  assert.deepEqual(funPlacePlan(3), [], "まとめがない");
  trend(FUN_SCALE_VERSION - 1);
  assert.deepEqual(funPlacePlan(3), [], "古い版の物差しのまとめ");
  trend(FUN_SCALE_VERSION);
  assert.deepEqual(funPlacePlan(2), ["content", "look"]);
  assert.deepEqual(funPlacePlan(0), []);
  assert.deepEqual(funPlacePlan(2, Date.now() + (TREND_USE_DAYS + 1) * 86_400_000), [], "古くなったまとめ");
  add(null); add("知らない値"); add("content", 1); add("content", 0, "-8 days");
  assert.deepEqual(funPlacePlan(1), ["content"]);
  add("content");
  assert.deepEqual(funPlacePlan(1), ["look"]);
  db().prepare("DELETE FROM viral_trends").run(); // 置き場の件数だけの仮のまとめを、ほかのテストに残さない
});

test("案に付ける: 案が書いた置き場が割り当てと合うときだけ付け、合わない案に余った置き場を付けない（PR #356 の ai-review の指摘）", () => {
  const isSpread = (x: { aim: string }) => x.aim === "spread";
  const at = (ideas: { aim: string; fun_place?: unknown }[], places: FunPlace[]) => attachFunPlaces(ideas, places, isSpread).map((x) => x.fun_place);
  assert.deepEqual(at([{ aim: "spread", fun_place: "words" }, { aim: "spread", fun_place: "content" }], ["content", "words"]), ["words", "content"]);
  assert.deepEqual(at([{ aim: "spread", fun_place: "content" }, { aim: "spread", fun_place: "content" }], ["content", "words"]), ["content", undefined]);
  assert.deepEqual(at([{ aim: "spread", fun_place: "content" }, { aim: "spread", fun_place: "content" }], ["content", "content"]), ["content", "content"]);
  assert.deepEqual(at([{ aim: "spread" }, { aim: "spread", fun_place: "look" }, { aim: "useful", fun_place: "content" }], ["content", "words"]), [undefined, undefined, undefined]);
  assert.deepEqual(at([{ aim: "spread", fun_place: "look" }], []), [undefined]);
});

test("混ぜ方: 中身は変えず、どの並びも同じ割合で出る（PR #356 の ai-review の指摘）", () => {
  const src = ["a", "b", "c"];
  // 乱数の取りうる組み合わせ（3通り×2通り）を全部試すと、6つの並びが1回ずつ出る
  const all = [0, 1, 2].flatMap((x) => [0, 1].map((y) => { const r = [(x + 0.5) / 3, (y + 0.5) / 2]; return shuffled(src, () => r.shift()!).join(""); }));
  assert.equal(new Set(all).size, 6);
  assert.deepEqual(src, ["a", "b", "c"]);
  assert.deepEqual(shuffled([]), []);
});

const idea = (title: string, extra: Record<string, unknown> = {}) => ({ title, target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む", ...extra });

test("アイデア出し: 割り当てた枠だけに置き場と守り方を渡し、案に付ける。割り当てがなければ、指示は今までどおり", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  let ideas: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    ideas = [idea("当てる", { fun_place: "content" }), idea("道具", { aim: "useful" }), idea("一言", { fun_place: "words" })];
    const got = await askIdeas("", 3, "gpt-6.2-sol", [], false, ["spread", "useful", "spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] }, ["content", "words"]);
    assert.deepEqual(got.map((x) => [x.title, x.fun_place]), [["当てる", "content"], ["道具", undefined], ["一言", "words"]]);
    assert.match(sent[0], /1件目=spread（[^）]*）・面白さの置き場=content（中身/);
    assert.match(sent[0], /2件目=useful（[^）]*）、3件目=spread（[^）]*）・面白さの置き場=words（言葉/);
    assert.match(sent[0], /動画で見せやすいことや、これまで効いた投稿の形に合わせるために、置き場を変えない/);
    ideas = [idea("自分で書いた", { fun_place: "look" })];
    const none = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], { viral: [], wants: [], forms: [] });
    assert.equal(none[0].fun_place, undefined);
    assert.doesNotMatch(sent.at(-1)!, /面白さの置き場|fun_place/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("案件に残し、設計書に渡す。決めた値でなければ残さない", () => {
  const make = (fun_place: unknown) => {
    const id = insertProject(idea("案", { fun_place }) as unknown as Idea, "", { mode: "manual", confidence: null } as Parameters<typeof insertProject>[2], "auto" as ProjectRow["origin"], "gpt-6.2-sol");
    return (db().prepare("SELECT fun_place FROM projects WHERE id = ?").get(id) as { fun_place: string | null }).fun_place;
  };
  assert.equal(make("content"), "content");
  assert.equal(make("toString"), null);
  assert.equal(make(undefined), null);
  assert.match(funPlaceDesignText("content"), /面白さの置き場（アイデアのときに決めた）: 中身.*ここにいちばん手をかけ/);
  assert.equal(funPlaceDesignText(null), "");
});
