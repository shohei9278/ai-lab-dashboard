import { NextResponse } from "next/server";
import { getLp, supabase } from "@/lib/supabase";
import { ipOf } from "@/lib/ipMark";
import { answerToolShared } from "@/lib/toolSharedServer";
import { TOOL_SHARED_LIVE } from "@/lp/toolShared";

// みんなで共有する保存の頼み（window.labShared）に答える（toolSharedServer.ts。docs/design-tool-limits.md の ①）
// 書き込みと読み出しは Supabase の関数（shared_pick・shared_score・shared_players）が、止めるスイッチ・公開中の版・決まり・1日の回数を確かめて行う
// 関数がない・断られたときは、使えない・上限と答える

const num = (v: unknown) => (typeof v === "string" ? Number(v) : v);
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export async function POST(req: Request) {
  // 使えるようにしていないときは、中身を読まずに unavailable と答える
  if (!TOOL_SHARED_LIVE) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: { "Cache-Control": "no-store" } });
  const body = await req.json().catch(() => null);
  const answer = await answerToolShared(body, {
    live: TOOL_SHARED_LIVE,
    ip: ipOf(req),
    spec: async (slug, version) => {
      const lp = await getLp(slug).catch(() => null);
      return lp && lp.status === "published" && lp.version === version && lp.content.tool?.shared ? lp.content.tool.shared : null;
    },
    pick: async (r) => {
      const { data, error } = await supabase().rpc("shared_pick", { p_slug: r.slug, p_version: r.version, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_choice: r.choice });
      if (error) { console.error("tool-shared: pick", error.code); return null; }
      const d = data as { counts?: unknown; mine?: unknown } | null;
      const counts = Array.isArray(d?.counts) ? d.counts.map(num) : null;
      return counts && counts.every(nonNegInt) && nonNegInt(num(d?.mine)) ? { counts: counts as number[], mine: num(d?.mine) as number } : null;
    },
    score: async (r) => {
      const { data, error } = await supabase().rpc("shared_score", { p_slug: r.slug, p_version: r.version, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_value: r.value });
      if (error) { console.error("tool-shared: score", error.code); return null; }
      const d = data as { rank?: unknown; total?: unknown; best?: unknown } | null;
      const rank = num(d?.rank), total = num(d?.total), best = num(d?.best);
      return nonNegInt(rank) && nonNegInt(total) && typeof best === "number" && Number.isFinite(best) ? { rank, total, best } : null;
    },
    count: async (r) => {
      const { data, error } = await supabase().rpc("shared_players", { p_slug: r.slug, p_version: r.version });
      if (error) { console.error("tool-shared: count", error.code); return null; }
      const n = num(data);
      return nonNegInt(n) ? n : null;
    },
  });
  return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
}
