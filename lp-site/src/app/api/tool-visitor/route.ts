import { NextResponse } from "next/server";
import { visitorOf } from "@/lib/visitorCookie";

// その場で AI・みんなで共有する保存を使うツールのページが、開いたときに先に呼ぶ。ブラウザの番号の Cookie がなければ、ここで発行する（visitorCookie.ts）
// 書き込み（投票・スコア・AI への頼み）は、すでに持っている正しい Cookie があるときだけ受け付けるため（PR #245 の ai-review の指摘）
export async function POST(req: Request) {
  const visitor = visitorOf(req);
  const res = NextResponse.json({ ok: !!visitor }, { headers: { "Cache-Control": "no-store" } });
  if (visitor?.setCookie) res.headers.append("Set-Cookie", visitor.setCookie);
  return res;
}
