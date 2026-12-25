import { NextResponse } from "next/server";
import { dataTokenOk } from "@/lib/dataRoutine";
import { DesignJobGone, DesignPaused, designJob, designJobOk, designRequestText, reviewTool, submitRoutineDesign } from "@/lib/designRoutine";
import { wrapToolHtml } from "../../../../../lp-site/src/lp/toolHtml";
import { libsForHtml } from "../../../../../lp-site/src/lp/toolLibs";
import { assetsResponse } from "@/lib/toolAssets";
import { partResponse } from "@/lib/parts";

// 設計書を書くルーティン（クラウドの Claude Code）専用の入口（designRoutine.ts・docs/routine-design-build.md）
// 合言葉（LAB_DATA_TOKEN。データを作るルーティンと同じ）を Authorization: Bearer で、頼むときに渡した合い札を X-Job-Key で送ったときだけ使える
// できるのは、頼んだ依頼文を読むことと、設計書を1回入れることだけ。入れた設計書は、開発待ちになり、いつものチェックを通ってから公開の判断に進む

const BODY_MAX = 200_000; // 本文の大きさの上限（バイト）。設計書は6,000文字まで

// 本文を、上限まで読む。超えたら、残りを読まずに null を返す（大きな本文を全部ためないように。データの入口と同じ）
async function readBody(req: Request): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return null;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString("utf8");
    size += value.byteLength;
    if (size > BODY_MAX) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
}

const job = (id: string, req: Request) => {
  const j = /^\d{1,9}$/.test(id) ? designJob(Number(id)) : undefined;
  return designJobOk(j, req.headers.get("x-job-key")) ? j : null;
};

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const j = job((await params).id, req);
  if (!j) return new Response("Not found", { status: 404 });
  // 見直しの依頼だけ: ?file=tool（見直す版のツールの HTML）/ ?file=page（公開と同じ枠に、公開と同じデータ・画像で入れたページ）
  // どちらも、ダッシュボードの上で動かないよう、文字の添付として返す（ルーティンはファイルに保存して、ブラウザで開く）
  const url = new URL(req.url);
  const file = url.searchParams.get("file");
  // 素材と見本の一覧（?file=assets）と、画像そのもの（?file=asset&name=名前）。設計書を書く前に目で見る（docs/design-tool-assets-2.md）
  const assets = await assetsResponse(j.project_id, url);
  if (assets) return assets;
  // 部品集の部品（?file=part&name=名前。見た目の練習で、運営者が合格にした作り方。parts.ts）
  const part = partResponse(url);
  if (part) return part;
  if (file === "tool" || file === "page") {
    const t = reviewTool(j);
    if (!t) return new Response("Not found", { status: 404 });
    const body = file === "tool" ? t.html : wrapToolHtml(t.html, { data: t.data, fonts: t.fonts, illustration: t.illustration, images: t.images, files: t.files, libs: await libsForHtml(t.html) });
    return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename="review-${j.id}.${file === "tool" ? "txt" : "html"}"`, "Cache-Control": "no-store" } });
  }
  return new Response(designRequestText(j), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!dataTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const j = job((await params).id, req);
  if (!j) return new Response("Not found", { status: 404 });
  const text = await readBody(req);
  if (text === null) return NextResponse.json({ error: `本文は${BODY_MAX.toLocaleString("en-US")}バイトまでです` }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: "JSON として読めませんでした" }, { status: 400 }); }
  try {
    return NextResponse.json({ accepted: true, ...submitRoutineDesign(j, body) }, { status: 202 });
  } catch (e) {
    if (e instanceof DesignJobGone) return NextResponse.json({ error: e.message }, { status: 404 });
    if (e instanceof DesignPaused) return NextResponse.json({ error: e.message }, { status: 503 });
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
