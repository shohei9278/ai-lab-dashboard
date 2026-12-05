import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../src/app/api/live/route";

// 本番の確認（smoke.yml）が、main の最新が本番に出ているかを見る版（12/4 に運営者が直すと決めた）
test("ライブ: いま動いている版（Railway が渡すコミット番号）を version に出す。なければ null", async () => {
  const before = process.env.RAILWAY_GIT_COMMIT_SHA;
  try {
    process.env.RAILWAY_GIT_COMMIT_SHA = "f227811a455f400dd9e104f7dbe13509681f2b71";
    const a = (await (await GET(new Request("http://localhost/api/live"))).json()) as { version: string | null; activities: unknown[] };
    assert.equal(a.version, "f227811a455f400dd9e104f7dbe13509681f2b71");
    assert.ok(Array.isArray(a.activities), "今までの項目もそのまま");
    delete process.env.RAILWAY_GIT_COMMIT_SHA;
    const b = (await (await GET(new Request("http://localhost/api/live"))).json()) as { version: string | null };
    assert.equal(b.version, null);
  } finally {
    if (before === undefined) delete process.env.RAILWAY_GIT_COMMIT_SHA;
    else process.env.RAILWAY_GIT_COMMIT_SHA = before;
  }
});
