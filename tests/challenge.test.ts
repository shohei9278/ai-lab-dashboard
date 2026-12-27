import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askIdeas, challengeWanted, jstToday, logEvent, runSpreadStock } from "../src/lib/loop";
import { CHALLENGE_MOODS, challengeOf, challengeRounds, challengeText, pickChallenge } from "../src/lib/challenge";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { readFileSync } from "node:fs";

// 挑戦枠（12/12 に運営者が決めた）: 「広がる」の案を空気を決めて1つ多く出させ、2回に1回は1件目に選ぶ。12/27 から3社すべてに頼む

test("挑戦枠: 3社すべてに、社ごとに別の空気で頼む。空気は回と社の順で回り、選ぶ回は1回おき（12/27 に運営者が決めた）", () => {
  const authors = ["a", "b", "c"];
  const rounds = [0, 1, 2, 3].map((n) => challengeOf(authors, n)!);
  assert.deepEqual(rounds[0].asks.map((x) => x.author), ["a", "b", "c"]);
  assert.deepEqual(rounds.map((r) => r.pickRound), [true, false, true, false], "最初の回は選ぶ回。そのあと1回おき");
  for (const r of rounds) assert.equal(new Set(r.asks.map((x) => x.mood.key)).size, 3, "1回の中で空気は重ならない");
  // 続けて頼めば、全部の空気を回る（10の空気と3社で、4回で12件 → 全部出る）
  const seen = new Set([0, 1, 2, 3].map((n) => challengeOf(authors, n)!).flatMap((r) => r.asks.map((x) => x.mood.key)));
  assert.equal(seen.size, CHALLENGE_MOODS.length);
  assert.equal(challengeOf([], 0), null);
  // ひと巡りごとに社への振り分けをずらすので、続けて頼めば、どの社にもすべての空気が当たる（9つの空気と3社でも、同じ社に同じ空気だけが当たらない。PR #568 の ai-review の指摘）
  const many = Array.from({ length: 30 }, (_, n) => challengeOf(authors, n)!);
  for (const a of authors) assert.equal(new Set(many.flatMap((r) => r.asks.filter((x) => x.author === a).map((x) => x.mood.key))).size, CHALLENGE_MOODS.length, `${a} にすべての空気が当たる`);
  for (const r of many) assert.equal(new Set(r.asks.map((x) => x.mood.key)).size, 3, "ずらしても1回の中で空気は重ならない");
  // 社の数と空気の数が割り切れない（2社・4社）ときも、どの社にもすべての空気が当たる
  for (const group of [["a", "b"], ["a", "b", "c", "d"]]) {
    const rs = Array.from({ length: 60 }, (_, n) => challengeOf(group, n)!);
    for (const a of group) assert.equal(new Set(rs.flatMap((r) => r.asks.filter((x) => x.author === a).map((x) => x.mood.key))).size, CHALLENGE_MOODS.length, `${group.length}社: ${a} にすべての空気が当たる`);
    for (const r of rs) assert.equal(new Set(r.asks.map((x) => x.mood.key)).size, group.length, `${group.length}社: 1回の中で空気は重ならない`);
  }
  // 空気に「バカゲー」がある（12/27 に運営者が決めた）。型と短い題名・越えない線を書く
  const baka = CHALLENGE_MOODS.find((m) => m.key === "bakage");
  assert.equal(baka?.label, "バカゲー");
  // 空気に「わざと難しい」がある（12/27 に運営者が決めた）。序盤を易しくしないことを解決策に書かせる
  const hard = CHALLENGE_MOODS.find((m) => m.key === "hard");
  assert.equal(hard?.label, "わざと難しい");
  for (const w of ["操作そのものが難しい", "失敗の崩れ方が毎回違って笑え", "連続成功・記録が伸びる", "序盤も易しくしない", "上達の手がかり", "運だけで理不尽に難しい作りにはしない"]) assert.ok(hard!.how.includes(w), w);
  for (const w of ["好き放題できる立場", "やってはいけないことを我慢する・ついやってしまう", "取られる側・使われる側が主人公", "結果のスケールが段々ばかになる", "結末をたくさん用意", "物理で大暴れ", "題名は短く", "血やけがの描写・差別・性的なものはしない", "作品名・キャラクターは出さない"]) assert.ok(baka!.how.includes(w), w);
});

test("挑戦枠: 空気に「ありえない前提」がある（作品名・キャラクターは出さない）。「広がる」の在庫づくりでも頼む", () => {
  const m = CHALLENGE_MOODS.find((x) => x.key === "absurd")!;
  assert.equal(m.label, "ありえない前提");
  assert.match(m.how, /見た目と手ざわりは本物らしく、本気で作る/);
  assert.match(m.how, /作品名・キャラクターは出さない/);
  assert.match(challengeText(m), /空気「ありえない前提」/);
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(loop, /const ch = challengeWanted\(opts, firstAim, allowed\) \? challengeOf\(authors, challengeRounds\(\)\)/);
  assert.match(loop, /const challengeAsk = ch \? ch\.asks\.map/);
  // 採点の候補一覧（選考のルーティンにも渡る）に、空気を書く
  assert.match(loop, /・挑戦枠の空気: \$\{challengeLabel\(c\.idea\.challenge\)/);
});

test("選考のルーティン: 在庫の空きであふれた良い案は、遠慮せず全部推しに出す（12/27 に運営者が決めた）", () => {
  const sel = readFileSync(new URL("../src/lib/selectRoutine.ts", import.meta.url), "utf8");
  assert.match(sel, /picks に入らなかったが、作る価値があると見た案は、3社の点で選ばれた案（\$\{ctx\.kept\.join\("・"\)\}）も含めて、遠慮せず全部 oshi に入れる（数の上限なし。picks の件数は在庫の空きで決まるだけなので、あふれた良い案を捨てない/);
  assert.match(sel, /挑戦枠の案（空気の付いた案）は、尖っていて点が割れやすいので、作る価値があれば特に oshi に入れる/);
});

test("挑戦枠: 回数は、挑戦枠を頼んだ回を数える（案が出なかった回も数える。PR #398 の ai-review の指摘）", () => {
  db().prepare("DELETE FROM events WHERE kind LIKE 'idea-challenge%'").run();
  assert.equal(challengeRounds(), 0);
  logEvent(null, "system", "idea-challenge-ask", "挑戦枠: 1回目");
  logEvent(null, "system", "idea-challenge", "挑戦枠: 選んだ・選ばなかったの記録は数えない");
  logEvent(null, "system", "idea-challenge-ask", "挑戦枠: 2回目");
  assert.equal(challengeRounds(), 2);
  db().prepare("DELETE FROM events WHERE kind LIKE 'idea-challenge%'").run();
});

test("挑戦枠: 頼みには空気と越えない線を書く", () => {
  const t = challengeText(CHALLENGE_MOODS.find((m) => m.key === "gross")!);
  assert.match(t, /空気「下品」（うんち・おなら/);
  assert.match(t, /無難にまとめず/);
  assert.match(t, /性的なネタはしない/);
  assert.match(t, /事件・事故・災害・病気・死を笑いにしない/);
});

test("挑戦枠: 選ぶのは、挑戦枠の「広がる」の案で、作者ではない会社のAIが8点以上を付けたものだけ。点の高い順に、作れるものを選ぶ", () => {
  const x = (name: string, challenge: boolean, top: number | null, avg = 6, aim = "spread") => ({ name, challenge, top, avg, aim });
  const list = [x("ふだん", false, 10), x("7点", true, 7), x("8点", true, 8, 5), x("9点", true, 9, 4), x("役に立つ", true, 10, 6, "useful")];
  assert.equal(pickChallenge(list, () => true)?.name, "9点");
  assert.equal(pickChallenge(list, (c) => c.name !== "9点")?.name, "8点", "作れない案は飛ばす");
  assert.equal(pickChallenge([x("7点", true, 7), x("点なし", true, null)], () => true), null);
});

test("挑戦枠: 頼んだ回の案にだけ、コードが空気の印を付ける（AIが書いた印は使わない）", async () => {
  const keep = { fetch: globalThis.fetch, key: process.env.OPENAI_API_KEY };
  process.env.OPENAI_API_KEY = "test";
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む", challenge: "black" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(init?.body));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const mats = { viral: [], wants: [], forms: [] };
    const mood = CHALLENGE_MOODS.find((m) => m.key === "silly")!;
    const got = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats, [], mood);
    assert.equal(got[0].challenge, "silly");
    assert.match(sent[0], /この回は挑戦枠: 「広がる」の案を1件だけ、空気「くだらない」/);
    const plain = await askIdeas("", 1, "gpt-6.2-sol", [], false, ["spread"], false, undefined, undefined, [], mats);
    assert.equal(plain[0].challenge, undefined);
    assert.doesNotMatch(sent.at(-1)!, /挑戦枠/);
  } finally {
    globalThis.fetch = keep.fetch;
    if (keep.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep.key;
  }
});

test("挑戦枠: 「広がる」の在庫づくりを実際に通すと、挑戦枠の頼みが届く（前は在庫づくりで一度も頼まれていなかった。PR #562 の ai-review の指摘）", async () => {
  const s = getSettings();
  const keep = { fetch: globalThis.fetch, openai: process.env.OPENAI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY, gemini: process.env.GEMINI_API_KEY, google: process.env.GOOGLE_API_KEY };
  // 社は1つ（OpenAI）だけにする。挑戦枠の頼みは、その社に空気を付けて1件届く
  process.env.OPENAI_API_KEY = "test";
  delete process.env.ANTHROPIC_API_KEY; delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_API_KEY;
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["events", "approvals", "projects", "select_jobs"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
  const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  saveSettings({ spreadStock: 3, spreadPerDay: 2, killSwitch: false, dailyEnabled: true, dailyHour: 9, lastDailyRun: localToday() });
  const sent: string[] = [];
  const ideas = [{ title: "x", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, aim: "spread", kind: "tool", genre: "g", deep: "作り込む" }];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ id: "r", object: "response", status: "completed", model: "gpt-6.2-sol", output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({ ideas }), annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await runSpreadStock(Date.parse(`${jstToday()}T10:00:00+09:00`));
    const asks = db().prepare("SELECT message FROM events WHERE kind = 'idea-challenge-ask'").pluck().all() as string[];
    assert.equal(asks.length, 1, "在庫づくりの1回で、挑戦枠を1回頼む");
    assert.match(asks[0], /GPT-6\.2 Solに空気「/);
    assert.ok(sent.some((b) => /この回は挑戦枠: 「広がる」の案を1件だけ、空気「/.test(b)), "AI への頼みに、挑戦枠の文が入る");
  } finally {
    globalThis.fetch = keep.fetch;
    for (const [k, v] of [["OPENAI_API_KEY", keep.openai], ["ANTHROPIC_API_KEY", keep.anthropic], ["GEMINI_API_KEY", keep.gemini], ["GOOGLE_API_KEY", keep.google]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saveSettings({ spreadStock: s.spreadStock, spreadPerDay: s.spreadPerDay, killSwitch: s.killSwitch, dailyEnabled: s.dailyEnabled, dailyHour: s.dailyHour, lastDailyRun: s.lastDailyRun });
  }
});

test("挑戦枠を頼む条件: 毎日・在庫づくり（ねらいが「広がる」）では頼み、テーマ・ジャンル・仕組み・ほかのねらい・じっくりだけを選んだ回では頼まない（PR #562 の「あとで直す」）", () => {
  const all = ["spread", "useful", "return", "demand"] as const;
  assert.equal(challengeWanted({ challenge: true }, undefined, all), true, "毎日のアイデア出し");
  assert.equal(challengeWanted({ challenge: true, aim: "spread" }, undefined, all), true, "「広がる」の在庫づくり");
  assert.equal(challengeWanted({ challenge: true, aim: "spread" }, "spread", all), true);
  assert.equal(challengeWanted({}, undefined, all), false, "挑戦枠を使わない入口（手で出す・シリーズだけ）");
  assert.equal(challengeWanted({ challenge: true, theme: "冬" }, undefined, all), false);
  assert.equal(challengeWanted({ challenge: true, genre: "クイズ" }, undefined, all), false);
  assert.equal(challengeWanted({ challenge: true, mechanism: "ai" }, undefined, all), false);
  assert.equal(challengeWanted({ challenge: true, aim: "useful" }, undefined, all), false);
  assert.equal(challengeWanted({ challenge: true, deepOnly: true }, undefined, all), false);
  assert.equal(challengeWanted({ challenge: true }, "useful", all), false, "朝会が「広がる」以外に絞った回");
  assert.equal(challengeWanted({ challenge: true }, undefined, ["useful"]), false, "「広がる」を作れない回");
});

test("挑戦枠: 3社のキーがあると、在庫づくりの1回で、3社それぞれに別の空気で頼みが届く（頼んだ回の印は1件。PR #562 の「あとで直す」）", async () => {
  const s = getSettings();
  const keys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] as const;
  const keep = { fetch: globalThis.fetch, env: Object.fromEntries(keys.map((k) => [k, process.env[k]])) };
  for (const k of keys) process.env[k] = "test";
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["events", "approvals", "projects", "select_jobs"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
  const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  saveSettings({ spreadStock: 3, spreadPerDay: 2, killSwitch: false, dailyEnabled: true, dailyHour: 9, lastDailyRun: localToday() });
  const sent: { host: string; body: string }[] = [];
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u);
    const body = typeof init?.body === "string" ? init.body : u instanceof Request ? await u.clone().text() : "";
    sent.push({ host: new URL(url).hostname, body });
    // 中身は読めない返事でよい（ここでは、頼みが届いたかだけを見る。読めない返事は、その社の失敗として記録される）
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await runSpreadStock(Date.parse(`${jstToday()}T10:00:00+09:00`));
    assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE kind = 'idea-challenge-ask'").pluck().get(), 1);
    const moodOf = (b: string) => b.match(/この回は挑戦枠: 「広がる」の案を1件だけ、空気「([^」]+)」/)?.[1] ?? null;
    const byHost = new Map<string, string>();
    for (const x of sent) { const m = moodOf(x.body); if (m) byHost.set(x.host, m); }
    assert.equal(byHost.size, 3, `3社に届く（届いた先: ${[...byHost.keys()].join("・")}）`);
    assert.equal(new Set(byHost.values()).size, 3, "空気は社ごとに別");
  } finally {
    globalThis.fetch = keep.fetch;
    for (const k of keys) { const v = keep.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saveSettings({ spreadStock: s.spreadStock, spreadPerDay: s.spreadPerDay, killSwitch: s.killSwitch, dailyEnabled: s.dailyEnabled, dailyHour: s.dailyHour, lastDailyRun: s.lastDailyRun });
  }
});
