import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { channelDays } from "../src/lib/channels";
import { channelDaysText } from "../src/lib/funnel";
import { jstDay } from "../src/lib/sns";

// 提案箱 #155: 毎日の計画に、昨日と一昨日の流入元の内訳（全案件の合計）を渡す

const posts = new Map([["xpost123", "x"]]);

test("日ごとの流入元: 1日ごとに、その日に最初に来た元で1人と数え、同じ日の利用・登録を数える（版はまたぐ）", () => {
  const views = [
    { day: "2026-12-02", version: 1, visitor_id: "a", source: "xpost123" },
    { day: "2026-12-02", version: 2, visitor_id: "a", referrer: "https://www.google.com/" }, // 同じ日の2回目は数えない
    { day: "2026-12-02", version: 2, visitor_id: "b", referrer: "https://www.google.co.jp/" },
    { day: "2026-12-02", version: 2, visitor_id: "c", referrer: "https://blog.example.com/x?id=1" },
    { day: "2026-12-03", version: 2, visitor_id: "a", referrer: "https://www.google.com/" }, // 別の日は、その日の元で数える
  ];
  const conv = [{ day: "2026-12-02", version: 2, visitor_id: "b" }, { day: "2026-12-03", version: 2, visitor_id: "c" }, { day: "2026-12-02", version: 2, visitor_id: null }];
  const rows = channelDays(views, conv, posts).sort((x, y) => `${x.day}${x.channel}`.localeCompare(`${y.day}${y.channel}`));
  assert.deepEqual(rows, [
    { day: "2026-12-02", channel: "other", host: "blog.example.com", visitors: 1, conv: 0, kinds: [] },
    { day: "2026-12-02", channel: "search", host: "", visitors: 1, conv: 1, kinds: [] },
    { day: "2026-12-02", channel: "x", host: "", visitors: 1, conv: 0, kinds: [] },
    { day: "2026-12-03", channel: "search", host: "", visitors: 1, conv: 0, kinds: [] },
  ]);
});

test("計画の材料: 昨日と一昨日の流入元を全案件で合計し、ほかのサイトは上位3件まで。デモは除き、跳ねた日は書く", () => {
  const now = Date.now();
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const add = (demo: number) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('流入', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', ?)").run(demo).lastInsertRowid);
  const a = add(0);
  const b = add(0);
  const demo = add(1);
  const ins = db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, ?, ?, ?, ?)");
  ins.run(a, day(1), "x", "", 3, 1);
  ins.run(b, day(1), "x", "", 2, 0);
  ins.run(a, day(1), "search", "", 10, 6);
  ins.run(demo, day(1), "index", "", 50, 50);
  for (const [h, n] of [["a.example", 5], ["b.example", 4], ["c.example", 3], ["d.example", 2], ["e.example", 1]] as const) ins.run(b, day(1), "other", h, n, 0);
  const metric = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, ?, 0, 'real')");
  for (let back = 2; back <= 8; back++) metric.run(a, day(back), 2);
  metric.run(a, day(1), 30);
  const text = channelDaysText(now);
  assert.match(text, new RegExp(`昨日（${day(1)}）: X 5人（利用・登録1） / 検索 10人（利用・登録6） / ほかのサイト（a.example） 5人（利用・登録0） / ほかのサイト（b.example） 4人（利用・登録0） / ほかのサイト（c.example） 3人（利用・登録0） / ほかのサイト（そのほか2件） 3人（利用・登録0）`));
  assert.doesNotMatch(text, /公開サイトの一覧/);
  // 一昨日は、案件Aに訪問があるのに流入元の記録がない
  assert.match(text, new RegExp(`一昨日（${day(2)}）: 記録なし（訪問のあった案件1件の流入元の記録がない）`));
  assert.match(text, /昨日の訪問30件は、その前の7日の平均2件の1.5倍を超えた/);
  // 前の7日に流入元の記録がない（訪問はある）ので、差は比べられない
  assert.match(text, /1日平均との差（増えた順）: 比べられる流入元の記録がない（どの流入元で増えたかは特定できない）/);
  db().prepare("DELETE FROM metrics WHERE project_id = ? AND day = ?").run(a, day(1));
  metric.run(a, day(1), 3);
  assert.doesNotMatch(channelDaysText(now), /倍を超えた/);
});

test("計画の材料: 前の7日の流入元ごとの1日平均と昨日との差を、増えた順に出す", () => {
  const now = Date.parse("2026-06-15T03:00:00Z");
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const a = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('差', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const ins = db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, ?, ?, ?, ?)");
  for (let back = 2; back <= 8; back++) ins.run(a, day(back), "x", "", 2, 0);
  ins.run(a, day(1), "x", "", 1, 0);
  ins.run(a, day(1), "search", "", 9, 0);
  ins.run(a, day(1), "other", "blog.example", 4, 0);
  assert.match(channelDaysText(now), /1日平均との差（増えた順）: 検索 昨日9人・平均0人（\+9） \/ ほかのサイト（blog\.example） 昨日4人・平均0人（\+4） \/ X 昨日1人・平均2人（-1）/);
});

test("計画の材料: 前の7日が集計済みで平均0件なら、昨日に訪問があれば増えたと書く。集計されていなければ書かない", () => {
  const now = Date.parse("2026-05-15T03:00:00Z");
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const a = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('零', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const metric = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, ?, 0, 'real')");
  metric.run(a, day(1), 4);
  assert.doesNotMatch(channelDaysText(now), /増えた（|倍を超えた/);
  metric.run(a, day(3), 0);
  db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, 'search', '', 4, 0)").run(a, day(1));
  const text = channelDaysText(now);
  assert.match(text, /昨日の訪問は、その前の7日の平均0件から4件に増えた/);
  assert.match(text, /1日平均との差（増えた順）: 検索 昨日4人・平均0人（\+4）/);
});

test("計画の材料: 訪問のあった案件・日に流入元の記録が欠けていれば、昨日も前の7日も比べない（欠けた分を0人として比べない）", () => {
  const now = Date.parse("2026-04-15T03:00:00Z");
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const add = () => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('欠', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const a = add();
  const metric = db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, ?, ?, 0, 'real')");
  const ins = db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, ?, ?, ?, ?)");
  for (let back = 1; back <= 8; back++) metric.run(a, day(back), 10);
  // 前の7日のうち1日だけ取り込まれている
  ins.run(a, day(1), "search", "", 10, 0);
  ins.run(a, day(5), "search", "", 10, 0);
  const none = /1日平均との差（増えた順）: 比べられる流入元の記録がない（どの流入元で増えたかは特定できない）/;
  assert.match(channelDaysText(now), none);
  for (let back = 2; back <= 8; back++) if (back !== 5) ins.run(a, day(back), "search", "", 10, 0);
  assert.match(channelDaysText(now), /1日平均との差（増えた順）: 検索 昨日10人・平均10人（\+0）/);
  // 昨日、別の案件に訪問があるのに流入元の記録がない
  const b = add();
  metric.run(b, day(1), 5);
  const partial = channelDaysText(now);
  assert.match(partial, none);
  // 昨日の内訳も、案件Aの分だけを全案件の内訳として出さない
  assert.match(partial, new RegExp(`- 昨日（${day(1)}）: 一部未集計（訪問のあった案件のうち1件は流入元の記録がない。以下は記録のある案件だけの合計で、全案件の内訳ではない）: 検索 10人（利用・登録0）\n`));
  assert.match(partial, new RegExp(`- 一昨日（${day(2)}）: 検索 10人（利用・登録0）\n`));
  ins.run(b, day(1), "x", "", 5, 0);
  const full = channelDaysText(now);
  assert.match(full, /1日平均との差（増えた順）: X 昨日5人・平均0人（\+5） \/ 検索 昨日10人・平均10人（\+0）/);
  assert.match(full, new RegExp(`- 昨日（${day(1)}）: X 5人（利用・登録0） / 検索 10人（利用・登録0）\n`));
  assert.doesNotMatch(full, /一部未集計/);
});

test("計画の材料: 比べる欄でも、ほかのサイトのサイト名は上位3件まで。残りは昨日と平均をそれぞれ合算する", () => {
  const now = Date.parse("2026-03-15T03:00:00Z");
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const a = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('外', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const ins = db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv) VALUES (?, ?, ?, ?, ?, ?)");
  for (const [h, n] of [["a.example", 9], ["b.example", 8], ["c.example", 7], ["d.example", 6], ["e.example", 5]] as const) ins.run(a, day(1), "other", h, n, 0);
  ins.run(a, day(3), "other", "e.example", 14, 0);
  const text = channelDaysText(now);
  assert.match(text, /1日平均との差（増えた順）: ほかのサイト（a\.example） 昨日9人・平均0人（\+9） \/ ほかのサイト（そのほか2件） 昨日11人・平均2人（\+9） \/ ほかのサイト（b\.example） 昨日8人・平均0人（\+8） \/ ほかのサイト（c\.example） 昨日7人・平均0人（\+7）/);
  assert.doesNotMatch(text, /d\.example|e\.example/);
});

// 提案箱 #286: 端末の種類（ua_kind）の内訳を、流入元の日ごとの記録に残し、跳ねて利用がほぼ0の流入元に添える
test("日ごとの流入元: 端末の種類の内訳を、多い順に上位3つまで残す（その日に最初に来たときの種類。記録のない訪問は数えない）", () => {
  const views = [
    ...["a", "b", "c", "d"].map((id) => ({ day: "2026-12-22", version: 1, visitor_id: id, source: "index", ua_kind: "linux-chrome" })),
    { day: "2026-12-22", version: 1, visitor_id: "a", source: "index", ua_kind: "ios-safari" }, // 同じ日の2回目は数えない
    { day: "2026-12-22", version: 1, visitor_id: "e", source: "index", ua_kind: "ios-safari" },
    { day: "2026-12-22", version: 1, visitor_id: "f", source: "index", ua_kind: "android-chrome" },
    { day: "2026-12-22", version: 1, visitor_id: "g", source: "index", ua_kind: "mac-safari" },
    { day: "2026-12-22", version: 1, visitor_id: "h", source: "index" },
  ];
  const [row] = channelDays(views, [], posts);
  assert.equal(row.visitors, 8);
  assert.deepEqual(row.kinds, [["linux-chrome", 4], ["android-chrome", 1], ["ios-safari", 1]]);
});

test("計画の材料: 跳ねて利用・登録が1割未満の流入元には、端末の内訳を添える。跳ねていない・利用がある流入元には添えない", () => {
  const now = Date.parse("2026-02-15T03:00:00Z");
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const a = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('端末', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const b = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, demo) VALUES ('端末2', 't', 'p', 's', 'h', 'r', 'live', 'claude', 'tool', 0)").run().lastInsertRowid);
  const ins = db().prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv, kinds) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (let back = 2; back <= 8; back++) {
    ins.run(a, day(back), "index", "", 5, 1, null);
    ins.run(a, day(back), "search", "", 4, 1, null);
    ins.run(a, day(back), "x", "", 2, 0, null);
  }
  // 一覧: 2つの案件で合わせて74人・利用0。端末は案件をまたいで足す
  ins.run(a, day(1), "index", "", 40, 0, JSON.stringify([["linux-chrome", 38], ["ios-safari", 2]]));
  ins.run(b, day(1), "index", "", 34, 0, JSON.stringify([["linux-chrome", 32], ["ios-safari", 1], ["android-chrome", 1]]));
  // 検索: 跳ねたが利用がある
  ins.run(a, day(1), "search", "", 20, 5, JSON.stringify([["ios-safari", 20]]));
  // X: 跳ねていない
  ins.run(a, day(1), "x", "", 2, 0, JSON.stringify([["linux-chrome", 2]]));
  const text = channelDaysText(now);
  assert.match(text, /公開サイトの一覧 昨日74人・平均5人（\+69）［利用・登録0人・端末: linux-chrome 70・ios-safari 3・android-chrome 1］/);
  assert.match(text, /検索 昨日20人・平均4人（\+16） \//);
  assert.match(text, /X 昨日2人・平均2人（\+0）$/m);
});
