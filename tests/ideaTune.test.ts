import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { VIRAL_SCORE_ITEM_CHARS, viralIdeaText, viralScoreText, type IdeaViral } from "../src/lib/viralPosts";
import { viralFormsText, type CountedForm } from "../src/lib/viralForms";

// アイデア出しの調整（12/12 に運営者が決めた）

test("採点に渡す伸びた投稿の一覧: 作品名・ジャンル・切り口・見せ方を、1件ずつ短く並べる（元の作品と比べるため）", () => {
  const v = (id: number, angle: string) => ({ id, manual: false, app: "宝くじ開封", genre: "損得", why: "理由は渡さない", angle, hook: "バラか連番を選んで開ける" }) as unknown as IdeaViral;
  const t = viralScoreText([v(1, "100万円分を買って回収率を見せる"), v(2, "長い".repeat(100))]);
  assert.match(t, /元の作品と比べるための一覧/);
  assert.match(t, /- 宝くじ開封（損得）: 切り口: 100万円分を買って回収率を見せる \/ 見せ方: バラか連番を選んで開ける/);
  assert.doesNotMatch(t, /理由は渡さない/);
  const lines = t.replace(/<\/?external>/g, "").split("\n").filter((l) => l.startsWith("- "));
  assert.ok(lines.every((l) => [...l].length <= VIRAL_SCORE_ITEM_CHARS));
  assert.equal(viralScoreText([]), "");
  // 案を出す側にも、元と同じ題材・遊び方なら上積みを入れるよう頼む（12/12 に運営者が決めた）
  assert.match(viralIdeaText([v(3, "x")]), /元にない上積み（新しい遊び方・比べる楽しみ・もう1回やる理由など）を入れ/);
});

test("型: 使う前に、既にある案件に同じ型がないかを確かめるよう頼む", () => {
  const f = { name: "割る体感", how: "h", why: "w", works: [[1]], posts: [], people: 3, recent: 2, before: 1, workCount: 2, maxLikes: 2000, latest: "12/11", spreading: true } as CountedForm;
  assert.match(viralFormsText([f]), /「既にある案件」に同じ型（同じ操作で、同じ形の結果が出るもの）がないかを確かめ/);
});
