import { NextResponse } from "next/server";
import { liveSnapshot } from "@/lib/live";

export const dynamic = "force-dynamic";

// ホームのライブの欄が数秒ごとに読みに来る
// （練習用の「アイデア出しを見る」と仮テストを始めるPOSTは、呼ぶ画面がなくなったので消した。AIを呼ぶ指示は、ライブの欄の指示のボタンから）
// version: いま動いている版（Railway が渡すコミット番号）。本番の確認（smoke.yml）が、main の最新が本番に出ているかを、これで見る
// （Railway の GitHub のデプロイ記録が「進行中」のまま止まり、本番は新しい版なのに確認が失敗し続けたため。12/4 に運営者が直すと決めた）
export async function GET(req: Request) {
  return NextResponse.json(
    { ...liveSnapshot({ guest: req.headers.get("x-viewer") !== "owner" }), version: process.env.RAILWAY_GIT_COMMIT_SHA || null },
    { headers: { "Cache-Control": "no-store" } },
  );
}
