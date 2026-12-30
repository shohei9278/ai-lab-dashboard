import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { playVideoPath, videoReadyNotice } from "../src/lib/playVideo";
import { VIDEO_ROUTINE_TEXT, startVideoRoutine } from "../src/lib/toolRoutine";

// 公開を承認したあとに、遊ぶ様子の動画だけをルーティンに撮ってもらう（12/30 に運営者が決めた。版ごとには撮らない。docs/design-video-before-publish.md）

const FIRE = "https://api.anthropic.com/v1/claude_code/routines/trig_01TOOLS/fire";
function configure() {
  process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL = FIRE;
  process.env.CLAUDE_TOOL_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_TOOL_TOKEN = "x".repeat(40);
}
const addProject = (version = 4) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, mode, aim, lp_version) VALUES ('剣', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'auto', 'spread', ?)").run(version).lastInsertRowid);
const addDev = (pid: number, status: string) => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload, status) VALUES (?, 'dev', '直す', 'r', '{}', ?)").run(pid, status).lastInsertRowid);
const fire = (calls: string[], ok = true) => (async (_url: string, init: RequestInit) => {
  calls.push(String(init.body));
  return ok ? new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_VIDEO" }), { status: 200 }) : new Response("ng", { status: 500 });
}) as unknown as typeof fetch;

test("動画だけ頼む: 今の版を入れた開発待ち（済み）の番号と版・依頼の印を渡し、同じ版は2回頼まない。起動に失敗したら印を戻す", async () => {
  configure();
  const pid = addProject();
  addDev(pid, "approved");
  const dev = addDev(pid, "approved");
  addDev(pid, "revised");
  const calls: string[] = [];
  const url = await startVideoRoutine(pid, { fetchImpl: fire(calls), now: Date.UTC(2026, 11, 30, 14, 0, 0) });
  assert.equal(url, "https://claude.ai/code/session_VIDEO");
  assert.equal(calls.length, 1);
  const text = (JSON.parse(calls[0]) as { text: string }).text;
  assert.match(text, new RegExp(VIDEO_ROUTINE_TEXT.replace(/[()（）]/g, ".")));
  assert.match(text, new RegExp(`開発待ちの番号: ${dev}\\n撮る版: 第4版\\n依頼の印: ${Date.UTC(2026, 11, 30, 14, 0, 0) / 1000}`));
  const row = db().prepare("SELECT video_routine_at, video_routine_version FROM projects WHERE id = ?").get(pid) as { video_routine_at: string; video_routine_version: number };
  assert.deepEqual(row, { video_routine_at: "2026-12-30 14:00:00", video_routine_version: 4 });
  assert.equal(await startVideoRoutine(pid, { fetchImpl: fire(calls) }), null, "同じ版は2回頼まない");
  assert.equal(calls.length, 1);
  // 起動に失敗したら、頼んだ印を戻す（見回りがサーバーで作る）
  const p2 = addProject();
  addDev(p2, "approved");
  assert.equal(await startVideoRoutine(p2, { fetchImpl: fire([], false) }), null);
  assert.deepEqual(db().prepare("SELECT video_routine_at, video_routine_version FROM projects WHERE id = ?").get(p2), { video_routine_at: null, video_routine_version: null });
  // 承認した版と今の版が違えば頼まない
  const p3 = addProject(6);
  addDev(p3, "approved");
  assert.equal(await startVideoRoutine(p3, { fetchImpl: fire(calls), version: 5 }), null);
  assert.equal(calls.length, 1);
  // 済んだ開発待ちがなければ頼まない
  assert.equal(await startVideoRoutine(addProject(), { fetchImpl: fire(calls) }), null);
});

test("動画だけ頼む: 承認したあとに使える動画ができたら、1つの版につき1回、確かめるよう知らせる。承認していない・確かめ済みなら知らせない", () => {
  const pid = addProject(5);
  const file = `play-${pid}-${Date.now()}000001.mp4`;
  fs.writeFileSync(playVideoPath(file)!, "x");
  const vid = Number(db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok, source) VALUES (?, 5, ?, '一言', 'c', '{}', '{}', 1, 'routine')").run(pid, file).lastInsertRowid);
  const notes = () => db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'video-ready'").pluck().all(pid) as string[];
  videoReadyNotice(pid);
  assert.deepEqual(notes(), [], "承認していない");
  db().prepare("UPDATE projects SET publish_at = '2026-12-31 10:00:00' WHERE id = ?").run(pid);
  videoReadyNotice(pid);
  videoReadyNotice(pid);
  assert.deepEqual(notes(), ["第5版の遊ぶ様子の動画ができました。案件の画面の動画で見て「この動画で公開する」を押すと、予約の時刻に公開します"]);
  db().prepare("UPDATE play_videos SET confirmed_at = datetime('now') WHERE id = ?").run(vid);
  const p2 = addProject(5);
  db().prepare("UPDATE projects SET publish_at = '2026-12-31 10:00:00' WHERE id = ?").run(p2);
  videoReadyNotice(p2);
  assert.equal((db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'video-ready'").pluck().get(p2) as number), 0, "動画がない");
});

test("動画だけ頼む: 手順書は、ツールを作る・直す依頼では動画を撮らず、「動画だけ撮る依頼」のときだけ撮る。様子に頼んだ印と版を出す", () => {
  const doc = readFileSync(new URL("../docs/routine-tool-build.md", import.meta.url), "utf8");
  assert.match(doc, /\*\*起動の文に「頼むこと: 動画だけ撮る」があるときは、下の「動画だけ撮る依頼」の手順で進めます（ツールは作らない・直さない）。\*\*/);
  assert.match(doc, /## 動画だけ撮る依頼（12\/30 に運営者が決めた）/);
  assert.match(doc, /8\. 遊ぶ様子の動画を撮ります（\*\*「動画だけ撮る依頼」のときだけ\*\*。ツールを作る・直す依頼では撮りません。/);
  assert.match(doc, /`project\.videoRoutineStamp` が起動の文の「依頼の印」と違う、または `project\.lpVersion` が起動の文の「撮る版」と違う/);
  const route = readFileSync(new URL("../src/app/api/tool-jobs/[id]/route.ts", import.meta.url), "utf8");
  assert.match(route, /videoRoutineStamp: p\.video_routine_at \? Math\.floor\(atMs\(p\.video_routine_at\) \/ 1000\) : null, videoRoutineVersion: p\.video_routine_version/);
});
