import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { db } from "../src/lib/db";
import { outsideText } from "../src/lib/outside";
import { researchText } from "../src/lib/research";
import { meetingMaterial } from "../src/lib/weekly";

// 定例会議などに渡す外の声・調べたこと・提案に日付を付ける（11/30。直し済みの #113 と同じ問題を、古い声から #129 として出し直したため。運営者が直すと決めた）

test("外の声と調べたことに、いつのものかを付ける", () => {
  db().exec("DELETE FROM external_voices; DELETE FROM research");
  db().prepare("INSERT INTO external_voices (at, project_id, source, text) VALUES ('2026-11-26 03:00:00', NULL, 'owner', '#73 で丸を描く途中に画面がずれた')").run();
  db().prepare("INSERT INTO research (at, question, status, summary, done_at) VALUES ('2026-11-25 01:00:00', 'canvas とスクロールの競合', 'answered', 'モバイル全般で起きうる', '2026-11-25 02:00:00')").run();
  assert.match(outsideText(), /【声\d+】11-26・.*丸を描く途中/);
  assert.match(researchText(), /【調べもの\d+】11-25に調べた・問い: canvas/);
});

test("定例会議: 提案に入った日と、やった日を付け、やった提案と同じ問題は、やったあとの根拠があるときだけ出す決まりを渡す", () => {
  db().exec("DELETE FROM plan_requests");
  db().prepare("INSERT INTO plan_requests (title, how, why, source, target, status, created_at, decided_at) VALUES ('丸を描く途中のずれを防ぐ', 'h', 'w', 'review', 'system', 'done', datetime('now', '-4 days'), datetime('now', '-3 days'))").run();
  const m = meetingMaterial("2000-01-01");
  assert.match(m, /\d\d-\d\d 「丸を描く途中のずれを防ぐ」（仕組み向け）→ やった（\d\d-\d\d）/);
  const weekly = fs.readFileSync(new URL("../src/lib/weekly.ts", import.meta.url), "utf8");
  assert.match(weekly, /「やった」になっている提案と同じ問題は、やった日より後に起きた根拠/);
});
