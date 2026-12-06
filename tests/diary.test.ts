import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { diaryPrompt } from "../src/lib/diary";
import type { PlanRow } from "../src/lib/plan";
import { jstDay } from "../src/lib/sns";

// 日報の材料: 朝会が新しい案件づくりを休んだ日も、「広がる」は別の枠で作る決まり（12/2 に運営者が決めた）と、今日作った案件のねらいを渡す（提案箱 #167）
// 12/4 の日報は、決まりどおりに作った「広がる」の2件を「休む方針なのに作った」と失敗に書いた

const plan = (pause: boolean, extra: Record<string, unknown> = {}) => {
  const day = `diary-${Math.random().toString(36).slice(2, 8)}`;
  const content = { focus: "今ある案件の集客", bottleneck: "reach", goals: [], pause_reason: pause ? "届かない案件を増やさない" : "", ...extra };
  const id = Number(db().prepare("INSERT INTO daily_plans (day, model_id, content, pause_new) VALUES (?, 'm', ?, ?)").run(day, JSON.stringify(content), pause ? 1 : 0).lastInsertRowid);
  return db().prepare("SELECT * FROM daily_plans WHERE id = ?").get(id) as PlanRow;
};
const project = (title: string, aim: string | null, published: boolean) =>
  Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, aim, published_at) VALUES (?, 't', 'p', 's', 'h', 'r', 'live', 'm', ?, ?)")
    .run(title, aim, published ? new Date().toISOString().replace("T", " ").slice(0, 19) : null).lastInsertRowid);

test("日報: 休む日に「広がる」の案件を作ったら、休む理由・「広がる」は別の枠で作る決まり・作った案件のねらいがプロンプトに入る", () => {
  const id = project("雪だるま診断", "spread", true);
  const { system, user } = diaryPrompt(jstDay(), plan(true), { spreadOnPause: true });
  assert.match(user, /新しい案件づくり: 休む（届かない案件を増やさない）/);
  assert.match(user, /休む日も「広がる」の案件は別の枠で、枠が空いていれば作る（当たりの兆しで集中する日は作らない。12\/2 に運営者が決めた）/);
  assert.match(user, new RegExp(`#${id}「雪だるま診断」ねらい: 広がる（作成・公開）`));
  assert.match(system, /運営者が決めた決まりどおりに動いたこと.*失敗や方針違いとして書かない。決まりを変える提案を tomorrow に書かない/);
});

test("日報: 設定がオフなら「広がる」の決まりは書かず、休まない日は「休まない」と書く", () => {
  assert.doesNotMatch(diaryPrompt(jstDay(), plan(true), { spreadOnPause: false }).user, /別の枠で/);
  const { user } = diaryPrompt(jstDay(), plan(false), { spreadOnPause: true });
  assert.match(user, /新しい案件づくり: 休まない/);
  assert.doesNotMatch(user, /別の枠で/);
});

test("日報: 当たりの兆しで集中する日は、「広がる」も休むと書く", () => {
  const { user } = diaryPrompt(jstDay(), plan(true, { pause_hot: true }), { spreadOnPause: true });
  assert.match(user, /今日は当たりの兆しで集中する日なので「広がる」も休む/);
});
