import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { applyAutopilot, autopilotChanges, autopilotLevel, autopilotTick, autoSettings } from "../src/lib/autopilot";

// 予算の自動運転: 月の予算のペースに合わせて、費用のかかる設定を自動で絞る（人が決めた値より増やさない）

const budget = (projected: number, creativeOk = true) => ({ budget: 10000, projected, creativeOk }) as Parameters<typeof autopilotLevel>[0];

test("自動運転: 月末の見込みで段階を決める（月の初めの数日はふつう。創作の分を使い切ったら節約）", () => {
  assert.equal(autopilotLevel(budget(9000), 10).level, "normal");
  assert.equal(autopilotLevel(budget(11000), 10).level, "careful");
  assert.equal(autopilotLevel(budget(13000), 10).level, "saving");
  assert.equal(autopilotLevel(budget(12000), 10).level, "saving"); // ちょうど120%も節約
  assert.equal(autopilotLevel(budget(30000), 2).level, "normal");
  assert.equal(autopilotLevel(budget(1000, false), 2).level, "saving");
});

test("自動運転: 段階に合わせて絞り、人が決めた値より増やさない。オフなら絞らない", () => {
  const s = { ...getSettings(), budgetAutopilot: true, dailyIdeaCount: 3, spreadPerDay: 2, illustrations: true, playVideoOnPublish: true, deepPerWeek: 2 };
  assert.deepEqual(applyAutopilot(s, "normal"), s);
  const c = applyAutopilot(s, "careful");
  assert.deepEqual([c.dailyIdeaCount, c.spreadPerDay, c.illustrations, c.playVideoOnPublish, c.deepPerWeek], [2, 2, true, false, 1]);
  const v = applyAutopilot(s, "saving");
  assert.deepEqual([v.dailyIdeaCount, v.spreadPerDay, v.illustrations, v.playVideoOnPublish, v.deepPerWeek], [1, 1, false, false, 0]);
  // 人が0にしていたものを増やさない
  const zero = applyAutopilot({ ...s, spreadPerDay: 0, deepPerWeek: 0 }, "careful");
  assert.deepEqual([zero.spreadPerDay, zero.deepPerWeek], [0, 0]);
  // アイデアの数を0にしていたら、どの段階でも0のまま
  assert.equal(applyAutopilot({ ...s, dailyIdeaCount: 0 }, "careful").dailyIdeaCount, 0);
  assert.equal(applyAutopilot({ ...s, dailyIdeaCount: 0 }, "saving").dailyIdeaCount, 0);
  assert.deepEqual(applyAutopilot({ ...s, budgetAutopilot: false }, "saving"), { ...s, budgetAutopilot: false });
});

test("自動運転: 段階が変わったときだけ記録し、設定の画面の値（人が決めた値）は書き換えない", () => {
  const events = () => (db().prepare("SELECT message FROM events WHERE kind = 'autopilot' ORDER BY id").all() as { message: string }[]).map((r) => r.message);
  db().prepare("DELETE FROM events WHERE kind = 'autopilot'").run();
  db().prepare("DELETE FROM ai_calls").run();
  saveSettings({ budgetAutopilot: true, autopilotLevel: "normal", monthlyBudgetJpy: 10000, dailyIdeaCount: 3, illustrations: true });
  autopilotTick();
  assert.deepEqual(events(), []);
  // 今月すでに予算の9割を使った（創作の分を使い切った）→ 節約
  db().prepare("INSERT INTO ai_calls (purpose, model_id, input_tokens, output_tokens, cost_usd) VALUES ('試し', 'claude-opus-5-5', 0, 0, ?)").run(9000 / getSettings().usdJpy);
  autopilotTick();
  autopilotTick();
  assert.equal(events().length, 1);
  assert.match(events()[0], /「ふつう」から「節約」/);
  // 実際に変わったものだけを書く（もともとオフの公開のときの動画は「止める」と書かない。12/6 に運営者が決めた）
  assert.match(events()[0], /アイデアの数 1社1件（設定は3件）/);
  assert.match(events()[0], /イラスト 止める/);
  assert.doesNotMatch(events()[0], /公開のときの動画/);
  assert.equal(getSettings().autopilotLevel, "saving");
  assert.equal(getSettings().dailyIdeaCount, 3);
  assert.equal(autoSettings().dailyIdeaCount, 1);
  assert.equal(autoSettings().illustrations, false);
  // オフにすると、ふつうに戻ったと記録し、絞らない
  saveSettings({ budgetAutopilot: false });
  autopilotTick();
  assert.match(events()[1], /「節約」から「ふつう」.*自動運転をオフ/);
  assert.equal(autoSettings().illustrations, true);
  db().prepare("DELETE FROM ai_calls").run();
  saveSettings({ budgetAutopilot: true, autopilotLevel: "normal" });
});

test("自動運転の知らせ: 人が決めた値から実際に変わるものだけを書く。変わるものがなければ、そう書く（12/6 に運営者が決めた）", () => {
  const base = { ...getSettings(), dailyIdeaCount: 2, deepPerWeek: 3, spreadPerDay: 1, illustrations: false, playVideoOnPublish: false };
  assert.equal(autopilotChanges(base, "careful"), "次のとおり絞りました: アイデアの数 1社1件（設定は2件）・じっくり案件 週1件まで（設定は3件）");
  assert.match(autopilotChanges({ ...base, playVideoOnPublish: true }, "careful"), /公開のときの動画 止める/);
  assert.equal(autopilotChanges({ ...base, dailyIdeaCount: 1, deepPerWeek: 1 }, "careful"), "今の設定では、絞るものはありません（どれも、もともと少ないかオフです）");
});
