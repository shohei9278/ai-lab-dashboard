import { NextResponse } from "next/server";
import { getLp, supabase } from "@/lib/supabase";
import { isBotUa } from "@/lp/botUa";
import { depthValueOk } from "@/lp/playDepth";
import { parseToolError } from "@/lp/toolErrors";
import { lpEventsMissing } from "@/lp/lpEventsMissing";

// ページの中での動き（GA に送るのと同じイベント）を記録する。公開中の、今の版だけを数える
// play_time・results・result_kinds は、遊びの深さ（超えた区切りの秒・回・種類の数。lp/playDepth.ts）
const NAMES = new Set(["cta_click", "form_start", "section_view", "scroll_depth", "sign_up", "sign_up_error", "tool_use", "share", "play_time", "results", "result_kinds", "tool_error"]);
// tool_error は、ツールの中で起きたエラー（"TypeError.L123" の形。lp/toolErrors.ts）

export async function POST(req: Request) {
  // 人でない読み込みは記録せずに ok を返す（訪問と同じ見分け方。提案箱 #154）
  if (isBotUa(req.headers.get("user-agent"))) return NextResponse.json({ ok: true });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const slug = String(body.slug ?? "");
  const name = String(body.name ?? "");
  const visitorId = String(body.visitorId ?? "").slice(0, 64);
  const detail = String(body.detail ?? "").replace(/[^\w.-]/g, "").slice(0, 30);
  if (!NAMES.has(name) || !visitorId || !slug || !depthValueOk(name, detail) || (name === "tool_error" && !parseToolError(detail))) return NextResponse.json({ ok: false }, { status: 400 });
  const lp = await getLp(slug);
  if (!lp || lp.status !== "published" || Number(body.version) !== lp.version) return NextResponse.json({ ok: false }, { status: 400 });
  const { error } = await supabase()
    .from("lp_events")
    .upsert({ slug, version: lp.version, visitor_id: visitorId, name, detail }, { onConflict: "slug,version,visitor_id,name,detail,day", ignoreDuplicates: true });
  // 表をまだ作っていないときだけ、黙って捨てる（GA には送られている）。表の決まりで断られたなどは 500 にする
  // （前は、エラーの文に lp_events が入るだけで 200 で捨てていて、表の決まりが遊びの深さ・ツールのエラーを断っているのに気づけなかった。提案箱 #265）
  if (error) return NextResponse.json({ ok: false }, { status: lpEventsMissing(error) ? 200 : 500 });
  return NextResponse.json({ ok: true });
}
