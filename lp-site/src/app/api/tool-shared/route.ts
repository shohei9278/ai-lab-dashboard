import { NextResponse } from "next/server";
import { getLp, supabase } from "@/lib/supabase";
import { ipOf } from "@/lib/ipMark";
import { visitorOf } from "@/lib/visitorCookie";
import { answerToolShared } from "@/lib/toolSharedServer";
import { TOOL_SHARED_LIVE, sharedOpWrites, type ToolSharedReason } from "@/lp/toolShared";

// みんなで共有する保存の頼み（window.labShared）に答える（toolSharedServer.ts。docs/design-tool-limits.md の ①）
// 書き込みと読み出しは Supabase の関数（shared_pick・shared_score・shared_players・shared_answers・shared_tally）が、止めるスイッチ・公開中の版・決まり・1日の回数を確かめて行う
// 関数が断ったときは、その理由（上限・使えない・決まりに合わない）を、関数がない・予期しない失敗は failed と答える

const num = (v: unknown) => (typeof v === "string" ? Number(v) : v);
// 設問ごとの人数が文字で来るときは、空でない10進の整数の表記だけを数にする（空文字が 0 人になるのを防ぐ。スコアは小数や負の数もあるので num のまま。PR #311 の ai-review の指摘）
const countOf = (v: unknown) => (typeof v === "string" ? (/^[0-9]+$/.test(v) ? Number(v) : NaN) : v);
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
// 設問ごと・選択肢ごとの人数（Supabase の関数の答え。数が文字で来ることもあるので数にそろえる）。形が違えば null
const gridOf = (v: unknown): number[][] | null => {
  if (!Array.isArray(v)) return null;
  const g = v.map((r) => (Array.isArray(r) ? r.map(countOf) : null));
  return g.every((r) => r !== null && r.every(nonNegInt)) ? (g as number[][]) : null;
};
// Supabase の関数が断った理由を、枠に返す理由にする（stale: 印の日付が今日でない・知らない理由は failed）
const reasonOf = (status: unknown): ToolSharedReason => (status === "limit" || status === "unavailable" || status === "invalid" ? status : "failed");

async function handle(req: Request): Promise<Response> {
  // 使えるようにしていないときは、中身を読まずに unavailable と答える
  if (!TOOL_SHARED_LIVE) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: { "Cache-Control": "no-store" } });
  const raw = await req.json().catch(() => null);
  // ブラウザの番号は、本文の番号ではなく、サーバーが発行して確かめた番号（Cookie）を使う（visitorCookie.ts）
  const visitor = visitorOf(req);
  if (!visitor) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: { "Cache-Control": "no-store" } });
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw, visitorId: visitor.id } : raw;
  // 書き込み（pick・score）は、すでに持っている正しい Cookie があるときだけ。初めて（Cookie がない・署名が合わない）なら断る。Cookie は /api/tool-visitor でだけ発行する（visitorCookie.ts）
  const op = (raw as { op?: { op?: unknown } } | null)?.op?.op;
  if (visitor.fresh && sharedOpWrites(op)) {
    // Cookie のせいで断ったことを、ふつうの失敗と区別して返す（ページは Cookie を受け取り直してから、もう一度頼む。PR #245 の ai-review の指摘）
    return NextResponse.json({ ok: false, reason: "failed", visitor: "missing" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  const answer = await answerToolShared(body, {
    live: TOOL_SHARED_LIVE,
    ip: ipOf(req),
    spec: async (slug, version) => {
      const lp = await getLp(slug).catch(() => null);
      return lp && lp.status === "published" && lp.version === version && lp.content.tool?.shared ? lp.content.tool.shared : null;
    },
    pick: async (r) => {
      const { data, error } = await supabase().rpc("shared_pick", { p_slug: r.slug, p_version: r.version, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_choice: r.choice });
      if (error) { console.error("tool-shared: pick", error.code); return "failed"; }
      const d = data as { status?: unknown; counts?: unknown; mine?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      const counts = Array.isArray(d.counts) ? d.counts.map(num) : null;
      return counts && counts.every(nonNegInt) && nonNegInt(num(d.mine)) ? { counts: counts as number[], mine: num(d.mine) as number } : "failed";
    },
    score: async (r) => {
      const { data, error } = await supabase().rpc("shared_score", { p_slug: r.slug, p_version: r.version, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_value: r.value });
      if (error) { console.error("tool-shared: score", error.code); return "failed"; }
      const d = data as { status?: unknown; rank?: unknown; total?: unknown; best?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      const rank = num(d.rank), total = num(d.total), best = num(d.best);
      return nonNegInt(rank) && nonNegInt(total) && typeof best === "number" && Number.isFinite(best) ? { rank, total, best } : "failed";
    },
    answers: async (r) => {
      const { data, error } = await supabase().rpc("shared_answers", { p_slug: r.slug, p_version: r.version, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_picks: r.picks });
      if (error) { console.error("tool-shared: answers", error.code); return "failed"; }
      const d = data as { status?: unknown; counts?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      const counts = gridOf(d.counts);
      return counts ? { counts, mine: r.picks } : "failed";
    },
    tally: async (r) => {
      const { data, error } = await supabase().rpc("shared_tally", { p_slug: r.slug, p_version: r.version });
      if (error) { console.error("tool-shared: tally", error.code); return "failed"; }
      const d = data as { status?: unknown; counts?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      return gridOf(d.counts) ?? "failed";
    },
    count: async (r) => {
      const { data, error } = await supabase().rpc("shared_players", { p_slug: r.slug, p_version: r.version });
      if (error) { console.error("tool-shared: count", error.code); return "failed"; }
      const d = data as { status?: unknown; players?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      const n = num(d.players);
      return nonNegInt(n) ? n : "failed";
    },
  });
  // Cookie を発行するのは /api/tool-visitor だけ（ここでは発行しない。タブをまたいで別の番号を配らないように。PR #245 の ai-review の指摘）
  return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
}

// 中で思わぬ失敗（例外）が起きても、決まった形（failed）で答える（入力の中身はログに出さない。PR #245 の ai-review の指摘）
export async function POST(req: Request) {
  try {
    return await handle(req);
  } catch (e) {
    console.error("tool-shared: unexpected", e instanceof Error ? e.name : "error");
    return NextResponse.json({ ok: false, reason: "failed" }, { headers: { "Cache-Control": "no-store" } });
  }
}
