import { NextResponse } from "next/server";
import { GuardError } from "@/lib/ai";
import { addPost, deletePost, draftPosts, markPostDeleted, markPosted, setPostStats, updatePostText } from "@/lib/sns";
import { db } from "@/lib/db";
import { ignoreComment, sendReply, syncComments } from "@/lib/snsComments";
import { logEvent } from "@/lib/loop";
import { SNS_PLATFORMS } from "@/lib/growth";
import { isPostMedia } from "@/lib/postStats";

// SNS投稿の下書き・編集・投稿済みの記録
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const text = typeof body.text === "string" ? body.text : "";
  try {
    switch (body.action) {
      case "draft": {
        const count = Math.min(5, Math.max(1, Number(body.count) || 3));
        const hint = typeof body.hint === "string" ? body.hint.trim().slice(0, 300) : undefined;
        return NextResponse.json({ ids: await draftPosts(Number(body.projectId), count, hint || undefined) });
      }
      case "add":
        if (!text.trim()) throw new Error("本文を書いてください");
        return NextResponse.json({
          // media: 投稿に付けるもの（video / image / none。分からなければ空）。効いた手の集計の添付の型（提案箱 #175）
          // angle: 切り口（遊ぶ様子の動画の投稿文から作るときなど。40文字まで）。人の下書きとして入れる（AIの下書きにすると、自動投稿が動画なしで使ってしまう）
          id: addPost(Number(body.projectId), text.trim().slice(0, 1000), "human", typeof body.angle === "string" && body.angle.trim() ? body.angle.trim().slice(0, 40) : null, typeof body.platform === "string" && body.platform in SNS_PLATFORMS ? body.platform : "x", isPostMedia(body.media) ? body.media : null),
        });
      case "update":
        updatePostText(Number(body.id), text);
        return NextResponse.json({ ok: true });
      case "posted":
        markPosted(Number(body.id), text || undefined);
        return NextResponse.json({ ok: true });
      case "stats":
        setPostStats(Number(body.id), {
          postUrl: typeof body.postUrl === "string" ? body.postUrl : undefined,
          impressions: body.impressions === "" || body.impressions === null ? null : body.impressions === undefined ? undefined : Number(body.impressions),
        });
        return NextResponse.json({ ok: true });
      case "pause": {
        // この案件だけ、SNSへの自動投稿を止める・再開する
        const id = Number(body.projectId);
        const paused = body.paused === true;
        db().prepare("UPDATE projects SET sns_paused = ? WHERE id = ?").run(paused ? 1 : 0, id);
        logEvent(id, "human", "sns-pause", paused ? "この案件のSNSへの自動投稿を止めました" : "この案件のSNSへの自動投稿を再開しました");
        return NextResponse.json({ ok: true });
      }
      case "reply":
        return NextResponse.json({ url: await sendReply(Number(body.id), text) });
      case "ignore":
        ignoreComment(Number(body.id));
        return NextResponse.json({ ok: true });
      case "sync-comments":
        return NextResponse.json({ added: await syncComments() });
      case "delete":
        deletePost(Number(body.id));
        return NextResponse.json({ ok: true });
      case "removed":
        // SNS で消した投稿に印を付け、画面と数字の集計から外す
        markPostDeleted(Number(body.id));
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json({ error: "操作が不正です" }, { status: 400 });
    }
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: e instanceof GuardError ? 403 : 400 });
  }
}
