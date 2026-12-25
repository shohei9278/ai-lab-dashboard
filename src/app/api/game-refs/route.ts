import { NextResponse } from "next/server";
import { GAME_REF_IMAGE_BYTES_MAX, GAME_REF_SHOTS_MAX, addGameRefImages, deleteGameRef, queueGameRefUrls, readItchGames } from "@/lib/gameRefs";
import { savePlayReadByHand, startPlayRead } from "@/lib/playReads";

// ゲームの見本の棚: URL・画像を受け付ける・消す（運営者だけ。来た人の GET 以外は proxy.ts で断る）
// 画像は multipart（files に JPEG・PNG を GAME_REF_SHOTS_MAX 枚まで、title に名前）。それ以外は JSON（urls か deleteId）
export async function POST(req: Request) {
  if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
    const form = await req.formData().catch(() => null);
    if (!form) return NextResponse.json({ error: "画像を読めませんでした" }, { status: 400 });
    const files = form.getAll("files").filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f).slice(0, GAME_REF_SHOTS_MAX);
    if (files.some((f) => f.size > GAME_REF_IMAGE_BYTES_MAX)) return NextResponse.json({ error: `画像は1枚 ${GAME_REF_IMAGE_BYTES_MAX / 1_000_000}MB までです` }, { status: 400 });
    try {
      const images = await Promise.all(files.map(async (f) => ({ type: f.type, body: Buffer.from(await f.arrayBuffer()) })));
      const title = form.get("title");
      return NextResponse.json({ id: addGameRefImages(images, typeof title === "string" ? title : undefined) });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  const raw = (await req.json().catch(() => null)) as unknown;
  // 中身がオブジェクトでない（null・配列・数など）ときは、入力の間違いとして断る（PR #515 の ai-review の指摘）
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return NextResponse.json({ error: "送り方が違います" }, { status: 400 });
  const body = raw as { urls?: unknown; deleteId?: unknown; action?: unknown };
  // itch.io の人気・高評価のブラウザゲームを、今すぐ読む（ふだんは週1回の見回り。運営者が試すとき）
  if (body.action === "itch") return NextResponse.json(await readItchGames());
  // 遊びの作りを、いまルーティン「案を選ぶ」に読んでもらう（運営者が押したとき。1日の数は見ない。playReads.ts）
  if (body.action === "play-read") {
    try {
      return NextResponse.json({ ok: true, sessionUrl: await startPlayRead(Number((body as { id?: unknown }).id), { manual: true }) });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  // 手元で読んだ遊びの作りを入れる（運営者だけ。playReads.ts の savePlayReadByHand）
  if (body.action === "play-save") {
    try {
      // 見本の番号は、正の整数だけ受け付ける（"12abc"・1.5 などを数に直して別の見本に入れない。PR #549 の ai-review の指摘）
      const id = (body as { id?: unknown }).id;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return NextResponse.json({ error: "見本の番号（id）を整数で送ってください" }, { status: 400 });
      savePlayReadByHand(id, (body as { read?: unknown }).read);
      return NextResponse.json({ ok: true });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  }
  if (typeof body.deleteId === "number") {
    deleteGameRef(body.deleteId);
    return NextResponse.json({ ok: true });
  }
  const urls = Array.isArray(body.urls) ? body.urls.filter((u): u is string => typeof u === "string") : [];
  if (!urls.length) return NextResponse.json({ error: "URLがありません" }, { status: 400 });
  return NextResponse.json({ added: queueGameRefUrls(urls.slice(0, 50)) });
}
