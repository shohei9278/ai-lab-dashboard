import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { DAY_TOP_MIN_VISITS, dayActuals, dayTopProject, dayTopText, plainNumbersText } from "../src/lib/plan";
import { jstDay } from "../src/lib/sns";

// 1日の訪問の大半が1つの作品から来たときは、合計に内訳を添える（提案箱 #232。12/14 に運営者が決めた）
// 運営者の企画も合計から外さない（作って磨いたのは AI で、朝会がどこに力を入れるかを決めるのに要る）

const add = (title: string, ideaModel: string | null = null, demo = 0) => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, idea_model, demo) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?, ?)",
).run(title, ideaModel, demo).lastInsertRowid);
const metrics = (id: number, day: string, visits: number, source = "real") =>
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, 0, 0, 0, ?, 1)").run(id, day, visits, source);

test("1つの作品が訪問の半分以上なら内訳を出す。運営者の企画も合計に入れ、印を付ける", () => {
  const day = "2026-10-01";
  const owner = add("三塁手30人連続アウト ― 打球をさばけ", "owner");
  const ai = add("ほかの遊び");
  metrics(owner, day, 1074);
  metrics(ai, day, 75);
  assert.equal(dayActuals(day).visits, 1149);
  assert.deepEqual(dayTopProject(day), { id: owner, title: "三塁手30人連続アウト", visits: 1074, owner: true });
  assert.equal(dayTopText(day), `（訪問のうち #${owner}「三塁手30人連続アウト」1074人・運営者の企画）`);
});

test("内訳を出さない日: 合計が少ない・どの作品も半分に届かない。デモと仮の数字は数えない", () => {
  const small = "2026-10-02";
  const a = add("a");
  metrics(a, small, DAY_TOP_MIN_VISITS - 1);
  assert.equal(dayTopProject(small), null);
  const spread = "2026-10-03";
  const b = add("b");
  const c = add("c");
  const d = add("d");
  metrics(b, spread, 15);
  metrics(c, spread, 15);
  metrics(d, spread, 14);
  assert.equal(dayTopText(spread), "");
  // デモ・仮の数字は、合計にも内訳にも入れない
  const fake = "2026-10-04";
  const e = add("e");
  metrics(e, fake, 30);
  metrics(add("demo", null, 1), fake, 500);
  metrics(add("sim"), fake, 500, "simulated");
  assert.equal(dayTopProject(fake)?.id, e);
  assert.equal(dayTopProject(fake)?.owner, false);
});

test("普通の投稿の材料の直近7日に、内訳が入る", () => {
  const now = Date.now();
  const yesterday = jstDay(new Date(now - 86_400_000));
  const p = add("昨日の当たり");
  metrics(p, yesterday, 300);
  assert.match(plainNumbersText(now), new RegExp(`${yesterday.slice(5)} 訪問\\d+人・登録/利用\\d+人（訪問のうち #${p}「昨日の当たり」300人）`));
});
