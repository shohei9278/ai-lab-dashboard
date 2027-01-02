import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptSyntaxError, staticToolIssues } from "../src/lib/loop";

// 実行されるスクリプトが文法の誤りで読めないツールは、受け取らない（1/3 に運営者が決めた。#135 の第3版）
test("文法の誤りのあるスクリプトは、場所と理由を返して止める", () => {
  // #135 の第3版と同じ形: 行のコメントのあとの改行が抜け、文と関数を閉じる } までコメントに入った
  const broken = `<script>
function fire(o){var dx=1;
 flick(dx); // 速く・長くはじくほど強いo.fired=true;return true;}
function onDown(e){fire(e);}
</script>`;
  const err = scriptSyntaxError(broken);
  assert.ok(err, "誤りを見つける");
  assert.match(err!, /スクリプトの\d+行目に文法の誤りがあり/);
  assert.match(err!, /全部止まる/);
  assert.ok(staticToolIssues(broken).some((x) => x.includes("文法の誤り")), "静的な確かめに入る（受け取りで 400 になる）");
  // 改行を戻せば通る
  assert.equal(scriptSyntaxError(broken.replace("強いo.fired", "強い\no.fired")), null);
});

test("正しいスクリプトや、実行されないスクリプトは止めない", () => {
  assert.equal(scriptSyntaxError("<p>x</p>"), null);
  assert.equal(scriptSyntaxError("<script>const a = [1, 2]?.at(-1) ?? 0; class A { #x = 1; static { } }</script>"), null);
  // module は、外での await と import を使ってよい
  assert.equal(scriptSyntaxError('<script type="module">await Promise.resolve(1); export {};</script>'), null);
  // JSON の決まり（lab-libs など）と、src のあるスクリプトの本文は見ない
  assert.equal(scriptSyntaxError('<script type="application/json" id="lab-libs">["three"]</script>'), null);
  assert.equal(scriptSyntaxError('<script src="x.js">not js at all (</script>'), null);
  // 文字列の中の // や </script> の書き換えは、誤りにしない
  assert.equal(scriptSyntaxError("<script>var u='https://example.com/a'; var s='<\\/script>';</script>"), null);
});

test("ブラウザと同じく、script の外の return は誤りにする。2つ以上あれば何番目かを書く", () => {
  assert.match(scriptSyntaxError("<script>return 1;</script>") ?? "", /文法の誤り/);
  const two = scriptSyntaxError("<script>var a=1;</script><script>var b=(;</script>");
  assert.match(two ?? "", /^2つ目のスクリプトの1行目/);
  // 単独の CR も改行として数え、その行を添える（acorn の行の数え方に合わせる）
  assert.match(scriptSyntaxError("<script>const a=1;\rconst b=(;</script>") ?? "", /2行目.*: const b=\(;/);
});
