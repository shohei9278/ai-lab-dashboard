import assert from "node:assert/strict";
import { test } from "node:test";
import manifest from "../src/app/manifest";

// スマホのホーム画面に置ける（PWA。11/30 に運営者が決めた）
test("PWA: ホーム画面から全画面で開き、アイコンは 192・512（端末が丸く切り抜く用も）を指す", () => {
  const m = manifest();
  assert.equal(m.display, "standalone");
  assert.equal(m.start_url, "/");
  assert.equal(m.short_name, "AI Lab");
  assert.deepEqual(m.icons?.map((i) => [i.src, i.sizes, i.purpose]), [["/icon/192", "192x192", "any"], ["/icon/512", "512x512", "any"], ["/icon/512", "512x512", "maskable"]]);
});
