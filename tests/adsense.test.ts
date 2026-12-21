import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ADSENSE_CLIENT } from "../lp-site/src/lib/site";

// AdSense のサイトの持ち主の確認（12/21）。ads.txt の番号と、ページの印の番号をそろえる
test("AdSense: ads.txt は、サイト運営者 ID と同じ番号の1行だけ", () => {
  assert.match(ADSENSE_CLIENT, /^ca-pub-\d{16}$/);
  const lines = readFileSync(new URL("../lp-site/public/ads.txt", import.meta.url), "utf8").trim().split("\n");
  assert.deepEqual(lines, [`google.com, ${ADSENSE_CLIENT.replace(/^ca-/, "")}, DIRECT, f08c47fec0942fa0`]);
});
