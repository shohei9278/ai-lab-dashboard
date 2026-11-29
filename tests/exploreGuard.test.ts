import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { markProposalHumanMerge, proposalNeedsHumanMerge } from "../src/lib/codeReview";
import { addProposal } from "../src/lib/voices";
import fs from "node:fs";
import { mergeGate, protectedFiles, readyForHuman, type Decision } from "../scripts/auto-merge-rules";
import { GET } from "../src/app/api/code-review/human-merge/route";

// 実験枠を枠なしにする設計の第1段: 守り（docs/design-idea-free.md）

test("公開サイトの守りの所は、自動ではマージしない（レビューまでは進め、マージだけ人が決める）", () => {
  const guarded = [
    "lp-site/src/lp/toolHtml.ts", "lp-site/src/lp/ToolFrame.tsx", "lp-site/src/lp/toolAi.ts", "lp-site/src/lp/toolShared.ts", "lp-site/src/lp/toolApi.ts", "lp-site/src/lp/toolStore.ts", "lp-site/src/lp/content.ts",
    "lp-site/src/app/[slug]/ToolSection.tsx", "lp-site/src/app/api/tool-api/route.ts", "lp-site/src/app/api/event/route.ts",
    "lp-site/src/lib/toolApiFetch.ts", "lp-site/src/lib/visitorCookie.ts", "lp-site/src/lib/supabase.ts",
    "lp-site/src/app/privacy/page.tsx", "lp-site/next.config.ts", "lp-site/vercel.json",
    "supabase/schema.sql", "src/lib/needs.ts", "src/lib/toolAi.ts", "src/lib/toolAiSync.ts", "src/lib/toolApiApproval.ts", "src/lib/publish.ts",
  ];
  assert.deepEqual(protectedFiles(guarded), guarded);
  // 守りに関係しない公開サイトの所・ダッシュボードの画面は、今までどおり自動でマージしてよい
  for (const f of ["lp-site/src/app/page.tsx", "lp-site/src/lp/LpView.tsx", "lp-site/src/app/[slug]/page.tsx", "lp-site/public/sw.js", "src/lib/loop.ts", "src/app/projects/page.tsx", "lp-site/src/lp/toolApiX.ts"]) assert.deepEqual(protectedFiles([f]), [], f);
});

test("人の承認が要る提案から作られた PR は、マージしてよい状態でも人に回す。理由にそう書く", () => {
  const d: Decision = { action: "merge", reason: "2社とも直すべき指摘なし" };
  const h = readyForHuman(d, [], false, true);
  assert.equal(h.action, "human");
  assert.match(h.reason, /人の承認が要る提案（仕組みを足す提案など）から作られた/);
  assert.doesNotMatch(readyForHuman(d, ["supabase/schema.sql"]).reason, /人の承認が要る提案/);
});

test("提案箱の印: 付けた提案は人の承認が要ると答え、印は外さない。ない提案は分からない", async () => {
  const id = addProposal({ title: "カメラで撮った写真を AI に見せる窓口を足す", how: "h", why: "w", source: "human", target: "system" })!;
  assert.equal(proposalNeedsHumanMerge(id), false);
  assert.equal(markProposalHumanMerge(id, "アイデアの実験枠の、足りない仕組み"), true);
  assert.equal(markProposalHumanMerge(id, "もう一度"), true);
  assert.equal(proposalNeedsHumanMerge(id), true);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'proposal-human-merge'").get() as { n: number }).n, 1);
  assert.equal(proposalNeedsHumanMerge(999999), null);
  assert.equal(markProposalHumanMerge(999999, "x"), false);
  // 見回りが読む入口: 人に回すかだけを返す
  const get = async (q: string) => { const r = await GET(new Request(`http://x/api/code-review/human-merge${q}`)); return [r.status, await r.json()]; };
  assert.deepEqual(await get(`?id=${id}`), [200, { human: true }]);
  assert.deepEqual(await get("?id=999999"), [404, { error: "not found" }]);
  assert.deepEqual(await get("?id=abc"), [400, { error: "id" }]);
  assert.deepEqual(await get(""), [400, { error: "id" }]);
});

test("印を読むのはマージに進む直前だけ。読めなければマージに進まずに待つが、直し・協議・人に回すことは止めない（PR #257 の ai-review の指摘）", () => {
  const d: Decision = { action: "merge", reason: "2社とも直すべき指摘なし" };
  assert.deepEqual(mergeGate(d, [], false, false), d);
  assert.equal(mergeGate(d, [], false, true).action, "human");
  assert.equal(mergeGate(d, ["supabase/schema.sql"], false, false).action, "human");
  assert.equal(mergeGate(d, [], true, false).action, "human");
  // 読めないときは、ほかに人に回す理由がなければ待つ（マージには進まない）
  assert.equal(mergeGate(d, [], false, null).action, "wait");
  // 守りの所・プロンプトで人に回すと決まっている PR は、読めなくても人に回す（印の理由は書かない。PR #257 の ai-review の指摘）
  for (const [prot, prompt] of [[["supabase/schema.sql"], false], [[], true]] as const) {
    const g = mergeGate(d, [...prot], prompt, null);
    assert.equal(g.action, "human");
    assert.doesNotMatch(g.reason, /人の承認が要る提案/);
  }
  // 見回りは、印を「マージしてよい」と決まったあとの1か所（finish）でだけ読み、協議のあとも同じところを通る
  const src = fs.readFileSync(new URL("../scripts/auto-merge.ts", import.meta.url), "utf8");
  assert.equal(src.match(/proposalNeedsHuman\(pr\.head\.ref\)/g)?.length, 1);
  assert.match(src, /const finish = async \(ok: Decision\)[\s\S]*?mergeGate\(ok, prot, prompt, await proposalNeedsHuman\(pr\.head\.ref\)\)/);
  assert.equal(src.match(/return finish\((d|after)\);/g)?.length, 2);
  assert.doesNotMatch(src, /mergeNow\(pr, link, (d|after)\)/); // マージは finish を通るものだけ
});
