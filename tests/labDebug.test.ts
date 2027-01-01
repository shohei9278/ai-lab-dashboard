import "./setup";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { DEBUG_STAGE_RULE, toolRules } from "../src/lib/loop";

// 運営者だけの確かめの入口（window.labDebug）。運営者がダッシュボードで版を開いたときだけ渡す（1/1 に運営者が決めた）
test("確かめの入口: debug のときだけ window.labDebug を渡し、ツールより前に置く", () => {
  const on = wrapToolHtml("<p id=t>x</p>", { debug: true });
  assert.match(on, /<script>window\.labDebug=true<\/script>/);
  assert.ok(on.indexOf("window.labDebug=true") < on.indexOf("<p id=t>"));
  assert.ok(!wrapToolHtml("<p>x</p>").includes("labDebug"));
  assert.ok(!wrapToolHtml("<p>x</p>", { debug: false }).includes("labDebug"));
});

test("確かめの入口: ツールを作る決まりに、段のあるツールは labDebug のときだけ段へ飛べる入口を出すと書く", () => {
  assert.ok(toolRules(null).includes(DEBUG_STAGE_RULE));
  assert.ok(toolRules(null, true, "ゲーム").includes(DEBUG_STAGE_RULE));
  assert.match(DEBUG_STAGE_RULE, /window\.labDebug/);
});

test("確かめの入口: 公開サイトの部品は debug を渡さない（運営者の画面だけが渡す）", () => {
  // 公開サイトのページ（lp-site/src/app）は、ToolFrame に debug を渡さない（値を省いた <ToolFrame debug /> も true になるので、語として探す。PR の手元のレビューの指摘）
  const hits = execSync("grep -rlnw debug lp-site/src/app || true", { encoding: "utf8" }).trim();
  assert.equal(hits, "");
  // 運営者の画面は、ログインした運営者のときだけ渡す
  for (const f of ["src/app/lp/[id]/page.tsx", "src/app/lp/[id]/full/page.tsx", "src/app/lp/[id]/compare/page.tsx"]) {
    const src = readFileSync(f, "utf8");
    assert.match(src, /const owner = await isOwner\(\);/);
    assert.match(src, /debug=\{owner\}/);
  }
});
