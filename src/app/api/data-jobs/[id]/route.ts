import { NextResponse } from "next/server";
import { dataRequestText, dataTokenOk, dataWait, submitRoutineData } from "@/lib/dataRoutine";
import { db, type ApprovalRow } from "@/lib/db";

// 案件のデータを作るルーティン（クラウドの Claude Code）専用の入口（dataRoutine.ts・docs/routine-data-build.md）
// 合言葉（LAB_DATA_TOKEN）を Authorization: Bearer で送ったときだけ使える。[id] はデータの番号（データの確認待ちの番号）
// できるのは、クラウドに頼んだ確認待ちの依頼文を読むことと、データの下書きを1回入れることだけ。入れたデータは、人が承認するまで使われない
// ほかの案件・ツール・公開には触れない（外のサイトを読むルーティンなので、ツール用の合言葉と分けている）

const BODY_MAX = 1_500_000;
const job = (id: string): ApprovalRow | null => {
  const a = /^\d{1,9}$/.test(id) ? (db().prepare("SELECT * FROM approvals WHERE id = ? AND kind = 'data' AND status = 'pending'").get(Number(id)) as ApprovalRow | undefined) : undefined;
  return a && dataWait(a.payload).waiting === "routine" ? a : null;
};

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = job((await params).id);
  if (!a) return new Response("Not found", { status: 404 });
  return new Response(dataRequestText(a), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = job((await params).id);
  if (!a) return new Response("Not found", { status: 404 });
  const text = await req.text();
  if (text.length > BODY_MAX) return NextResponse.json({ error: `本文は${BODY_MAX.toLocaleString("en-US")}文字までです` }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "JSON として読めませんでした" }, { status: 400 }); }
  try {
    return NextResponse.json({ accepted: true, ...submitRoutineData(a, body) }, { status: 202 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
