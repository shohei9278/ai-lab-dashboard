import { NextResponse } from "next/server";
import { DataCheckError, DataJobGone, dataJobOk, dataRequestText, dataTokenOk, prevRowsOf, submitRoutineData } from "@/lib/dataRoutine";
import { db, type ApprovalRow } from "@/lib/db";

// 案件のデータを作るルーティン（クラウドの Claude Code）専用の入口（dataRoutine.ts・docs/routine-data-build.md）
// 合言葉（LAB_DATA_TOKEN）を Authorization: Bearer で送ったときだけ使える。[id] はデータの番号（データの確認待ちの番号）
// 合言葉に加えて、頼むときに渡した合い札を X-Job-Key で送る。合い札が合わない依頼（まだ頼んでいない・別の依頼・頼み直したあとの前の作業）には届かない
// できるのは、クラウドに頼んだ確認待ちの依頼文（?prev=1 なら、修正を指示された前の版のデータ）を読むことと、データの下書きを1回入れることだけ。入れたデータは、人が承認するまで使われない
// ほかの案件・ツール・公開には触れない（外のサイトを読むルーティンなので、ツール用の合言葉と分けている）

const BODY_MAX = 5_000_000; // 本文の大きさの上限（バイト。中身の文字数の上限は submitRoutineData で確かめる）
const tooBig = () => NextResponse.json({ error: `本文は${BODY_MAX.toLocaleString("en-US")}バイトまでです` }, { status: 413 });

// 本文を、上限まで読む。超えたら、残りを読まずに null を返す（大きな本文を全部ためないように）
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

const job = (id: string, req: Request): ApprovalRow | null => {
  const a = /^\d{1,9}$/.test(id) ? (db().prepare("SELECT * FROM approvals WHERE id = ? AND kind = 'data' AND status = 'pending'").get(Number(id)) as ApprovalRow | undefined) : undefined;
  return a && dataJobOk(a, req.headers.get("x-job-key")) ? a : null;
};

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = job((await params).id, req);
  if (!a) return new Response("Not found", { status: 404 });
  if (new URL(req.url).searchParams.get("prev") === "1") {
    const rows = prevRowsOf(a);
    return rows ? NextResponse.json({ rows }, { headers: { "Cache-Control": "no-store" } }) : new Response("Not found", { status: 404 });
  }
  return new Response(dataRequestText(a), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = job((await params).id, req);
  if (!a) return new Response("Not found", { status: 404 });
  const text = await readBody(req);
  if (text === null) return tooBig();
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "JSON として読めませんでした" }, { status: 400 }); }
  try {
    return NextResponse.json({ accepted: true, ...submitRoutineData(a, body) }, { status: 202 });
  } catch (e) {
    if (e instanceof DataJobGone) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof DataCheckError) return NextResponse.json({ error: e.message, problems: e.problems }, { status: 400 });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
