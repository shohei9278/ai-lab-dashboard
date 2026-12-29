import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { checkLook, HERO_GAP, HERO_MIN, lookGaps, parseLook, type Look, type LookDeps } from "../src/lib/lookCheck";
import { LOOK_SCORES } from "../src/lib/lookScores";
import { BIG_THING_RULE, FORM_NAME_DESIGN, FORM_NAME_SCORE, getProject, MOMENT_TEXT_CHECK, SHARE_VOICE_IDEA, SHARE_VOICE_SCORE, SPOT_DESIGN, SPOT_SCORE } from "../src/lib/loop";

// 遊びの形の名前（スロット・ガチャなど）だけを借りた案を見る（12/12 に運営者が決めた。#97 はレバーを引くたびに文が1枚出るだけだった）

test("採点: 形の名前を名乗る案は、その形ならではの気持ちよさが遊びにあるかを見て、名前だけなら減点する", () => {
  assert.match(FORM_NAME_SCORE, /スロット・ガチャ・くじ・診断・育成など、遊びの形の名前を名乗る案/);
  assert.match(FORM_NAME_SCORE, /スロットなら回っている間の期待・止まる瞬間・揃うか揃わないか/);
  assert.match(FORM_NAME_SCORE, /ボタンを押すたびに文や結果が1つ出るだけなら減点する$/);
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  // 「広がる」の物差しの、言い換えの減点のすぐ後に入っている
  assert.match(src, /別の言い回しに書き換えて並べるだけ。12\/12 に運営者が決めた）\n- \$\{FORM_NAME_SCORE\}\n/);
});

test("設計書: 形を名乗るなら、その形の気持ちよさを売りの瞬間に入れさせる", () => {
  assert.match(FORM_NAME_DESIGN, /売りの瞬間（moment）に入れる。ボタンを押すと文が1つ出るだけにしない$/);
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  const rule = src.slice(src.indexOf("const momentRule = () =>"), src.indexOf("export const REF_DESIGN_NOTE"));
  assert.match(rule, /\$\{FORM_NAME_DESIGN\}\n(\$\{SPOT_DESIGN\}\n)?使えるライブラリ/);
});

test("設計書: 文や数字が売りなら、その出し方を確かめに入れ、大きく置いたものは売りでなくても見た目に手をかける（文を大きくさせない）", () => {
  assert.match(MOMENT_TEXT_CHECK, /場面のどこに・どの順番で・どの間で出るかを、checks の1つ以上にする（文を大きくする必要はない/);
  assert.match(BIG_THING_RULE, /売りでなくても見た目に手をかける（平らな図形・線だけの絵のままにしない/);
  assert.match(BIG_THING_RULE, /文が売りでも、大きく置いた絵を簡単にする理由にしない$/);
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  const rule = src.slice(src.indexOf("const momentRule = () =>"), src.indexOf("export const REF_DESIGN_NOTE"));
  assert.match(rule, /見えるもので書く）。\$\{MOMENT_TEXT_CHECK\}\n\$\{BIG_THING_RULE\}\n/);
  assert.match(rule, /文・当たった驚き・データだけが売りで、立体や物理が売りの瞬間に要らないなら、使わずにその分を中身にかける（文と見た目の両方を売りにしてもよい。そのときは、見た目に要る作り方を、文を理由に下げない）/);
});

test("見た目の確かめ: いちばん大きく見えるものの作り込みを聞き、線だけ・平らな図形（1以下）なら直す", async () => {
  const S = Object.fromEntries(Object.keys(LOOK_SCORES).map((k) => [k, 2])) as Look["scores"];
  const ans = (hero?: unknown) => JSON.stringify({ ...S, ...(hero !== undefined ? { hero } : {}) });
  assert.equal(parseLook(ans(1), 0)?.hero, 1);
  assert.equal(parseLook(ans(null), 0)?.hero, null);
  assert.equal(parseLook(ans(), 0)?.hero, undefined, "答えになければ分からないとして扱う");
  for (const bad of [4, -1, 2.5, "1"]) assert.equal(parseLook(ans(bad), 0)?.hero, null, `${String(bad)}: 分からないとして、ほかの答えは使う`);
  assert.equal(HERO_MIN, 2);
  assert.deepEqual(lookGaps({ scores: S, checks: [], hero: 1 }), [HERO_GAP]);
  assert.deepEqual(lookGaps({ scores: S, checks: [], hero: 0 }), [HERO_GAP]);
  assert.deepEqual(lookGaps({ scores: S, checks: [], hero: 2 }), []);
  assert.deepEqual(lookGaps({ scores: S, checks: [], hero: null }), []);
  assert.deepEqual(lookGaps({ scores: S, checks: [] }), []);
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    const lp = JSON.stringify({ headline: "h", subheadline: "s", pains: [], features: [], cta: "c", tool: { html: "<p>x</p>", shareText: "x" } });
    const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version) VALUES ('傘', 't', 'p', '傘の一生', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, 1)").run(lp).lastInsertRowid);
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, ?)").run(id, lp);
    let sys = "";
    const gaps = await checkLook(getProject(id)!, 1, { images: async () => [Buffer.from([0xff, 0xd8])], refs: async () => ({ kind: "level" as const, images: [] }), call: (async (o: { system: string }) => { sys = o.system; return ans(1); }) as unknown as LookDeps["call"] });
    assert.deepEqual(gaps, [HERO_GAP]);
    assert.match(sys, /hero: 遊んでいる途中のコマで、背景・空・地面を除いて、画面の中でいちばん大きく見えるもの（主役かどうかは問わず、見かけの大きさで選ぶ。途中で大きく出る景品・道具なども含む）の作り込み/);
    assert.match(BIG_THING_RULE, /開いてすぐの画面と、遊んでいる途中の両方で、大きく見えるもの/);
    assert.match(sys, /"hero":1,"medium":"3d","style":"real"\}$/); // 表現と作風も答えさせる（12/27）
    const msg = (db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC LIMIT 1").get(id) as { message: string }).message;
    assert.match(msg, /いちばん大きく見えるものの作り込み 1\/3。足りない所があります/);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep;
  }
});

test("見抜く・選ぶ遊び: 採点で迷う所があるかを見て、一目で分かれば減点し、設計書では正解と不正解をそろえて確かめに入れる（12/13 に運営者が決めた。#98）", () => {
  assert.match(SPOT_SCORE, /正解が一目で分からず、迷う所があるかを見る/);
  // 一目で分かる・全部押すだけで済む、のどちらか1つでも減点（PR #409 の ai-review の指摘）
  assert.match(SPOT_SCORE, /答えが見た目・長さ・言い回しの調子だけで一目で分かるなら減点する。/);
  assert.match(SPOT_SCORE, /全部押す・全部選ぶだけで済む作り（不正解を選んでも損がなく、全部選べば見抜かずに済む）も減点する$/);
  assert.match(SPOT_DESIGN, /正解と不正解を、見た目・長さ・言い回しの調子で見分けられないようにそろえる/);
  assert.match(SPOT_DESIGN, /そろっているかを、checks の1つにする$/);
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.match(src, /- \$\{FORM_NAME_SCORE\}\n- \$\{SPOT_SCORE\}\n/);
  const rule = src.slice(src.indexOf("const momentRule = () =>"), src.indexOf("export const REF_DESIGN_NOTE"));
  assert.match(rule, /\$\{FORM_NAME_DESIGN\}\n\$\{SPOT_DESIGN\}\n使えるライブラリ/);
});

test("「広がる」: 結果・オチは、遊んだ人や紹介する人が一言でツッコめる・言い表せるかを、案出しと採点の「人に見せたくなる」に足す（12/29 に運営者が決めた。新しい物差しは増やさない）", () => {
  assert.match(SHARE_VOICE_IDEA, /^結果・オチは、遊んだ人や紹介する人が一言でツッコめる・言い表せるものにする/);
  assert.match(SHARE_VOICE_SCORE, /^遊んだ人や紹介する人が、一言でツッコめる・言い表せるか/);
  const src = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  // 案出し: 「人に見せたくなる結果・オチ」を決める文のすぐ後
  assert.match(src, /と「人に見せたくなる結果・オチ」を決め、少なくともどちらか一方を強くする。\$\{SHARE_VOICE_IDEA\}。/);
  // 採点: 「結果やオチを人に見せたくなる」の行の中（行は増やさない）
  assert.match(src, /\n- 結果やオチを人に見せたくなる・誰かに送りたくなるか（人によって結果が違うか）。\$\{SHARE_VOICE_SCORE\}\n/);
});
