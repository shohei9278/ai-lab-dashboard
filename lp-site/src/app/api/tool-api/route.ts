import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { ipOf } from "@/lib/ipMark";
import { visitorOf } from "@/lib/visitorCookie";
import { TOOL_API_FETCH, answerToolApi, type ApprovedApi } from "@/lib/toolApiServer";
import { fetchApi } from "@/lib/toolApiFetch";
import { TOOL_API_IP_DAY_MAX, TOOL_API_LIVE, TOOL_API_PAID_DAY_JPY, TOOL_API_VISITOR_DAY_MAX, isApiKeyVar, toolApiNamesOf, toolApiSpecOf, type ToolApiReason } from "@/lp/toolApi";

// 外部の API を使うツールの頼み（window.labApi.call）に、提供元を代わりに呼んで答える（toolApiServer.ts。docs/design-tool-limits.md の ②）
// 承認した決まりは Supabase の tool_api_specs（ダッシュボードが承認のときに書く）から読む。鍵は Vercel の変数（LAB_API_KEY_<案件番号>_<番号>）にだけ置く
// 枠を取るのと精算は Supabase の関数（reserve_tool_api・settle_tool_api）が、止めるスイッチ・公開中の版・1日の回数とお金を確かめて行う
export const maxDuration = 30;

const reasonOf = (status: unknown): ToolApiReason => (status === "limit" || status === "unavailable" || status === "invalid" ? status : "failed");

async function approved(slug: string, version: number, name: string): Promise<ApprovedApi | null> {
  const lp = await supabase().from("lps").select("project_id, version, status, api:content->tool->api").eq("slug", slug).maybeSingle();
  const row = lp.data as { project_id: number; version: number; status: string; api: unknown } | null;
  if (lp.error || !row || row.status !== "published" || row.version !== version) return null;
  // 公開の中身に、そのツールで承認した名前として入っているものだけ（ダッシュボードが公開のときに入れる）
  if (!toolApiNamesOf(row.api)?.includes(name)) return null;
  const s = await supabase().from("tool_api_specs").select("spec, rev, key_var").eq("project_id", row.project_id).eq("name", name).maybeSingle();
  const r = s.data as { spec: unknown; rev: unknown; key_var: unknown } | null;
  if (s.error || !r) return null;
  // 書いてある決まりも、もう一度確かめる（形がおかしければ使わない）
  const spec = toolApiSpecOf(r.spec);
  if (typeof spec === "string" || spec.name !== name || typeof r.rev !== "number" || !Number.isSafeInteger(r.rev)) return null;
  const keyVar = r.key_var === null ? null : isApiKeyVar(r.key_var) ? r.key_var : undefined;
  if (keyVar === undefined || (spec.key && !keyVar)) return null;
  return { projectId: row.project_id, spec, rev: r.rev, keyVar };
}

async function handle(req: Request): Promise<Response> {
  // 使えるようにしていないときは、中身を読まずに unavailable と答える
  if (!TOOL_API_LIVE) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: { "Cache-Control": "no-store" } });
  const raw = await req.json().catch(() => null);
  // ブラウザの番号は、本文の番号ではなく、サーバーが発行して確かめた番号（Cookie）を使う（visitorCookie.ts）
  const visitor = visitorOf(req);
  if (!visitor) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: { "Cache-Control": "no-store" } });
  // 頼みは、すでに持っている正しい Cookie があるときだけ（Cookie は /api/tool-visitor でだけ発行する）
  if (visitor.fresh) return NextResponse.json({ ok: false, reason: "failed", visitor: "missing" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw, visitorId: visitor.id } : raw;
  const answer = await answerToolApi(body, {
    live: TOOL_API_LIVE,
    ip: ipOf(req),
    approved: (slug, version, name) => approved(slug, version, name).catch(() => null),
    key: (keyVar) => (isApiKeyVar(keyVar) ? process.env[keyVar]?.trim() || null : null),
    // 鍵の印は、サーバーだけが持つ値で混ぜる（ためた結果の表に、鍵から戻せる値を置かない）
    keyMark: (value) => crypto.createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").update(`tool-api-key|${value}`).digest("hex").slice(0, 32),
    cacheGet: async (r) => {
      const { data, error } = await supabase().rpc("get_tool_api_cache", { p_slug: r.slug, p_version: r.version, p_name: r.name, p_project_id: r.approved.projectId, p_rev: r.approved.rev, p_spec: r.approved.spec, p_key_var: r.approved.keyVar, p_key: r.key });
      if (error) { console.error("tool-api: cache-get", error.code); return "miss"; }
      const d = data as { status?: unknown; data?: unknown } | null;
      if (d?.status === "unavailable") return "unavailable";
      return d?.status === "hit" && d.data && typeof d.data === "object" && !Array.isArray(d.data) ? { hit: d.data as Record<string, unknown> } : "miss";
    },
    cachePut: async (key, data, seconds) => {
      const { error } = await supabase().from("tool_api_cache").upsert({ key, data, expires_at: new Date(Date.now() + seconds * 1000).toISOString() });
      if (error) console.error("tool-api: cache", error.code);
    },
    reserve: async (r) => {
      const { data, error } = await supabase().rpc("reserve_tool_api", { p_slug: r.slug, p_version: r.version, p_name: r.name, p_project_id: r.approved.projectId, p_rev: r.approved.rev, p_spec: r.approved.spec, p_key_var: r.approved.keyVar, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay, p_visitor_max: TOOL_API_VISITOR_DAY_MAX, p_ip_max: TOOL_API_IP_DAY_MAX, p_paid_day_max: TOOL_API_PAID_DAY_JPY });
      if (error) { console.error("tool-api: reserve", error.code); return "failed"; }
      const d = data as { status?: unknown; id?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      const id = typeof d.id === "string" ? Number(d.id) : d.id;
      return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : "failed";
    },
    settle: async (id, sent) => {
      const { error } = await supabase().rpc("settle_tool_api", { p_id: id, p_sent: sent });
      if (error) console.error("tool-api: settle", error.code);
    },
    fetch: (url, headers) => fetchApi(url, headers, TOOL_API_FETCH),
    // 訪問者の引数と提供元の答えはログに出さない（種類だけ）
    log: (msg) => console.error(msg),
  });
  return NextResponse.json(answer, { headers: { "Cache-Control": "no-store" } });
}

// 中で思わぬ失敗（例外）が起きても、決まった形（failed）で答える（入力の中身はログに出さない）
export async function POST(req: Request) {
  try {
    return await handle(req);
  } catch (e) {
    console.error("tool-api: unexpected", e instanceof Error ? e.name : "error");
    return NextResponse.json({ ok: false, reason: "failed" }, { headers: { "Cache-Control": "no-store" } });
  }
}
