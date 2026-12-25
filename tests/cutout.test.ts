import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings } from "../src/lib/db";
import { CUTOUT_BUILD, choseCutout, devDesignPrompt, devRequestText, getProject } from "../src/lib/loop";
import { WANT_IMAGES_RULE } from "../src/lib/assetImages";

// 切り絵の人形（12/25 に運営者が決めた。docs/design-graphics-assets.md の道A）

const add = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('球を打つ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run().lastInsertRowid);

test("設計書: 作り方の選び方に、切り絵の人形がある", () => {
  const { system } = devDesignPrompt(getProject(add())!);
  assert.match(system, /切り絵の人形（人物・動物を、頭・胴・腕・脚などの部品の絵に分けて画像AIで作り、canvas 2D で、つなぎ目を軸に組み立てて動かす/);
});

test("要る画像: 切り絵の人形は、全身の絵を元に、同じ絵柄の部品を透明な背景で頼み、つなぎ目の場所を use に書く", () => {
  assert.match(WANT_IMAGES_RULE, /まず全身の絵を1枚頼む（transparent: true/);
  assert.match(WANT_IMAGES_RULE, /それを base にして、部品ごとの絵を transparent: true で頼む（name は 人物_部品/);
  assert.match(WANT_IMAGES_RULE, /use に、部品の名前と、つなぎ目（首・肩・肘・腰・膝）が絵のどの辺にあるかを書く/);
  // 文字を入れさせない・実在の人物を描かせない決まりは、最後に残っている
  assert.match(WANT_IMAGES_RULE, /画像の中に文字を入れさせない`?$/);
});

test("作る側の依頼文: 設計書の作り方が切り絵のときだけ、組み立て方を渡す", () => {
  const id = add();
  assert.ok(devRequestText(id, "## 一言で\n球を打つ\n- 作り方: 切り絵の人形（canvas 2D）", null, true).includes(CUTOUT_BUILD));
  assert.ok(!devRequestText(id, "## 一言で\n球を打つ\n- 作り方: 立体（three）", null, true).includes(CUTOUT_BUILD));
  // 比べた中で切り絵に触れても、選んでいなければ渡さない（PR #543 の ai-review の指摘）
  assert.ok(!devRequestText(id, "## 一言で\n球を打つ\n- 作り方: 立体（three）\n切り絵の人形も考えたが、奥行きが要るので three を選ぶ", null, true).includes(CUTOUT_BUILD));
  assert.ok(choseCutout("**作り方**：切り絵の人形")); // 太字で書いても読む
  assert.ok(choseCutout("## 作り方: 切り絵の人形"));
  assert.ok(choseCutout("- 作り方: 切り絵の人形（canvas 2D）  "));
  // 同じ行で、使わない・ほかと並べたと書いたものは、選んだと読まない（PR #543 の「あとで直す」）
  assert.ok(!choseCutout("作り方: 立体（three）。切り絵の人形は使わない"));
  assert.ok(!choseCutout("作り方：平面の絵（canvas 2D）と切り絵の人形"));
  assert.ok(!choseCutout("作り方: 切り絵の人形は使わない"));
  // 括弧の中で使わないと書いた・値が次の行にある（PR #547 の ai-review の指摘）
  assert.ok(!choseCutout("作り方: 切り絵の人形（使わない）"));
  assert.ok(!choseCutout("作り方:\n切り絵の人形"));
  assert.ok(choseCutout("作り方: 切り絵の人形\r\n選んだ理由: 人物を動かす")); // 改行が CRLF でも読む
  assert.match(devDesignPrompt(getProject(id)!).system, /選んだら、設計書に「作り方: 切り絵の人形」とだけ書いた1行を足す（ほかの作り方・選んだ理由は別の行に書く）/);
  assert.match(CUTOUT_BUILD, /つなぎ目の位置は、画像の透明でない所の境目から測って決める/);
  assert.match(CUTOUT_BUILD, /重なりの順（奥の腕・脚 → 胴 → 頭 → 手前の腕・脚）/);
});

test("設定: 1つの案件で作る画像の上限は、初めは30枚（部品の絵の分）", () => {
  db().prepare("DELETE FROM settings WHERE key = 'assetImagesPerProject'").run();
  assert.equal(getSettings().assetImagesPerProject, 30);
});
