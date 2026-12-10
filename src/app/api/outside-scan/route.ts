import { NextResponse } from "next/server";
import { outsideScanRunning, startOutsideScanNow } from "@/lib/outsideScan";

// 週の外の調べものが動いている途中か（画面が終わるのを待つため。中身は返さない）
export async function GET() {
  return NextResponse.json({ running: outsideScanRunning() });
}

// 週の外の調べものを今すぐ動かす（運営者だけ。来訪者の POST は入口で 403。AIの費用がかかる）
export async function POST() {
  const blocked = startOutsideScanNow();
  // 動いている途中で断ったときは running を付ける（画面が終わるのを待てるように。PR #379 の ai-review の指摘）
  if (blocked) return NextResponse.json({ error: blocked, running: outsideScanRunning() }, { status: 409 });
  return NextResponse.json({ ok: true });
}
