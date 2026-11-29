import "server-only";
import crypto from "node:crypto";
import { jstDay } from "./toolAiServer";

// 接続元の印: 日本時間の日付と、サーバーだけが持つ値で混ぜた IP のハッシュ（IP そのものは残さない。日が替わると別の印になる）
// その場で AI（/api/tool-ai）とみんなで共有する保存（/api/tool-shared）で、1日の回数を数えるのに使う
// 印を作った日付も一緒に返し、予約・書き込みの日付と合うときだけ数える（日付の変わり目に、前の日の印で新しい日を数えない。PR #242 の ai-review の指摘）
// 日付が変わったあと、予約のときとダッシュボードの5分ごとの処理で消す（Supabase の purge_tool_ai_ip）。IP が分からなければ null
export function ipOf(req: Request): { hash: string; day: string } | null {
  const ip = (req.headers.get("x-forwarded-for")?.split(",")[0] ?? req.headers.get("x-real-ip") ?? "").trim();
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!ip || !secret) return null;
  const day = jstDay();
  return { hash: crypto.createHmac("sha256", secret).update(`tool-ai|${day}|${ip}`).digest("hex").slice(0, 32), day };
}
