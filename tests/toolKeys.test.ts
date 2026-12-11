import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY_RULE, devRequestText } from "../src/lib/loop";
import { db } from "../src/lib/db";
import { keyIssues, testIssues, testTool, toolKeys } from "../src/lib/toolTest";

// 公開前の自動テスト: キーでも遊べるツールは、ページに埋め込んだ形で、押してからキーが効くかを見る
// （#86 で、案内のとおりに矢印キーを押しても遊べず、外のページが動いていた。運営者が足すと決めた）

// 押すと始まり、矢印キーで数が増えるゲーム。head は受け取り口の前に足すコード、prevent はキーを受け取ったしるしを付けるか
const game = (o: { prevent?: boolean; head?: string; start?: boolean } = {}) => `<canvas id="c" width="300" height="300" style="display:block"></canvas><p id="n">0</p><button type="button" id="b">はじめる</button>
<script>${o.head ?? ""}
var on = ${o.start ? "false" : "true"}, n = 0;
document.getElementById("b").onclick = function () { on = true; document.getElementById("b").textContent = "もう一度"; };
c.addEventListener("pointerdown", function (e) { e.preventDefault(); });
window.addEventListener("keydown", function (e) {
  if (!on || e.key !== "ArrowUp") return;
  ${o.prevent === false ? "" : "e.preventDefault();"}
  n++; document.getElementById("n").textContent = String(n);
});
</script>`;

test("キー: コードが使っている遊ぶためのキーを見つける（Enter・Escape だけのものは数えない）", () => {
  assert.deepEqual(toolKeys(`<script>addEventListener("keydown", function (e) { if (e.key === "ArrowUp" || e.key === 'ArrowLeft' || e.code === "KeyW" || e.key === " ") go(); });</script>`), ["ArrowUp", "ArrowLeft", "Space", "KeyW"]);
  assert.deepEqual(toolKeys(`<script>addEventListener("keydown", function (e) { if (e.key === "Enter") go(); });</script>`), []);
  assert.deepEqual(toolKeys(`<script>var m = { ArrowLeft: -1, ArrowRight: 1 }; onkeydown = function (e) { move(m[e.key]); }; // keydown</script>`), ["ArrowLeft", "ArrowRight"]);
  assert.deepEqual(toolKeys(`<p>↑キー「ArrowUp」</p><script>var x = "ArrowUp";</script>`), []);
});

test("キー: 画面を押してからキーを押し、ツールが受け取れば合格にする（始めるボタンを押す前は受け取らないゲームも）", async (t) => {
  const r = await testTool(game(), "test-keys-good", { short: true });
  if (r.skipped) return t.skip(r.skipped);
  assert.deepEqual(r.keys, { keys: ["ArrowUp"], reached: true, handled: true, scrolled: [], ok: true });
  assert.equal((await testTool(game({ start: true }), "test-keys-start", { short: true })).keys?.ok, true);
});

test("キー: 押してもキーがツールに届かないものを見つけ、外のページが動いたキーも挙げる", async (t) => {
  // 押した知らせを止めるので、枠がキーの入力先にならない（#86 と同じ起き方）
  const r = await testTool(game({ head: `window.addEventListener("pointerdown", function (e) { e.preventDefault(); e.stopImmediatePropagation(); }, true);` }), "test-keys-lost", { short: true });
  if (r.skipped) return t.skip(r.skipped);
  assert.equal(r.keys?.reached, false, JSON.stringify(r.keys));
  assert.deepEqual(r.keys?.scrolled, ["ArrowUp"]);
  assert.equal(r.ok, false);
  const issues = testIssues(r);
  assert.ok(issues.some((x) => /キー（↑）を押したときに外のページが動く/.test(x)), issues.join("\n"));
  assert.ok(issues.some((x) => /キー（↑）を押しても、ツールに届かない/.test(x) && /preventDefault/.test(x)), issues.join("\n"));
});

test("キー: 届いても受け取らない（preventDefault を呼ばない）ものを見つける", async (t) => {
  const r = await testTool(game({ prevent: false }), "test-keys-ignored", { short: true });
  if (r.skipped) return t.skip(r.skipped);
  assert.equal(r.keys?.reached, true, JSON.stringify(r.keys));
  assert.equal(r.keys?.handled, false);
  assert.deepEqual(keyIssues(r.keys), ["PCで画面を押したあとにキー（↑）を押しても、ツールが受け取らない"]);
});

test("キー: 決まった所を選んでいる間だけ効くキーのツールと、紹介ページのあるツールでは確かめない", async (t) => {
  const list = `<div id="l" role="listbox" tabindex="0">一覧</div><button type="button" onclick="this.textContent='済み'">押す</button><script>l.addEventListener("keydown", function (e) { if (e.key === "ArrowDown") e.preventDefault(); });</script>`;
  const r = await testTool(list, "test-keys-list", { short: true });
  if (r.skipped) return t.skip(r.skipped);
  assert.equal(r.keys, undefined);
  assert.equal((await testTool(game({ prevent: false }), "test-keys-long")).keys, undefined);
});

test("キー: 作る決まりに、preventDefault・WASD・「画面を押すとキーで遊べます」を書き、どのツールにも渡す", () => {
  assert.match(KEY_RULE, /preventDefault/);
  assert.match(KEY_RULE, /W・A・S・D/);
  assert.match(KEY_RULE, /画面を押すとキーで遊べます/);
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim) VALUES ('t', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'spread')").run().lastInsertRowid);
  assert.ok(devRequestText(id, "設計", null).includes(KEY_RULE));
});
