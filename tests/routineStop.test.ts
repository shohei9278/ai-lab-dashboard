import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings, type ApprovalRow } from "../src/lib/db";
import { autoToolRoutine, autoWork, routinesWorking, startToolRoutine, stopToolRoutine, toolRoutineView } from "../src/lib/toolRoutine";
import { autoDesignRoutine, designRoutineExtra, designStopView, queueDesignJob, resumeDesignJob, stopDesignJob, type DesignJob } from "../src/lib/designRoutine";
import { isStuck, getProject } from "../src/lib/loop";
import { GET as toolGET, POST as toolPOST } from "../src/app/api/tool-jobs/[id]/route";
import { GET as designGET } from "../src/app/api/design-jobs/[id]/route";

// ルーティンの作業の中断（12/30 に運営者が決めた。docs/design-routine-stop.md）

const TOOL_LAB = "t".repeat(40);
const DATA_LAB = "d".repeat(40);
function configure() {
  process.env.CLAUDE_TOOL_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01TOOLS/fire";
  process.env.CLAUDE_TOOL_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_TOOL_TOKEN = TOOL_LAB;
  process.env.CLAUDE_DESIGN_ROUTINE_FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01DESIGN/fire";
  process.env.CLAUDE_DESIGN_ROUTINE_TOKEN = "routine-secret";
  process.env.LAB_DATA_TOKEN = DATA_LAB;
  saveSettings({ toolRoutineAuto: true, killSwitch: false, toolRoutineConcurrent: 5, toolRoutinePerDay: 50 });
}
const addProject = (stage = "idea") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('スマホ', 't', 'p', 's', 'h', 'r', ?, 'claude', 'tool', 1, 'spread')").run(stage).lastInsertRowid);
const addDev = (pid: number) => Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'dev', '作る', 'r', ?)").run(pid, JSON.stringify({ design: "## 一言で\nスマホ", instruction: null })).lastInsertRowid);
const row = (id: number) => db().prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
const fires: string[] = [];
const fire = async (_url: string, init: RequestInit) => { fires.push(String(init.body)); return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_X" }), { status: 200 }); };
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });

test("ツールのルーティンの中断: 作業中だけ中断でき、中断したら作業中にも頼む順番にも入れず、入れようとしても断る。もう一度頼むと、すぐ頼めて前の依頼の印と違う", async () => {
  configure();
  const pid = addProject();
  const a = addDev(pid);
  assert.throws(() => stopToolRoutine(a), /いま作業していません/);
  await startToolRoutine(a, { fetchImpl: fire as typeof fetch });
  const firstText = fires.at(-1)!;
  assert.match(firstText, /依頼の印: \d+/);
  assert.ok(routinesWorking().some((w) => w.id === pid));
  stopToolRoutine(a);
  assert.throws(() => stopToolRoutine(a), /もう中断しています/);
  assert.ok(row(a).routine_stopped_at);
  assert.ok(!routinesWorking().some((w) => w.id === pid), "作業中に出さない");
  const v = toolRoutineView(row(a));
  assert.equal(v.working, false);
  assert.equal(v.retryable, true, "1時間を待たずに頼み直せる");
  assert.ok(v.stopped);
  assert.equal(autoWork(row(a)), false, "人の判断待ち");
  // 見回りは、中断したものを頼み直さない（頼み直しを使い切った知らせも出さない）
  const before = fires.length;
  await autoToolRoutine({ fetchImpl: fire as typeof fetch });
  assert.equal(fires.length, before);
  assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'tool-routine-gave-up'").pluck().get(pid), 0);
  // ルーティンが読む様子に、中断の印と依頼の印が出る。入れようとしても 409
  const auth = `Bearer ${TOOL_LAB}`;
  const st = await (await toolGET(new Request(`http://x/api/tool-jobs/${a}?file=status`, { headers: { authorization: auth } }), params(a))).json() as { approval: { stopped: boolean; routineStamp: number } };
  assert.equal(st.approval.stopped, true);
  assert.equal(`依頼の印: ${st.approval.routineStamp}`, firstText.match(/依頼の印: \d+/)![0]);
  const res = await toolPOST(new Request(`http://x/api/tool-jobs/${a}`, { method: "POST", headers: { authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ html: "<p>x</p>" }) }), params(a));
  assert.equal(res.status, 409);
  // もう一度頼むと、中断の印が消え、新しい依頼の印になる（前の作業は、印が違うので区切りで終える）
  await new Promise((r) => setTimeout(r, 1100));
  await startToolRoutine(a, { manual: true, fetchImpl: fire as typeof fetch });
  assert.equal(row(a).routine_stopped_at, null);
  const st2 = await (await toolGET(new Request(`http://x/api/tool-jobs/${a}?file=status`, { headers: { authorization: auth } }), params(a))).json() as { approval: { stopped: boolean; routineStamp: number } };
  assert.equal(st2.approval.stopped, false);
  assert.notEqual(`依頼の印: ${st2.approval.routineStamp}`, firstText.match(/依頼の印: \d+/)![0]);
  assert.equal(db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'routine-stop'").pluck().get(pid), 1);
});

test("設計書のルーティンの中断: 中断したら依頼は読めず（404）、止まった案件にもしない。そのまま・指示を足して頼み直せ、新しい依頼は前の指示のあとに足す", async () => {
  configure();
  const pid = addProject();
  assert.equal(designStopView(pid), null);
  assert.throws(() => stopDesignJob(pid, 999999), /もう中断できません/);
  const id = queueDesignJob(pid, { comment: "前の指示", prev: "## 一言で\n前の設計書", mock: false });
  assert.equal(designStopView(pid)?.state, "queued");
  fires.length = 0;
  await autoDesignRoutine({ fetchImpl: fire as typeof fetch });
  const key = fires.map((b) => (JSON.parse(b) as { text?: string }).text ?? b).join("\n").match(/合い札: (\S+)/)?.[1];
  assert.ok(key, "起動の文に合い札がある");
  const headers = { authorization: `Bearer ${DATA_LAB}`, "x-job-key": key! };
  assert.equal((await designGET(new Request(`http://x/api/design-jobs/${id}`, { headers }), params(id))).status, 200);
  assert.equal(designStopView(pid)?.state, "working");
  stopDesignJob(pid, id);
  assert.equal(designStopView(pid)?.state, "stopped");
  assert.equal((await designGET(new Request(`http://x/api/design-jobs/${id}`, { headers }), params(id))).status, 404, "中断したら、ルーティンは読めない");
  assert.equal(isStuck({ ...getProject(pid)!, publish_at: null }), false, "運営者の判断を待っているので、止まった案件にしない");
  // 見回りも頼み直さない
  fires.length = 0;
  await autoDesignRoutine({ fetchImpl: fire as typeof fetch });
  assert.equal(fires.length, 0);
  // 指示を足して頼み直す
  assert.throws(() => resumeDesignJob(pid, id, "あ".repeat(1501)), /1,500文字まで/);
  const id2 = resumeDesignJob(pid, id, "道具の使い方を決め打ちにしない");
  const j2 = db().prepare("SELECT * FROM design_jobs WHERE id = ?").get(id2) as DesignJob;
  assert.equal(j2.status, "waiting");
  assert.equal(j2.comment, "前の指示\n運営者が中断のあとに足した指示: 道具の使い方を決め打ちにしない");
  assert.equal(j2.prev, "## 一言で\n前の設計書");
  assert.equal((db().prepare("SELECT status FROM design_jobs WHERE id = ?").get(id) as { status: string }).status, "gone");
  // 古い画面の番号では、もう頼み直せない・新しい依頼を止められない（画面に出した依頼だけを操作する）
  assert.throws(() => resumeDesignJob(pid, id), /もうありません/);
  assert.throws(() => stopDesignJob(pid, id), /もう中断できません/);
  stopDesignJob(pid, id2);
  assert.equal(designStopView(pid)?.id, id2);
  // ルーティンへの依頼文に、区切りごとに読み直して 404 なら終える、がある
  assert.match(designRoutineExtra(), /区切り（調べ終えたとき・試作のあと・入れる前）ごとに、最初に読んだこの依頼の URL（GET）をもう一度読む。404 なら/);
});
