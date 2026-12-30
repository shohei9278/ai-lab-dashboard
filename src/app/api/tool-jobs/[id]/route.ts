import { after, NextResponse } from "next/server";
import { db, type ApprovalRow } from "@/lib/db";
import { approvedDeepData, designIssueFromRoutine, devPrototype, devRequestText, getProject, logEvent, startDevUpload, type Lp } from "@/lib/loop";
import { labTokenOk } from "@/lib/toolRoutine";
import { atMs } from "@/lib/routine";
import { toolHtmlForFix } from "@/lib/toolAi";
import { toolPageOf } from "@/lib/toolPage";
import { toolHashOf } from "@/lib/routineVideo";
import { assetsResponse } from "@/lib/toolAssets";
import { partResponse } from "@/lib/parts";
import { WantClosedError, approvalWants, generateWantedAssets, routineWants } from "@/lib/assetImages";

// 案件のツールを作るルーティン（クラウドの Claude Code）専用の入口（toolRoutine.ts・docs/routine-tool-build.md）
// 合言葉（LAB_TOOL_TOKEN）を Authorization: Bearer で送ったときだけ使える。[id] は開発待ちの番号
// できるのは、開発待ちの依頼文・データ・今のツールを読むことと、作ったツールを入れることと、入れたあとの様子を見ることだけ
// GET ?file=request（依頼文）/ assets（素材と見本の一覧）/ asset&name=名前（画像そのもの）/ data（承認したデータの JSON）/ tool（今のツールの HTML）/ lab-page（今の紹介ページの文と見た目の JSON）/ page（今のまわりのページの HTML）/ prototype（設計書のルーティンの試作の HTML）/ status（開発待ちと案件の様子）
// POST {"html": "...", "page": "..."}: ツールを入れる（page はツールのまわりのページ。依頼文で要るとした案件では必ず添える。紹介ページの文と見た目の lab-page も必ず添える。12/16 に運営者が決めた）。決まりに合わないときは 400 と理由を返す（直して入れ直せる）。入れたら、チェック・紹介ページづくりは裏で進める
// POST {"want_images": [...]}: 作る途中で足りない画像を頼む（画像AIで作る。1つの開発待ちで8枚まで）
// POST {"design_issue": "..."}: 設計書のとおりでは直せない穴を見つけたとき、ツールの代わりに理由を入れる。設計書のルーティンが直し、直った設計書で作り直しを頼む（1つの案件で1回だけ。loop.ts の designIssueFromRoutine）

function devApproval(id: string): ApprovalRow | undefined {
  const a = db().prepare("SELECT * FROM approvals WHERE id = ?").get(Number(id)) as ApprovalRow | undefined;
  return a?.kind === "dev" ? a : undefined;
}

const text = (body: string, type = "text/plain") => new Response(body, { headers: { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" } });

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!labTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = devApproval((await params).id);
  if (!a) return new Response("Not found", { status: 404 });
  const p = getProject(a.project_id);
  if (!p) return new Response("Not found", { status: 404 });
  const url = new URL(req.url);
  const file = url.searchParams.get("file");
  // 素材と見本の一覧（?file=assets）と、画像そのもの（?file=asset&name=名前）。作る側が目で見てから作る（docs/design-tool-assets-2.md）
  const assets = await assetsResponse(p.id, url);
  if (assets) return assets;
  // 部品集の部品（?file=part&name=名前。見た目の練習で、運営者が合格にした作り方。parts.ts）
  const part = partResponse(url);
  if (part) return part;
  if (file === "request") {
    const payload = JSON.parse(a.payload ?? "{}") as { design?: string; instruction?: string | null };
    return text(devRequestText(p.id, payload.design ?? "", payload.instruction ?? null, true));
  }
  if (file === "data") {
    const d = approvedDeepData(p.id);
    return d ? text(JSON.stringify(d.rows), "application/json") : new Response("Not found", { status: 404 });
  }
  if (file === "tool") {
    const html = p.lp ? (JSON.parse(p.lp) as Lp).tool?.html : undefined;
    // 添えてある AI への指示があれば、入れるときと同じ形で付ける（toolAi.ts）
    return html ? text(toolHtmlForFix(p.id, html)) : new Response("Not found", { status: 404 });
  }
  // 入れたツールの HTML を、ダッシュボードが持っているそのままの形で読む（?file=status の toolHash は、この文字の SHA-256。遊ぶ様子の動画を録るときに使う。docs/routine-tool-build.md）
  // AI への指示などは付けない（?file=tool は、直すときのために付ける）。読むための部品なので、文字として返す
  if (file === "tool-raw") {
    const html = p.lp ? (JSON.parse(p.lp) as Lp).tool?.html : undefined;
    return html ? new Response(html, { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } }) : new Response("Not found", { status: 404 });
  }
  // 直すときに、今の紹介ページを読む（入れるときに lab-page はツールから除くため、?file=tool では読めない）
  if (file === "lab-page") {
    const lp = p.lp ? (JSON.parse(p.lp) as Lp) : undefined;
    return lp?.tool ? text(JSON.stringify(toolPageOf(lp)), "application/json") : new Response("Not found", { status: 404 });
  }
  if (file === "page") {
    const html = p.lp ? (JSON.parse(p.lp) as Lp).page?.html : undefined;
    // 読むための部品なので、ダッシュボードの上で動かないよう、文字として返す
    return html ? new Response(html, { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } }) : new Response("Not found", { status: 404 });
  }
  if (file === "prototype") {
    const proto = devPrototype(p.id);
    // 読むための部品なので、ダッシュボードの上で動かないよう、文字として返す
    return proto ? new Response(proto, { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" } }) : new Response("Not found", { status: 404 });
  }
  if (file === "status") {
    // 入れたあと、チェック・動作の確かめ・紹介ページづくりがどこまで進んだか（案件の今の判断待ちと、新しい経過）
    const pending = db().prepare("SELECT kind, proposal FROM approvals WHERE project_id = ? AND status = 'pending' ORDER BY id").all(p.id) as { kind: string; proposal: string }[];
    const events = db().prepare("SELECT at, kind, message FROM events WHERE project_id = ? AND at >= ? ORDER BY id DESC LIMIT 15").all(p.id, a.created_at) as { at: string; kind: string; message: string }[];
    // toolHash: 今の版のツールの HTML のハッシュ（遊ぶ様子の動画を入れるときに、meta に添えて返す。video/route.ts）
    // videoNote: 運営者が書いた動画の指示（見せ場・終わり方。動画を録るときに従う。12/29 に運営者が決めた）
    // videoRoutineStamp・videoRoutineVersion: 動画だけを頼んだ依頼の印と版（起動の文の「依頼の印」と違えば、別の依頼に置き換わったので終える。12/30 に運営者が決めた）
    const html = p.lp ? (JSON.parse(p.lp) as Lp).tool?.html : undefined;
    // approval.stopped: 運営者が作業を中断した（区切りで終える）。approval.routineStamp: いま頼んでいる依頼の印（起動の文の「依頼の印」と違えば、別の依頼に置き換わったので終える。12/30 に運営者が決めた）
    return NextResponse.json({ approval: { id: a.id, status: a.status, stopped: !!a.routine_stopped_at, routineStamp: a.routine_at ? Math.floor(atMs(a.routine_at) / 1000) : null }, wants: approvalWants(a.id), project: { id: p.id, stage: p.stage, lpVersion: p.lp_version, publicVersion: p.public_version, toolHash: html ? toolHashOf(html) : null, videoNote: p.video_note?.trim() || null, videoRoutineStamp: p.video_routine_at ? Math.floor(atMs(p.video_routine_at) / 1000) : null, videoRoutineVersion: p.video_routine_version }, pending, events }, { headers: { "Cache-Control": "no-store" } });
  }
  return new Response("Bad request", { status: 400 });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!labTokenOk(req.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
  const a = devApproval((await params).id);
  // もう開発待ちでない（人が先に入れた・見送った・入れ終わった）ものは 404（ルーティンは入れ直さずに終える。PR #130 の ai-review の指摘）
  if (!a || a.status !== "pending") return new Response("Not found", { status: 404 });
  // 運営者が作業を中断したものは、入れさせない（ルーティンは作業を終える。12/30 に運営者が決めた）
  if (a.routine_stopped_at) return NextResponse.json({ error: "運営者がこの作業を中断しました。入れずに作業を終えてください" }, { status: 409 });
  const body = (await req.json().catch(() => ({}))) as { html?: unknown; page?: unknown; design_issue?: unknown; want_images?: unknown };
  // 作る途中で足りない画像を頼む（画像AIで作り、素材・見本に入る。?file=status の wants と ?file=assets で、できたかを見る。docs/design-tool-assets-2.md の段2）
  if (body.want_images !== undefined) {
    if (body.html !== undefined || body.page !== undefined || body.design_issue !== undefined) return NextResponse.json({ error: "want_images は、ほかの項目と分けて送ってください" }, { status: 400 });
    let names: { id: number; name: string }[];
    try {
      names = routineWants(a.project_id, a.id, body.want_images).map((w) => ({ id: w.id, name: w.name }));
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: e instanceof WantClosedError ? 404 : 400 });
    }
    const made = generateWantedAssets().catch((e) => logEvent(a.project_id, "system", "asset-want", `頼まれた画像を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
    try { after(() => made); } catch { void made; }
    return NextResponse.json({ accepted: true, wantImages: names }, { status: 202 });
  }
  if (body.design_issue !== undefined) {
    if (body.html !== undefined || body.page !== undefined) return NextResponse.json({ error: "html と design_issue は、どちらか一方だけを送ってください" }, { status: 400 });
    let back: Promise<void>;
    try {
      back = designIssueFromRoutine(a.id, typeof body.design_issue === "string" ? body.design_issue : "");
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
    const done = back.catch((e) => logEvent(a.project_id, "system", "background-error", `設計書を直す依頼に失敗しました: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
    try { after(() => done); } catch { void done; }
    return NextResponse.json({ accepted: true, designIssue: true }, { status: 202 });
  }
  let job: Promise<void>;
  try {
    job = startDevUpload(a.id, typeof body.html === "string" ? body.html : "", "Claude Code（ルーティン）", { pageHtml: body.page, requirePage: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
  const done = job.catch((e) => logEvent(a.project_id, "system", "background-error", `ルーティンが入れたツールの取り込みに失敗しました: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
  try {
    after(() => done);
  } catch {
    void done;
  }
  return NextResponse.json({ accepted: true }, { status: 202 });
}
