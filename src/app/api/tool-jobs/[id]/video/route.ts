import { NextResponse } from "next/server";
import { db, type ApprovalRow } from "@/lib/db";
import { getProject } from "@/lib/loop";
import { ROUTINE_VIDEO_BYTES_MAX, acceptRoutineVideo, matchesCurrentTool, parseRoutineVideoMeta } from "@/lib/routineVideo";
import { labTokenOk } from "@/lib/toolRoutine";

// ツールを作ったルーティンが、手元で録って編集した遊ぶ様子の動画を入れる入口（段2。docs/design-routine-video.md・docs/routine-tool-build.md）
// 合言葉（LAB_TOOL_TOKEN）を Authorization: Bearer で送ったときだけ使える。[id] は開発待ちの番号（ツールを入れたあとも、同じ番号で入れる）
// POST multipart/form-data: video（mp4 のファイル）と meta（JSON の文字: version・toolHash・hook・caption・steps・seed・edit）
// - version と toolHash は ?file=status の project.lpVersion・project.toolHash（今の版のツールで録った動画だけ受け付ける。版が変わっていたら 409）
// - 形が合わない（1080×1920・20秒まで・音なし・9MB まで・h264）ときは 400 と理由を返す（直して入れ直せる）
// - 入れたら 201 と、AI の3コマの確かめの結果（ok・issues）を返す。ok でなければ、新作の初投稿には使わない（サーバーの自動の動画を使う）
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!labTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = db().prepare("SELECT * FROM approvals WHERE id = ?").get(Number((await params).id)) as ApprovalRow | undefined;
  if (!a || a.kind !== "dev") return new Response("Not found", { status: 404 });
  const p = getProject(a.project_id);
  if (!p || p.kind !== "tool") return new Response("Not found", { status: 404 });
  // 大きすぎる本文は、読む前に断る（Content-Length があるとき）
  const len = Number(req.headers.get("content-length") ?? 0);
  // 大きすぎるときも、ほかの形の不備と同じ 400（編集し直して入れ直せる。PR #532 の ai-review の指摘）
  if (len > ROUTINE_VIDEO_BYTES_MAX + 1_000_000) return NextResponse.json({ error: `動画は${ROUTINE_VIDEO_BYTES_MAX / 1e6}MBまでです（-crf を上げて小さくしてください）` }, { status: 400 });
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "multipart/form-data で、video（mp4）と meta（JSON）を送ってください" }, { status: 400 });
  }
  const video = form.get("video");
  const rawMeta = form.get("meta");
  if (!(video instanceof Blob) || typeof rawMeta !== "string") return NextResponse.json({ error: "video（mp4 のファイル）と meta（JSON の文字）を送ってください" }, { status: 400 });
  if (video.size > ROUTINE_VIDEO_BYTES_MAX) return NextResponse.json({ error: `動画は${ROUTINE_VIDEO_BYTES_MAX / 1e6}MBまでです（-crf を上げて小さくしてください）` }, { status: 400 });
  let metaJson: unknown;
  try { metaJson = JSON.parse(rawMeta); } catch { return NextResponse.json({ error: "meta が JSON として読めません" }, { status: 400 }); }
  const meta = parseRoutineVideoMeta(metaJson);
  if (typeof meta === "string") return NextResponse.json({ error: meta }, { status: 400 });
  // 今の版のツールで録った動画か（録っている間に、直して版が変わることがある）
  const stale = () => NextResponse.json({ error: `今の版（第${getProject(p.id)?.lp_version ?? p.lp_version}版）のツールと違います。?file=status の project.lpVersion と project.toolHash を読み直し、今の版で録り直してください` }, { status: 409 });
  if (!matchesCurrentTool(p.id, meta)) return stale();
  const r = await acceptRoutineVideo(p, Buffer.from(await video.arrayBuffer()), meta);
  if ("problems" in r) return NextResponse.json({ error: r.problems.join(" / "), problems: r.problems }, { status: 400 });
  if ("stale" in r) return stale();
  // ok: 新作の初投稿に使えるか（AI の確かめを通ったか）。skipped: AI がコマを見なかった理由（そのときは使わない）
  return NextResponse.json({ id: r.id, ok: r.usable, issues: r.check.issues, ...(r.check.skipped ? { skipped: r.check.skipped } : {}) }, { status: 201 });
}
