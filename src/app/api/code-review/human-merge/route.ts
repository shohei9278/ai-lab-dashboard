import { NextResponse } from "next/server";
import { proposalNeedsHumanMerge } from "@/lib/codeReview";

// 自動マージの見回り（scripts/auto-merge.ts）が、提案箱の提案に人の承認が要るかを読む（docs/design-idea-free.md の第1段）
// GET ?id=提案箱の番号 → { human: true | false }。提案がなければ 404（見回りはマージに進まずに待つ）
// 返すのは、人に回すかどうかだけ（提案の中身は返さない）。来訪者にも見える GET だが、見せてよい中身だけ
export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^\d{1,9}$/.test(raw)) return NextResponse.json({ error: "id" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  const human = proposalNeedsHumanMerge(Number(raw));
  if (human === null) return NextResponse.json({ error: "not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json({ human }, { headers: { "Cache-Control": "no-store" } });
}
