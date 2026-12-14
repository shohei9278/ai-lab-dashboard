import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { composePost, splitTrailingTags } from "../src/lib/postCompose";
import { AUTO_PLATFORMS, xComposedLength, xWeightedLength } from "../src/lib/snsApi";

// リンク付きの投稿は、本文 → 空行 → リンク → 空行 → ハッシュタグに組む（ハッシュタグのすぐ下のリンクを押し間違えないように。12/14 に運営者が決めた）
const LINK = "https://hitoride.vercel.app/p101?s=fba695";

test("組み立て: 末尾のハッシュタグだけを、リンクの後ろへ空行をはさんで移す", () => {
  const text = "本塁から三塁まで27.4m。強いライナーは約0.6秒で届く。30人連続アウトを目指して。#野球 #ブラウザゲーム";
  assert.equal(composePost(text, LINK).full, `本塁から三塁まで27.4m。強いライナーは約0.6秒で届く。30人連続アウトを目指して。\n\n${LINK}\n\n#野球 #ブラウザゲーム`);
  // 改行のあとのタグ・タグの間の空白の数が違っても、1行にそろえる
  assert.equal(composePost("遊んでみて\n\n#野球  #ブラウザゲーム\n", LINK).full, `遊んでみて\n\n${LINK}\n\n#野球 #ブラウザゲーム`);
  // タグがなければ、本文 → 空行 → リンク
  assert.equal(composePost("自分なら何人いける？", LINK).full, `自分なら何人いける？\n\n${LINK}`);
  // 文の途中の #… は本文のまま（末尾に続くものだけ移す）
  assert.deepEqual(splitTrailingTags("#野球 好きなら一度は。三塁手の目線で"), { body: "#野球 好きなら一度は。三塁手の目線で", tags: "" });
  assert.deepEqual(splitTrailingTags("#野球 好きなら一度は #ブラウザゲーム"), { body: "#野球 好きなら一度は", tags: "#ブラウザゲーム" });
  // 本文がタグだけなら移さない（本文が空の投稿にしない）
  assert.deepEqual(splitTrailingTags("#野球 #ブラウザゲーム"), { body: "#野球 #ブラウザゲーム", tags: "" });
});

test("組み立て: リンクの位置を返す（Bluesky でリンクを押せるようにする位置）", () => {
  const { full, linkStart } = composePost("遊んでみて #野球", LINK);
  assert.equal(full.slice(linkStart, linkStart + LINK.length), LINK);
});

test("長さ: 組んだ形で数える（X はリンクを23と数え、空行の分も足す）。上限を超えたら投稿しない", () => {
  const text = "遊んでみて #野球";
  // 「遊んでみて」5文字×2 + 空行2 + リンク23 + 空行2 + 「#野球」(#1 + 野球4)
  assert.equal(xComposedLength(text), 10 + 2 + 23 + 2 + 5);
  assert.equal(xComposedLength("遊んでみて"), 10 + 2 + 23);
  // 前の数え方（本文に改行1つとリンク）より、タグがあると2つ長い（改行が2つから4つに増え、本文とタグの間の空白1つが消える）
  assert.equal(xComposedLength(text) - xWeightedLength(text), 2);
  const long = "あ".repeat(120);
  assert.equal(AUTO_PLATFORMS.x.fits(`${long} #野球`, LINK), true);
  assert.equal(AUTO_PLATFORMS.x.fits(`${"あ".repeat(125)} #野球`, LINK), false);
  // 「あ」250 + 空行2 + リンク41 + 空行2 + 「#野球」3 = 298 は入り、260 は入らない
  assert.equal(AUTO_PLATFORMS.bluesky.fits(`${"あ".repeat(250)} #野球`, LINK), true);
  assert.equal(AUTO_PLATFORMS.bluesky.fits(`${"あ".repeat(260)} #野球`, LINK), false);
});
