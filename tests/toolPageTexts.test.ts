import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { devRequestText, lpReviewPrompt, prepareLp, startDevUpload, toolPageForReview } from "../src/lib/loop";
import { parseToolPageTexts, TOOL_PAGE_LIMITS, TOOL_PAGE_LISTS, withToolPageTexts } from "../src/lib/toolPage";
import { normalizeLp, type Lp } from "../lp-site/src/lp/content";
import { takePageScript } from "../lp-site/src/lp/htmlDom";

// ツールを作った側（ルーティン・手元の Claude Code）が、紹介ページの文を添える（12/14 に運営者が決めた）
const tag = (v: unknown) => `<script type="application/json" id="lab-page">${typeof v === "string" ? v : JSON.stringify(v)}</script>`;

test("紹介ページの文（lab-page）: ツールの HTML から取り出し、公開するツールからは除く", () => {
  const tool = `<button>割る</button>\n<script>var a = 1;</script>`;
  const r = takePageScript(`${tool}\n${tag({ headline: "割って光る" })}`);
  assert.equal(r.html, `${tool}\n`);
  assert.deepEqual(JSON.parse(r.json!), { headline: "割って光る" });
  assert.deepEqual(takePageScript(tool), { html: tool, json: null });
  assert.match(takePageScript(tool + tag({}) + tag({})).error!, /2つ以上/);
});

test("紹介ページの文: 決まった欄・上限の中の文だけを受け付け、前後の空白は落とす", () => {
  const ok = parseToolPageTexts({
    headline: " 割って光る石 ", shareText: "割ったら金が出た", pains: ["中が気になる"],
    features: [{ title: "割る", body: "たたくと割れる" }], steps: [{ title: "たたく", body: "石を押す" }, { title: "見る", body: "断面を見る" }], faq: [{ q: "無料？", a: "無料です" }],
  });
  assert.deepEqual(ok, {
    headline: "割って光る石", shareText: "割ったら金が出た", pains: ["中が気になる"],
    features: [{ title: "割る", body: "たたくと割れる" }], steps: [{ title: "たたく", body: "石を押す" }, { title: "見る", body: "断面を見る" }], faq: [{ q: "無料？", a: "無料です" }],
  });
  // 何も書いていない {} は受け付ける（取り込みでは、添えなかったときと同じに扱う）
  assert.deepEqual(parseToolPageTexts({}), {});
  // 1つの欄だけでもよい
  assert.deepEqual(parseToolPageTexts({ cta: "割ってみる" }), { cta: "割ってみる" });
  const bad: [unknown, RegExp][] = [
    [[], /\{\} の形/],
    [{ headline: "x", theme: "dark" }, /使えない欄があります: theme/],
    [{ headline: "" }, /headline は、空でない文字/],
    [{ headline: 3 }, /headline は、空でない文字/],
    [{ shareText: "あ".repeat(TOOL_PAGE_LIMITS.shareText + 1) }, /shareText は100文字まで/],
    [{ pains: "気になる" }, /pains は配列/],
    [{ pains: [] }, /pains は1〜5件/],
    [{ pains: ["a", ""] }, /pains: 空でない文字/],
    [{ steps: [{ title: "a", body: "b" }] }, /steps は2〜4件/],
    [{ features: [{ title: "a" }] }, /features: title と body を/],
    [{ features: [{ title: "a", body: "b", icon: "rocket" }] }, /features: icon は clock/],
    [{ features: [{ title: "a", body: "b", emoji: "x" }] }, /features: 使えない欄があります: emoji/],
    [{ faq: [{ q: "a", a: "b", note: "c" }] }, /faq: 使えない欄があります: note/],
    [{ faq: [{ q: "a", a: "あ".repeat(TOOL_PAGE_LISTS.faq.a + 1) }] }, /faq: q は120文字・a は400文字まで/],
  ];
  for (const [v, re] of bad) assert.match(parseToolPageTexts(v) as string, re, JSON.stringify(v));
});

test("紹介ページの文の上限は、公開側の normalizeLp が切らない長さ・件数（黙って切られない）", () => {
  const P = TOOL_PAGE_LISTS;
  const texts = parseToolPageTexts({
    headline: "見".repeat(TOOL_PAGE_LIMITS.headline), subheadline: "一".repeat(TOOL_PAGE_LIMITS.subheadline), cta: "押".repeat(TOOL_PAGE_LIMITS.cta), shareText: "共".repeat(TOOL_PAGE_LIMITS.shareText),
    pains: Array.from({ length: P.pains.max }, () => "困".repeat(P.pains.len)),
    features: Array.from({ length: P.features.max }, () => ({ title: "t".repeat(P.features.title), body: "b".repeat(P.features.body) })),
    steps: Array.from({ length: P.steps.max }, () => ({ title: "t".repeat(P.steps.title), body: "b".repeat(P.steps.body) })),
    faq: Array.from({ length: P.faq.max }, () => ({ q: "q".repeat(P.faq.q), a: "a".repeat(P.faq.a) })),
  });
  assert.equal(typeof texts, "object");
  const t = texts as Exclude<typeof texts, string>;
  const lp = normalizeLp({ headline: "h", subheadline: "s", cta: "c", pains: [], features: [], faq: [], ...t, tool: { html: "<p>x</p>", shareText: t.shareText } });
  assert.deepEqual([lp.headline, lp.subheadline, lp.cta, lp.tool!.shareText], [t.headline, t.subheadline, t.cta, t.shareText]);
  assert.deepEqual([lp.pains, lp.features.map(({ title, body }) => ({ title, body })), lp.steps, lp.faq], [t.pains, t.features, t.steps, t.faq]);
});

test("文のチェックには、シェアの文も渡す（ページに出ない所でも、ツールにない動きを書いていないかを見る。PR #421 の ai-review の指摘）", () => {
  const page = { headline: "h", subheadline: "s", cta: "c", pains: [], features: [], faq: [] } as Lp;
  assert.equal(toolPageForReview(page, "そのまま投稿できる").shareText, "そのまま投稿できる");
  assert.equal("shareText" in toolPageForReview(page), false);
});

test("文のチェックに、ツールを作った側が書いた欄を伝え、動きの説明を画面の文字にないだけで止めないようにする（#101 の第4版。12/14）", () => {
  const P = { kind: "tool", target: "t", solution: "s" } as const;
  const page = { headline: "時速100マイルの打球をさばく", subheadline: "s", cta: "c", pains: [], features: [{ title: "帯", body: "帯は打者が進むほど細くなります" }], faq: [] } as Lp;
  const facts = { text: "押して離すと送球", cut: false };
  const withMaker = lpReviewPrompt(P, page, undefined, facts, ["headline", "features"]).user;
  assert.match(withMaker, /次の欄は、ツールを作った側（ツールのコードを書いた本人）が書いた文: headline（見出し）・features（できること）/);
  assert.match(withMaker, /ツールの中身にないというだけの理由では指摘しない/);
  // 食い違い・誇大・架空の実績は、今までどおり見る
  assert.match(withMaker, /ツールの中身と食い違うこと[^。]*誇大な約束・架空の実績・実在の人物や作品は、今までどおり指摘する/);
  // AI が書いた文（作った側の欄がない）には付けない
  assert.doesNotMatch(lpReviewPrompt(P, page, undefined, facts).user, /ツールを作った側/);
  assert.doesNotMatch(lpReviewPrompt(P, page, undefined, facts, []).user, /ツールを作った側/);
});

test("紹介ページの文を重ねる: 書いた欄だけ置き換え、見た目と書かなかった欄は AI のまま。特徴のアイコンは同じ順番で引き継ぐ", () => {
  const written: Lp & { shareText?: string } = {
    headline: "AI の見出し", subheadline: "AI の一言", cta: "AI のボタン", pains: ["AI の困りごと"],
    features: [{ title: "AI1", body: "b", icon: "clock" }, { title: "AI2", body: "b", icon: "spark" }], faq: [{ q: "AI", a: "AI" }],
    design: { theme: "trust", layout: "split", font: "gothic", pattern: "none", corners: "round", painStyle: "cards", featureStyle: "cards", order: ["pains", "features", "faq"], badge: "b" } as Lp["design"],
    illustrationPrompt: "A stone", shareText: "AI のシェア",
  };
  const out = withToolPageTexts(written, { headline: "作った側の見出し", shareText: "作った側のシェア", features: [{ title: "割る", body: "たたく" }, { title: "光る", body: "断面" }, { title: "残る", body: "記録" }] });
  assert.equal(out.headline, "作った側の見出し");
  assert.equal(out.shareText, "作った側のシェア");
  assert.deepEqual(out.features, [{ title: "割る", body: "たたく", icon: "clock" }, { title: "光る", body: "断面", icon: "spark" }, { title: "残る", body: "記録" }]);
  assert.deepEqual([out.subheadline, out.cta, out.pains, out.faq, out.design, out.illustrationPrompt], [written.subheadline, written.cta, written.pains, written.faq, written.design, written.illustrationPrompt]);
  // AI が書かなかった欄（使い方の手順）を足したら、公開側の並び順にも入る
  const steps = [{ title: "たたく", body: "押す" }, { title: "見る", body: "断面" }];
  const lp = normalizeLp(withToolPageTexts(written, { steps }));
  assert.deepEqual(lp.steps, steps);
  assert.ok(lp.design!.order.includes("steps"));
});

const addDeep = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_plan, aim) VALUES ('石割り', '学生', '見たい', '割る遊び', 'h', 'r', 'idea', 'claude', 'tool', 1, '手ざわり', 'spread')",
).run().lastInsertRowid);
const pendingDev = (id: number) => db().prepare("SELECT * FROM approvals WHERE project_id = ? AND kind = 'dev' AND status = 'pending'").get(id) as { id: number; payload: string } | undefined;

test("紹介ページの文: 依頼文に書き方を入れ、ツールを入れるときに取り出す。使えない文は理由を返して入れない", async () => {
  const id = addDeep();
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, status, payload) VALUES (?, 'dev', '前', '前', 'revised', ?)").run(id, JSON.stringify({ design: "## 一言で\n割る遊び", instruction: null }));
  await prepareLp(id);
  const a = pendingDev(id)!;
  const text = devRequestText(id, (JSON.parse(a.payload) as { design: string }).design, null);
  // 画面（手元の Claude Code）向けは任意、ルーティン向けは必ず添える（12/16。PR #462 の ai-review の指摘で分けた）
  assert.match(text, /## 紹介ページの文と見た目（任意。添えるのがおすすめ）/);
  assert.match(text, /どの欄も任意/);
  const forRoutine = devRequestText(id, "## 一言で\n割る遊び", null, true);
  assert.match(forRoutine, /## 紹介ページの文と見た目（必ず添える）/);
  assert.match(forRoutine, /必ず書く欄: headline・subheadline・cta・shareText・pains・features・faq・design・illustrationStyle・illustrationPrompt/);
  assert.match(text, /id="lab-page"/);
  assert.match(text, /ツールの画面に出る言葉・ボタンの名前/);
  // 各項目の文字数の上限も書く（断られてから書き直さないように。PR #421 の ai-review の指摘）
  assert.match(text, /steps（使い方の手順[^）]*title 40文字・body 160文字まで）/);
  // 紹介ページの指摘は、ツールのコードではなく lab-page で直すよう伝える
  assert.match(devRequestText(id, "## 一言で\n割る", "1. 紹介ページ: 「そのまま投稿」とあるが、コピーするだけ"), /ツールのコードでは直さない。文の指摘.*は、下の「紹介ページの文と見た目」（lab-page）で/);
  const tool = `<button id="b">割る</button><script>document.getElementById('b').onclick=()=>{}</script>`;
  assert.throws(() => startDevUpload(a.id, tool + tag({ headline: "x", theme: "dark" })), /使えない欄があります: theme/);
  assert.throws(() => startDevUpload(a.id, tool + tag("{")), /紹介ページの文（lab-page）が JSON として読めません/);
  assert.ok(pendingDev(id));
  // 何も書いていない {} は、添えなかったときと同じ（経過に「添えました」と出さない）
  const empty = startDevUpload(a.id, `${tool}\n${tag({})}`);
  assert.doesNotMatch((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'dev-upload' ORDER BY id DESC").get(id) as { message: string }).message, /紹介ページの文/);
  await assert.rejects(empty);
  const b = pendingDev(id)!;
  // 使える文は受け付けて、経過に書いた欄を残す（このあとの紹介ページづくりは AI を呼ぶので、テストでは失敗で終わる）
  const job = startDevUpload(b.id, `${tool}\n${tag({ headline: "割って光る", shareText: "金が出た" })}`);
  assert.match((db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'dev-upload' ORDER BY id DESC").get(id) as { message: string }).message, /紹介ページの文（見出し・シェアの文）も添えました/);
  await assert.rejects(job);
});
