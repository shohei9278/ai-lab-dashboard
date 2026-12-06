import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { getSettings } from "../src/lib/db";
import { promoTopBlocked } from "../src/lib/plan";

// 宣伝を集中する「上位3案件」から、訪問は多いのに使われていない案件を外す（12/6 に運営者が決めた。#40 は訪問40人・利用1人で上位3案件に入っていた）
test("上位3案件: 訪問が多くても使われていない案件は外し、数字が少ないうちや使われている案件は外さない", () => {
  const s = { ...getSettings(), targetUseRate: 0.3, targetSignupRate: 0.03 };
  // #40 の形（訪問40人・利用1人・3%）は、利用率が目標の半分未満
  assert.match(promoTopBlocked("tool", 40, 1, s) ?? "", /利用率が目標の半分未満/);
  // 訪問が判断できる量あって利用が0
  assert.match(promoTopBlocked("tool", 12, 0, s) ?? "", /訪問12人で利用が0/);
  // 公開すぐで数字が少ないうちは外さない
  assert.equal(promoTopBlocked("tool", 3, 0, s), null);
  // 使われている案件（#78 の形: 27人・22人）は外さない
  assert.equal(promoTopBlocked("tool", 27, 22, s), null);
  // 事前登録LPは登録率の目標で見る
  assert.equal(promoTopBlocked("lp", 40, 1, s), null);
  assert.match(promoTopBlocked("lp", 120, 0, s) ?? "", /登録が0/);
});
