import "server-only";
import { NextResponse } from "next/server";
import { apiKeyPresence } from "@/lib/toolApiKeys";

// 外部の API の鍵の変数が入っているかを、ダッシュボードにだけ返す（toolApiKeys.ts）
export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const r = apiKeyPresence(req.headers.get("authorization"), body, process.env);
  return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
