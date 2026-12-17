import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { hotIdeaHint, hotProjects, hotText } from "../src/lib/hot";
import { jstDay } from "../src/lib/sns";

// 当たりの兆し（運営者が決めた）: 昨日、普段より訪問か利用が跳ねた案件に、翌朝の計画を集中させる

const D = 86_400_000;
const day = (back: number) => jstDay(new Date(Date.now() - back * D));
const live = (title: string, publishedDaysAgo = 30) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, published_at, public_slug) VALUES (?, '料理をする人', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', datetime('now', ?), ?)")
    .run(title, `-${publishedDaysAgo} days`, `hot-${title}-${Math.random().toString(36).slice(2, 8)}`).lastInsertRowid);
const metric = (id: number, back: number, visits: number, signups = 0) =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, ?, ?, 'real')").run(id, day(back), visits, signups);
const reset = () => db().exec("UPDATE projects SET stage = 'killed' WHERE stage = 'live'; DELETE FROM events WHERE kind = 'hot-project'");

test("当たりの兆し: 昨日の訪問が下限（10人）以上で普段の3倍以上の案件だけ。利用でも見る。普段は公開していた日で割り、3日に満たない案件は見ない", () => {
  reset();
  const jump = live("跳ねた");
  for (let b = 2; b <= 8; b++) metric(jump, b, 3);
  metric(jump, 1, 12); // 普段3人 → 12人（4倍）
  const steady = live("いつもどおり");
  for (let b = 2; b <= 8; b++) metric(steady, b, 8);
  metric(steady, 1, 20); // 2.5倍なので見ない
  const few = live("少ない");
  metric(few, 1, 9); // 普段0人でも、下限に届かないので見ない
  const uses = live("利用が跳ねた");
  for (let b = 2; b <= 8; b++) metric(uses, b, 5, 0);
  metric(uses, 1, 6, 4); // 訪問は普通だが、利用が普段0 → 4人
  const fresh = live("公開したばかり", 2);
  metric(fresh, 1, 30); // 普段に数える日が足りないので見ない
  const hot = hotProjects();
  assert.deepEqual(hot.map((h) => h.id), [jump, uses]);
  assert.equal(hot[0].baseVisits, 3);
  assert.match(hot[0].why, /昨日 訪問12人（普段は1日3人）/);
  assert.match(hot[1].why, /利用・登録4人/);
  assert.match(hotText(hot), /当たりの兆し[^]*跳ねた[^]*利用が跳ねた/);
  assert.match(hotText([]), /なし/);
});

test("当たりの兆し: 公開して数日の案件は、公開した日の翌日からを普段として割る", () => {
  reset();
  const p = live("公開5日目", 5);
  // 公開した日の翌日から昨日の前日までの3日に、1日2人ずつ
  for (const b of [2, 3, 4]) metric(p, b, 2);
  metric(p, 1, 10);
  const [h] = hotProjects();
  assert.deepEqual([h?.id, h?.baseVisits], [p, 2]);
});

test("朝会: 当たりの兆しがあれば、AIが休むと書かなくても新しい案件づくりを休み、材料と記録に残す。次のアイデア出しに派生の候補として渡す", async () => {
  reset();
  const { createPlan, planPausesNew } = await import("../src/lib/plan");
  db().exec("DELETE FROM daily_plans");
  const p = live("朝会で跳ねた");
  for (let b = 2; b <= 8; b++) metric(p, b, 2);
  metric(p, 1, 15);
  let planUser = "";
  let planSystem = "";
  const ask = async <T,>(o: { purpose: string; system: string; user: string; validate: (v: unknown) => v is T }): Promise<T> => {
    let v: unknown;
    if (o.purpose === "毎日の計画") {
      planUser = o.user;
      planSystem = o.system;
      v = { bottleneck: "reach", evidence: "e", certainty: "low", review: "r", focus: "f", goals: [], pause_new: false, pause_reason: "", idea_note: "", research: null, tasks: [] };
    } else if (o.purpose === "朝会（意見）") v = { opinion: "意見" };
    else if (o.purpose === "投稿の切り口の分類") v = { types: [] };
    else throw new Error(`想定していない呼び出し: ${o.purpose}`);
    assert.ok(o.validate(v), o.purpose);
    return v as T;
  };
  const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => (process.env[k] = "test-dummy"));
  try {
    await createPlan({ force: true, ask: ask as never, weather: async () => [] });
  } finally {
    keys.forEach((k, i) => (before[i] === undefined ? delete process.env[k] : (process.env[k] = before[i])));
  }
  assert.match(planUser, /当たりの兆し[^]*朝会で跳ねた: 昨日 訪問15人/);
  assert.match(planSystem, /当たりの兆し: 材料の「当たりの兆し」/);
  assert.match(planPausesNew() ?? "", /当たりの兆し[^]*新しい案件づくりを休み/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'hot-project' AND project_id = ?").get(p) as { n: number }).n, 1);
  assert.match(hotIdeaHint(), /派生を考えてよい[^]*朝会で跳ねた（対象: 料理をする人）/);
});

test("当たりの兆し: 朝会のAIが失敗しても、見つけた案件は記録する。計画を作り直しても同じ日・同じ案件は1件だけ", async () => {
  reset();
  const { createPlan } = await import("../src/lib/plan");
  db().exec("DELETE FROM daily_plans");
  const p = live("朝会が失敗");
  for (let b = 2; b <= 8; b++) metric(p, b, 2);
  metric(p, 1, 15);
  const fail = (async (o: { purpose: string; validate: (v: unknown) => boolean }) => {
    if (o.purpose === "投稿の切り口の分類") return { types: [] };
    if (o.purpose === "朝会（意見）") return { opinion: "意見" };
    throw new Error("予算の上限");
  }) as never;
  await assert.rejects(createPlan({ force: true, ask: fail, weather: async () => [] }), /予算の上限/);
  await assert.rejects(createPlan({ force: true, ask: fail, weather: async () => [] }), /予算の上限/);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'hot-project' AND project_id = ?").get(p) as { n: number }).n, 1);
  assert.match(hotIdeaHint(), /朝会が失敗/);
});

test("当たりの兆し: 跳ねた案件がなければ、休むかどうかはAIの判断のまま。アイデア出しにも何も足さない", () => {
  reset();
  const p = live("ふつう");
  for (let b = 1; b <= 8; b++) metric(p, b, 4);
  assert.deepEqual(hotProjects(), []);
  assert.equal(hotIdeaHint(), "");
});

test("当たりの兆し: 流入元の記録がそろう案件は、公開サイトの中（ほかの作品からの回遊）を除いて数える。昨日の半分以上が公開サイトの中なら兆しにせず、材料に1行添える（提案箱 #237）", async () => {
  reset();
  const { hotScan } = await import("../src/lib/hot");
  const channel = (id: number, back: number, ch: string, visitors: number, conv = 0) =>
    db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, ?, '', ?, ?)").run(id, day(back), ch, visitors, conv);
  const make = (title: string, y: [string, number][]) => {
    const id = live(title);
    for (let b = 2; b <= 8; b++) { metric(id, b, 2); channel(id, b, "x", 2); }
    metric(id, 1, y.reduce((n, [, v]) => n + v, 0));
    for (const [ch, v] of y) channel(id, 1, ch, v);
    return id;
  };
  const roam = make("回遊で増えた", [["site", 30], ["x", 2]]);
  const real = make("Xで増えた", [["x", 30]]);
  const { hot, roaming } = hotScan();
  assert.deepEqual(hot.map((h) => h.id), [real]);
  assert.deepEqual(roaming, [{ id: roam, title: "回遊で増えた", site: 30, total: 32 }]);
  assert.match(hotText(hot, roaming), new RegExp(`ほかの作品からの回遊で増えた（兆しには数えない）: #${roam} 公開サイトの中30人／全体32人`));
  assert.match(hotText([], roaming), /なし\nほかの作品からの回遊で増えた/);

  // 公開サイトの中が半分に満たなければ、それを除いた人数で見て、why に添える
  reset();
  const mixed = make("少し回遊", [["site", 5], ["x", 20]]);
  const [h] = hotProjects();
  assert.equal(h?.id, mixed);
  assert.match(h.why, /訪問20人（普段は1日2人。うち公開サイトの中5人は除いた）/);

  // 普段の記録だけが欠けても、昨日の記録で半分以上が公開サイトの中と分かれば兆しにしない（PR #460 のレビューの指摘）
  reset();
  const gap = live("普段の記録が欠ける");
  for (let b = 2; b <= 8; b++) metric(gap, b, 2);
  metric(gap, 1, 32);
  channel(gap, 1, "site", 30);
  channel(gap, 1, "x", 2);
  const g = hotScan();
  assert.deepEqual(g.hot, []);
  assert.deepEqual(g.roaming, [{ id: gap, title: "普段の記録が欠ける", site: 30, total: 32 }]);

  // 普段の記録が欠け、昨日の回遊が半分に満たなければ、伸びは metrics で比べる
  reset();
  const gap2 = live("普段の記録が欠けるが回遊は少ない");
  for (let b = 2; b <= 8; b++) metric(gap2, b, 2);
  metric(gap2, 1, 32);
  channel(gap2, 1, "site", 2);
  channel(gap2, 1, "x", 30);
  const [g2] = hotProjects();
  assert.equal(g2?.id, gap2);
  assert.match(g2.why, /訪問32人（普段は1日2人）/);

  // 昨日の流入元の記録がなければ、回遊の割合は分からないので、今までどおり metrics で数える
  reset();
  const noY = live("昨日の記録がない");
  for (let b = 2; b <= 8; b++) { metric(noY, b, 2); channel(noY, b, "x", 2); }
  metric(noY, 1, 32);
  const n = hotScan();
  assert.deepEqual(n.hot.map((x) => x.id), [noY]);
  assert.deepEqual(n.roaming, []);

  // 昨日の訪問が0人で登録だけが跳ね、昨日の流入元の記録がなければ、metrics の登録で比べる（PR #460 のレビューの指摘）
  reset();
  const convOnly = live("昨日は登録だけ");
  for (let b = 2; b <= 8; b++) { metric(convOnly, b, 2); channel(convOnly, b, "x", 2); }
  metric(convOnly, 1, 0, 4);
  const co = hotScan();
  assert.deepEqual(co.hot.map((x) => x.id), [convOnly]);
  assert.match(co.hot[0].why, /利用・登録4人（普段は1日0人）/);

  // 普段に登録だけの日（訪問0人）があって流入元の記録がなければ、欠けとして metrics で比べる。昨日の登録が普段並みなら兆しにしない（PR #460 のレビューの指摘）
  reset();
  const baseConv = live("普段は登録だけ");
  for (let b = 2; b <= 8; b++) metric(baseConv, b, 0, 4);
  metric(baseConv, 1, 1, 4);
  channel(baseConv, 1, "x", 1, 4);
  const bc = hotScan();
  assert.deepEqual(bc.hot, []);
  assert.deepEqual(bc.roaming, []);
});
