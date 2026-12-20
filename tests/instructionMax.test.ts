import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FUN_NOTE_MAX, INSTRUCTION_MAX } from "../src/lib/limits";

// 修正の指示は3,000文字まで（12/16 に運営者が決めた。#102 の指示は8項目・約1,200文字で、500文字の欄に入らなかった）

test("修正の指示の上限: 画面の欄とサーバーの受け取りで、同じ上限を使う", () => {
  assert.equal(INSTRUCTION_MAX, 3000);
  assert.equal(FUN_NOTE_MAX, 1000);
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const route = read("src/app/api/loop/route.ts");
  assert.match(route, /body\.comment\.slice\(0, INSTRUCTION_MAX\)/);
  assert.match(route, /body\.instruction\.trim\(\)\.slice\(0, INSTRUCTION_MAX\)/);
  assert.match(route, /body\.funNote\.slice\(0, FUN_NOTE_MAX\)/);
  // 当たった芯の確認では、言い直した文がそのまま芯になるので、芯の上限を使う（それ以外は修正の指示の上限）
  assert.match(read("src/components/ApprovalCard.tsx"), /maxLength=\{a\.core \? a\.core\.max : INSTRUCTION_MAX\}/);
  assert.match(read("src/components/ApprovalCard.tsx"), /maxLength=\{FUN_NOTE_MAX\}/);
  assert.match(read("src/components/DecisionCard.tsx"), /maxLength=\{INSTRUCTION_MAX\}/);
  assert.match(read("src/app/projects/[id]/RevisionForm.tsx"), /maxLength=\{INSTRUCTION_MAX\}/);
});
