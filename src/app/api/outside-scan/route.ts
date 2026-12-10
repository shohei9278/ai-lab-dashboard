import { NextResponse } from "next/server";
import { startOutsideScanNow } from "@/lib/outsideScan";

// 週の外の調べものを今すぐ動かす（運営者だけ。来訪者の POST は入口で 403。AIの費用がかかる）
export async function POST() {
  if (!startOutsideScanNow()) return NextResponse.json({ error: "動いている途中か、Claude の APIキーがないため動かせません" }, { status: 409 });
  return NextResponse.json({ ok: true });
}
