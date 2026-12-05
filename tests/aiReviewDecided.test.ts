import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DIFF, decidedSection, mergeGuide, parseReview, reviewComment, reviewInput, reviewInstructions, withoutDecided } from "../scripts/ai-review-core";

// PR の説明の「直さないと決めたこと」を、運営者の判断として ai-review に渡す。めったに起きない 🟡 だけならマージの目安を出す（12/5 に運営者が決めた）
const body = `## なぜ
理由

## 変えたこと
- A

## 直さないと決めたこと
- 🟡 データベースの失敗のときの扱い。めったに起きないため直さない
- ⚪ 古い案件の基準のずれ

🤖 Generated with [Claude Code](https://claude.com/claude-code)`;

test("ai-review: 「直さないと決めたこと」の節だけを取り出し、運営者が判断済みの指摘として別に渡す", () => {
  const d = decidedSection(body);
  assert.equal(d, "- 🟡 データベースの失敗のときの扱い。めったに起きないため直さない\n- ⚪ 古い案件の基準のずれ");
  // 次の見出しの前で止める・最後の節でも取れる・なければ空
  assert.equal(decidedSection("## 直さないと決めたこと\n- x\n\n## 記録\n- y"), "- x");
  assert.equal(decidedSection("## 直さないと決めたこと（追加）\n- z"), "- z");
  assert.equal(decidedSection("## なぜ\n- a"), "");
  assert.equal(decidedSection(undefined), "");
  const { input } = reviewInput({ prBody: body, decided: d, diff: "diff --git a/x b/x\n+1" });
  assert.match(input, /運営者が判断済みの指摘（PR の説明の「直さないと決めたこと」）:\n- 🟡 データベースの失敗/);
  // 要件の欄からは外す（要件として読まれて、また指摘されないように。PR #323 の ai-review の指摘）
  const req = input.slice(0, input.indexOf("運営者が判断済みの指摘"));
  assert.doesNotMatch(req, /直さないと決めたこと|データベースの失敗/);
  assert.match(req, /## 変えたこと\n- A/);
  assert.match(withoutDecided(body), /- A\n\n🤖 Generated/);
  // 判断済みの欄がないとき（自動マージの PR など）は、説明文をそのまま要件として渡す
  assert.match(reviewInput({ prBody: body, diff: "x" }).input, /このPRの要件:[\s\S]*直さないと決めたこと/);
  // 指示: 判断済みと同じ種類は出さない。めったに起きないかを rare で答える
  const ins = reviewInstructions({ autoPr: false, withHistory: false, decided: true });
  assert.match(ins, /同じ理由・同じ種類の指摘/);
  assert.match(ins, /"rare":true か false/);
  // AI が書いた自動の PR では、判断として読まない・rare も聞かない
  const auto = reviewInstructions({ autoPr: true, withHistory: false, decided: true });
  assert.doesNotMatch(auto, /運営者が判断済みの指摘/);
  assert.doesNotMatch(auto, /rare/);
});

test("ai-review: マージの目安は、🔴 がなく、残りが ⚪ か、めったに起きない 🟡 だけなら「マージしてよい」", () => {
  const review = (findings: object[], cut = false) => parseReview("gpt", JSON.stringify({ summary: "s", findings }), cut);
  const f = (severity: string, rare?: boolean) => ({ file: "a.ts", line: 1, severity, issue: "i", why: "w", ...(rare === undefined ? {} : { rare }) });
  assert.match(mergeGuide(review([])), /✅ マージしてよい/);
  assert.match(mergeGuide(review([f("low"), f("medium", true)])), /✅ マージしてよい/);
  assert.match(mergeGuide(review([f("medium", false)])), /🛑 直してから（ふだんの使い方で起きうる 🟡 が1件）/);
  assert.match(mergeGuide(review([f("medium")])), /🛑 直してから/); // 答えがなければ、ふだんの使い方で起きうるとみなす
  assert.match(mergeGuide(review([f("high", true)])), /🛑 直してから（🔴 が1件）/);
  // テストの差分を外したときは、そのことを書き添える（本体は全部見ているので、目安は出す。PR #323 の ai-review の指摘）
  assert.match(mergeGuide(review([]), 2), /✅ マージしてよい[\s\S]*テストのファイル2件の差分は見ていない/);
  const big = `diff --git a/src/a.ts b/src/a.ts\n+1\n` + `diff --git a/tests/a.test.ts b/tests/a.test.ts\n+${"x".repeat(MAX_DIFF)}\n`;
  assert.deepEqual(reviewInput({ diff: big }).droppedTests, ["tests/a.test.ts"]);
  // 途中までしか見ていない・答えを読めないときは出さない
  assert.equal(mergeGuide(review([], true)), "");
  assert.equal(mergeGuide(parseReview("gpt", "読めない", false)), "");
  // コメント: 目安と「めったに起きない」の印を出す（自動マージのコメントには目安を出さない）
  const r = review([f("medium", true)]);
  assert.match(reviewComment(r, "n", false, true), /\*\*マージの目安\*\*: ✅[\s\S]*（めったに起きない）/);
  assert.doesNotMatch(reviewComment(r, "n"), /マージの目安/);
});
