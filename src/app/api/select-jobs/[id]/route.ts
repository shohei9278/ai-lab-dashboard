import { NextResponse } from "next/server";
import { dataTokenOk } from "@/lib/dataRoutine";
import { getSettings } from "@/lib/db";
import { SelectJobGone, SelectPaused, finishSelectJobs, selectJob, selectJobOk, selectRequestText, submitRoutineSelect } from "@/lib/selectRoutine";
import { PLAY_ID, PlayReadGone, PlayReadPaused, playJob, playRequestText, submitPlayRead } from "@/lib/playReads";

// 案を選ぶルーティン（クラウドの Claude Code）専用の入口（selectRoutine.ts・docs/routine-select-build.md）
// 番号の頭に r が付いたもの（r<見本の番号>）は、同じルーティンに頼んだ「遊びの作りの棚」の仕事（playReads.ts。保存してある指示を変えずに使うため、同じ入口で受ける）
// 合言葉（LAB_DATA_TOKEN。データを作るルーティンと同じ）を Authorization: Bearer で、頼むときに渡した合い札を X-Job-Key で送ったときだけ使える
// できるのは、頼んだ依頼文を読むことと、選考の結果を1回入れることだけ。入れた結果は、見回りが案件にする（推しは運営者の判断待ちに出す）

const BODY_MAX = 200_000; // 本文の大きさの上限（バイト）

// 本文を、上限まで読む。超えたら、残りを読まずに null を返す（大きな本文を全部ためないように。データの入口と同じ）
async function readBody(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString("utf8");
    size += value.byteLength;
    if (size > BODY_MAX) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
}

const job = (id: string, req: Request) => {
  const j = /^\d{1,9}$/.test(id) ? selectJob(Number(id)) : undefined;
  return selectJobOk(j, req.headers.get("x-job-key")) ? j : null;
};

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const id = (await params).id;
  // 緊急停止の間は、依頼文も渡さない（棚の仕事も同じ）
  if (PLAY_ID.test(id)) {
    const r = playJob(id, req.headers.get("x-job-key"));
    if (!r) return new Response("Not found", { status: 404 });
    if (getSettings().killSwitch) return NextResponse.json({ error: new SelectPaused().message }, { status: 503 });
    return new Response(playRequestText(r), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  const j = job(id, req);
  if (!j) return new Response("Not found", { status: 404 });
  // 緊急停止の間は、依頼文も渡さない（依頼と合い札は変えない。止めたのを解けば読める）
  if (getSettings().killSwitch) return NextResponse.json({ error: new SelectPaused().message }, { status: 503 });
  return new Response(selectRequestText(j), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const id = (await params).id;
  if (PLAY_ID.test(id)) return playPost(id, req);
  const j = job(id, req);
  if (!j) return new Response("Not found", { status: 404 });
  // 緊急停止の間は、本文を読む前に断る（依頼と合い札は変えない）
  if (getSettings().killSwitch) return NextResponse.json({ error: new SelectPaused().message }, { status: 503 });
  const text = await readBody(req);
  if (text === null) return NextResponse.json({ error: `本文は${BODY_MAX.toLocaleString("en-US")}バイトまでです` }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "JSON として読めませんでした" }, { status: 400 }); }
  try {
    const r = submitRoutineSelect(j, body);
    // すぐ案件にする（失敗しても、5分ごとの見回りがやり直す）
    void finishSelectJobs().catch(() => {});
    return NextResponse.json({ accepted: true, ...r }, { status: 202 });
  } catch (e) {
    if (e instanceof SelectJobGone) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof SelectPaused) return NextResponse.json({ error: e.message }, { status: 503 });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

// 遊びの作りの棚の結果を入れる（読めた / 遊べない）
async function playPost(id: string, req: Request): Promise<Response> {
  const r = playJob(id, req.headers.get("x-job-key"));
  if (!r) return new Response("Not found", { status: 404 });
  if (getSettings().killSwitch) return NextResponse.json({ error: new SelectPaused().message }, { status: 503 });
  const text = await readBody(req);
  if (text === null) return NextResponse.json({ error: `本文は${BODY_MAX.toLocaleString("en-US")}バイトまでです` }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "JSON として読めませんでした" }, { status: 400 }); }
  try {
    return NextResponse.json({ accepted: true, ...submitPlayRead(r, body) }, { status: 202 });
  } catch (e) {
    if (e instanceof PlayReadGone) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof PlayReadPaused) return NextResponse.json({ error: e.message }, { status: 503 });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
