import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeLp } from "../lp-site/src/lp/content";
import { buildPrompt, withIllustration } from "../src/lib/illustration";
import { db, saveSettings } from "../src/lib/db";
import { getProject } from "../src/lib/loop";

const base = { headline: "見出し", subheadline: "補足", pains: ["悩み"], features: [{ title: "特徴", body: "説明" }], cta: "使う", faq: [], design: { theme: "warm" } };

test("紹介イラスト: 選んだ画風を残し、知らない画風や prototype の名前は落とす", () => {
  assert.equal(normalizeLp({ ...base, illustrationStyle: "photo" }).illustrationStyle, "photo");
  assert.equal(normalizeLp({ ...base, illustrationStyle: "oil" }).illustrationStyle, undefined);
  assert.equal(normalizeLp({ ...base, illustrationStyle: "toString" }).illustrationStyle, undefined);
  assert.equal(normalizeLp(base).illustrationStyle, undefined);
});

test("紹介イラスト: 選んだ画風の描き方と、崩れやすいものを描かない決まりと、小さく見せる構図を渡す", () => {
  const lp = normalizeLp({ ...base, illustrationStyle: "photo", illustrationPrompt: "A single steaming bowl of ramen on a wooden counter." });
  const prompt = buildPrompt(lp, "くもりメガネ");
  assert.ok(prompt.startsWith("A single steaming bowl of ramen"));
  assert.match(prompt, /photographic still life/);
  assert.doesNotMatch(prompt, /flat vector/);
  assert.match(prompt, /no hands, no people, no faces/);
  assert.match(prompt, /no screens or monitors of any kind/);
  assert.match(prompt, /small thumbnail/);
});

test("紹介イラスト: 画風のない古いLPは、平らなイラストで描く", () => {
  const prompt = buildPrompt(normalizeLp({ ...base, illustrationPrompt: "A calm scene." }), "t");
  assert.match(prompt, /flat vector illustration/);
  assert.match(prompt, /no hands/);
});

test("紹介イラスト: やわらかい立体は、写真ではなく作った立体のイラストとして描かせる", () => {
  const prompt = buildPrompt(normalizeLp({ ...base, illustrationStyle: "soft3d", illustrationPrompt: "A small cup of matcha on a tray." }), "t");
  assert.match(prompt, /stylized 3D illustration/);
  assert.match(prompt, /not a photograph/);
  assert.doesNotMatch(prompt, /photographic still life/);
});

test("紹介イラスト: 物が2つ以上書かれていても、いちばん大事な物を1つだけ描かせる", () => {
  const prompt = buildPrompt(normalizeLp({ ...base, illustrationStyle: "flat", illustrationPrompt: "A teapot and two cups and a plate of sweets." }), "t");
  assert.match(prompt, /exactly one main object/);
  assert.match(prompt, /first object named in the description/);
  assert.match(prompt, /no laptops/);
});

test("ツールの案件では、自動ではイラストを描かない。手で描くとき（force）と事前登録LPは今までどおり描きに行く（12/4 に運営者が決めた）", async () => {
  const keys = ["OPENAI_API_KEY", "GEMINI_API_KEY"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => { delete process.env[k]; });
  saveSettings({ illustrations: true, budgetAutopilot: false });
  const add = (kind: string) => getProject(Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind) VALUES ('t', 't', 'p', 's', 'h', 'r', 'creating', 'claude', ?)").run(kind).lastInsertRowid))!;
  const lp = normalizeLp(base);
  const calls = () => (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE purpose = 'イラスト作成'").get() as { n: number }).n;
  try {
    const n0 = calls();
    // ツール: 描きに行かない（キーがない、のメモも出ない）
    const tool = add("tool");
    const auto = await withIllustration(tool, lp, 1);
    assert.equal(auto.note, null);
    assert.equal(auto.lp.design?.illustration, undefined);
    // ツールでも、運営者が押したとき（force）は描きに行く（ここではキーがないので、キーがないと返る）
    assert.match((await withIllustration(tool, lp, 1, { force: true })).note ?? "", /キーがない/);
    // 事前登録LPは、今までどおり描きに行く
    assert.match((await withIllustration(add("lp"), lp, 1)).note ?? "", /キーがない/);
    assert.equal(calls(), n0, "描いていないので、費用の記録は増えない");
  } finally {
    keys.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; });
  }
});
