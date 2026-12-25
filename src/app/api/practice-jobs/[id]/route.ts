import fs from "node:fs";
import { after, NextResponse } from "next/server";
import { logEvent } from "@/lib/loop";
import { labTokenOk } from "@/lib/toolRoutine";
import { partResponse } from "@/lib/parts";
import { PracticeGone, getTopic, judgePractice, practiceFile, practiceRequestText, submitPractice, topicRefs, topicResults } from "@/lib/practice";
import { TOOL_IMAGE_NAME } from "../../../../../lp-site/src/lp/content";

// 見た目の練習の入口（ツールを作るルーティンが、起動の文の「練習の番号」で使う。practice.ts・docs/routine-practice.md）
// 合言葉は、ツールの入口と同じ LAB_TOOL_TOKEN（Authorization: Bearer）。[id] は練習の番号
// GET ?file=request（依頼文）/ assets（見本の一覧）/ asset&name=名前（見本の画像）/ part&name=名前（部品集の部品）/ last（前の練習の見本のページ）/ status（今の様子）
// POST {"html", "shots", "recipe", "rounds"}: 結果を入れる（入れたら、ダッシュボードの AI が見本と見比べる）

const text = (body: string, type = "text/plain") => new Response(body, { headers: { "Content-Type": `${type}; charset=utf-8`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!labTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const t = getTopic(Number((await params).id));
  if (!t) return new Response("Not found", { status: 404 });
  const url = new URL(req.url);
  const file = url.searchParams.get("file");
  const part = partResponse(url);
  if (part) return part;
  if (file === "request") return text(practiceRequestText(t));
  if (file === "assets") return Response.json(topicRefs(t.id).map((r) => ({ name: r.name, note: r.note, type: r.type, bytes: r.bytes })), { headers: { "Cache-Control": "no-store" } });
  if (file === "asset") {
    const name = url.searchParams.get("name") ?? "";
    if (!TOOL_IMAGE_NAME.test(name)) return new Response("Bad request", { status: 400 });
    const r = topicRefs(t.id).find((x) => x.name === name);
    const f = r ? practiceFile(t.id, r.file) : null;
    if (!f) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(fs.readFileSync(f.path)), { headers: { "Content-Type": f.type, "Content-Disposition": `attachment; filename="${r!.file}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } });
  }
  // 前の練習の見本のページ（やり直しのとき、土台にする。読むための部品なので文字として返す）
  if (file === "last") {
    const last = topicResults(t.id)[0];
    return last ? text(last.html) : new Response("Not found", { status: 404 });
  }
  if (file === "status") {
    const last = topicResults(t.id)[0];
    return NextResponse.json({ topic: { id: t.id, status: t.status }, last: last ? { id: last.id, at: last.at, judge: last.judge, decision: last.decision } : null }, { headers: { "Cache-Control": "no-store" } });
  }
  return new Response("Bad request", { status: 400 });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!labTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const id = Number((await params).id);
  const body = (await req.json().catch(() => null)) as unknown;
  let resultId: number;
  try {
    resultId = await submitPractice(id, body);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: e instanceof PracticeGone ? 404 : 400 });
  }
  const judged = judgePractice(resultId).catch((e) => logEvent(null, "system", "practice-judge", `見た目の練習の見比べに失敗しました: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
  try { after(() => judged); } catch { void judged; }
  return NextResponse.json({ accepted: true, resultId }, { status: 202 });
}
