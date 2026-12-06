import assert from "node:assert/strict";
import { test } from "node:test";
import { matchProject, parseFilter } from "../src/lib/projectFilter";

// 案件の一覧の絞り込み（12/6 に運営者が「番号とか名前での絞り込み欲しい」と言った）
const list = [
  { id: 6, title: "ほめ言葉ガチャ" },
  { id: 66, title: "ひだ包み職人 ― 餃子を包んで、焼いて、羽根を咲かせる" },
  { id: 69, title: "雪玉密度鑑定所 ― 15秒で芯をつくれ" },
  { id: 78, title: "石割りガチャ ― その石ころの中に、何が眠ってる" },
  { id: 88, title: "奇跡の1枚カメラマン ― 全員が半目じゃない瞬間" },
];
const ids = (q: string) => list.filter((p) => matchProject(p, parseFilter(q))).map((p) => p.id);

test("絞り込み: 空なら全部", () => {
  assert.equal(parseFilter(""), null);
  assert.equal(parseFilter("   "), null);
  assert.equal(parseFilter(undefined), null);
  assert.deepEqual(ids(""), [6, 66, 69, 78, 88]);
});

test("絞り込み: 番号は、その番号の案件だけ（66 で 6 は出さない）。# 付き・複数・全角でも", () => {
  assert.deepEqual(ids("66"), [66]);
  assert.deepEqual(ids("#66"), [66]);
  assert.deepEqual(ids("66 69"), [66, 69]);
  assert.deepEqual(ids("#66,#69"), [66, 69]);
  assert.deepEqual(ids("＃６６　６９"), [66, 69]);
  assert.deepEqual(ids("999"), []);
});

test("絞り込み: 名前は題名の一部。空白で区切ると、すべてを含むもの。全角・半角や大文字・小文字は見ない", () => {
  assert.deepEqual(ids("ガチャ"), [6, 78]);
  assert.deepEqual(ids("ガチャ 石"), [78]);
  assert.deepEqual(ids("１枚"), [88]);
  assert.deepEqual(ids("15秒"), [69]);
  // 番号と言葉が混ざったら、言葉として題名で探す
  assert.deepEqual(ids("1枚 カメラ"), [88]);
  assert.deepEqual(ids("ない言葉"), []);
  // 名前は空白だけで区切る。「、」は言葉の一部として探し、「、」だけでも番号の0件にしない（PR #333 の ai-review の指摘）
  assert.deepEqual(ids("包んで、焼いて"), [66]);
  assert.deepEqual(ids("餃子、焼いて"), []);
  assert.deepEqual(ids("、"), [66, 78]);
  assert.deepEqual(ids(","), []);
});
