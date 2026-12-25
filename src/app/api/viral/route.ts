import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db";
import { deleteViral, queueViral, searchAll } from "@/lib/viralPosts";
import { deleteWant } from "@/lib/userWants";

// 話題の投稿: URLを受け付ける・消す・今すぐ検索する
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { urls?: unknown; deleteId?: unknown; deleteWantId?: unknown; action?: unknown; expect?: unknown };
  try {
    if (body.action === "search") {
      // 画面が見積もりに使った検索の条件が、今の設定と違えば検索しない（別の画面で変えた・保存されたか分からない ときに、見積もりより多く読まないように。PR #522 の ai-review の指摘）
      const s = getSettings();
      const e = (typeof body.expect === "object" && body.expect !== null ? body.expect : {}) as Record<string, unknown>;
      const now = { viralGameOnly: s.viralGameOnly, viralPerQuery: s.viralPerQuery, wantsPerQuery: s.wantsPerQuery };
      // 3つとも、型も含めてそろっていなければ検索しない（送らない古い画面・一部だけの送り方も断る。PR #522 の ai-review の指摘）
      if ((Object.keys(now) as (keyof typeof now)[]).some((k) => e[k] !== now[k])) return NextResponse.json({ error: "検索の設定が、この画面を開いたあとに変わっています。画面を読み直してから検索してください" }, { status: 409 });
      return NextResponse.json(await searchAll());
    }
    if (typeof body.deleteWantId === "number") {
      deleteWant(body.deleteWantId);
      return NextResponse.json({ ok: true });
    }
    if (typeof body.deleteId === "number") {
      deleteViral(body.deleteId);
      return NextResponse.json({ ok: true });
    }
    const urls = Array.isArray(body.urls) ? body.urls.filter((u): u is string => typeof u === "string") : [];
    if (!urls.length) return NextResponse.json({ error: "URLがありません" }, { status: 400 });
    return NextResponse.json({ added: queueViral(urls.slice(0, 50)) });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
