import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_ICON_SIZES, APPLE_ICON_SIZE, appColors, appIconSizeOk, appIconText, appManifest, appShortName } from "../lp-site/src/lp/toolApp";
import { THEMES } from "../lp-site/src/lp/content";
import { channelOf, CHANNEL_LABEL } from "../src/lib/channels";

// ツールごとに、ホーム画面に置けるアプリ（PWA）にする（docs/design-tool-limits.md の ④）

test("manifest: そのツールだけを、ホームのアイコンから全画面で開く（開く URL に ?s=home を付けて数える）", () => {
  const m = appManifest("p72", 3, "ふって、しずめる", { subheadline: "スマホをふって遊ぶ", design: { theme: "fresh" } as never });
  assert.equal(m.id, "/p72");
  assert.equal(m.start_url, "/p72?s=home");
  assert.equal(m.scope, "/p72");
  assert.equal(m.display, "standalone");
  assert.equal(m.theme_color, THEMES.fresh.accent[0]);
  assert.equal(m.background_color, THEMES.fresh.soft[0]);
  // Chrome でボタンから追加するのに要るアイコン（192px と 512px）。版の番号で、前の版のアイコンをキャッシュから出さない
  assert.deepEqual(m.icons.map((i) => i.sizes), ["192x192", "512x512"]);
  assert.ok(m.icons.every((i) => i.src.startsWith("/p72/app-icon/") && i.src.endsWith("?v=3") && i.type === "image/png"));
});

test("アイコンの大きさ・名前・色: 決めた大きさだけ作る。短い名前は12文字まで。色は決めた色の中から（なければ青）", () => {
  for (const n of [...APP_ICON_SIZES, APPLE_ICON_SIZE]) assert.equal(appIconSizeOk(n), true);
  for (const n of [0, 64, 1024, 192.5]) assert.equal(appIconSizeOk(n), false);
  assert.equal(appShortName("短い名前"), "短い名前");
  assert.equal(appShortName("とても長いツールの名前ですよこれは"), "とても長いツールの名前…");
  assert.equal(appShortName("とても長いツールの名前ですよこれは").length, 12);
  assert.equal(appIconText("「犬派猫派」メーター"), "犬派");
  // 絵文字の途中で切らない（PR #247 の ai-review の指摘）
  assert.equal(appShortName("1234567890🎮ゲームです"), "1234567890🎮…");
  assert.equal(appShortName("👨‍👩‍👧‍👦家族のツール"), "👨‍👩‍👧‍👦家族のツール");
  assert.equal(appIconText("🎮ゲーム"), "🎮ゲ");
  assert.equal(appIconText("  "), "?");
  assert.deepEqual(appColors({ design: undefined }), { accent: THEMES.trust.accent[0], soft: THEMES.trust.soft[0] });
});

test("流入元: ホーム画面のアイコンから開いた訪問（?s=home）を、ほかと分けて数える", () => {
  assert.deepEqual(channelOf({ source: "home", referrer: null }, new Map()), { key: "home" });
  assert.equal(CHANNEL_LABEL.home, "ホーム画面のアイコン");
});
