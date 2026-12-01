import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { showcaseNumbers } from "../src/lib/showcaseNumbers";
import { showcaseProjects } from "../src/lib/showcase";
import { OWNER_IDEA } from "../src/lib/models";
import { GET } from "../src/app/api/showcase/numbers/route";

test("公開の数字: 概要ページを出す設定のときだけ、どのサイトからでも読める", async () => {
  saveSettings({ ...getSettings(), showcaseEnabled: false });
  assert.equal((await GET()).status, 404);
  saveSettings({ ...getSettings(), showcaseEnabled: true });
  const res = await GET();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const body = (await res.json()) as { totals: { ideas: number } };
  assert.equal(typeof body.totals.ideas, "number");
});

test("公開の数字: 数と短い区分だけを返し、提案や案件の題・中身は入れない", () => {
  db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status) VALUES ('ひみつの題', 'ひみつの中身', 'ひみつの理由', 'scene', 'system', 'done')").run();
  db().prepare("INSERT INTO plan_requests (title, how, source, target, status, note) VALUES ('返事なしの題', 'h', 'scene', 'system', 'declined', '30日返事がなかったので、自動で見送り')").run();
  const n = showcaseNumbers();
  const json = JSON.stringify(n);
  assert.ok(!json.includes("ひみつ"));
  assert.ok(n.improvements.aiDone >= 1);
  assert.ok(n.improvements.human > 0);
  assert.deepEqual(n.staff.map((m) => m.id).sort(), ["anthropic", "google", "openai"]);
  assert.ok(n.operations.some((o) => o.label === "AIの提案を承認・却下"));
});

test("公開の数字: 運営者の企画の案件は totals（AIの案）に入れず、owner にだけ数える。概要ページでは Claude の色を付けない", () => {
  const before = showcaseNumbers();
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, idea_model, public_slug, public_version) VALUES ('公開の数字の運営者の企画', 't', 'p', 's', 'h', 'r', 'live', 'claude-opus-5-5', 'tool', ?, 'nums-owner', 1)").run(OWNER_IDEA).lastInsertRowid);
  db().prepare("INSERT INTO metrics (project_id, day, visits, signups, source) VALUES (?, '2026-12-01', 30, 4, 'real')").run(id);
  const after = showcaseNumbers();
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.owner, {
    projects: before.owner.projects + 1, published: before.owner.published + 1,
    visits: before.owner.visits + 30, conversions: before.owner.conversions + 4,
  });
  const card = showcaseProjects().find((p) => p.id === id)!;
  assert.equal(card.author, null);
  assert.equal(card.authorLabel, "運営者の企画");
  assert.equal(card.owner, true);
});
