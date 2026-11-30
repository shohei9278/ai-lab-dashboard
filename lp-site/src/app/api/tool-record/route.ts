import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { ipOf } from "@/lib/ipMark";
import { visitorOf } from "@/lib/visitorCookie";
import { answerToolRecord } from "@/lib/toolRecordServer";
import { TOOL_RECORD_IP_DAY_MAX, TOOL_RECORD_KEEP_DAYS, TOOL_RECORD_LIVE, TOOL_RECORD_VISITOR_DAY_MAX, toolRecordValuesOf, type ToolRecordReason } from "@/lp/toolRecord";

// URLで呼び出せる記録の頼み（window.labRecord）に答える（toolRecordServer.ts。提案箱 #134）
// 書き込みと読み出しは Supabase の関数（record_save・record_load）が、止めるスイッチ・公開中の版・記録を使ってよいか・1日の回数・期限を確かめて行う
// 関数が断ったときは、その理由を、関数がない・予期しない失敗は failed と答える。保存した数はログに出さない

const NO_STORE = { "Cache-Control": "no-store" };
const reasonOf = (status: unknown): ToolRecordReason => (status === "limit" || status === "unavailable" || status === "invalid" || status === "none" ? status : "failed");

async function handle(req: Request): Promise<Response> {
  // 使えるようにしていないときは、中身を読まずに unavailable と答える
  if (!TOOL_RECORD_LIVE) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: NO_STORE });
  const raw = await req.json().catch(() => null);
  const op = (raw as { op?: { op?: unknown } } | null)?.op?.op;
  let visitorId: string | null = null;
  if (op === "save") {
    // 書き込みは、すでに持っている正しい Cookie があるときだけ（/api/tool-shared と同じ。visitorCookie.ts）
    const visitor = visitorOf(req);
    if (!visitor) return NextResponse.json({ ok: false, reason: "unavailable" }, { headers: NO_STORE });
    if (visitor.fresh) return NextResponse.json({ ok: false, reason: "failed", visitor: "missing" }, { status: 401, headers: NO_STORE });
    visitorId = visitor.id;
  }
  const answer = await answerToolRecord(raw, visitorId, {
    live: TOOL_RECORD_LIVE,
    ip: ipOf(req),
    newId: () => crypto.randomBytes(12).toString("base64url"),
    save: async (r) => {
      const { data, error } = await supabase().rpc("record_save", {
        p_slug: r.slug, p_version: r.version, p_id: r.id, p_values: r.values, p_visitor: r.visitorId, p_ip: r.ipHash, p_ip_day: r.ipDay,
        p_visitor_max: TOOL_RECORD_VISITOR_DAY_MAX, p_ip_max: TOOL_RECORD_IP_DAY_MAX,
      });
      if (error) { console.error("tool-record: save", error.code); return "failed"; }
      const s = (data as { status?: unknown } | null)?.status;
      return s === "ok" ? "ok" : reasonOf(s);
    },
    load: async (r) => {
      const { data, error } = await supabase().rpc("record_load", { p_slug: r.slug, p_version: r.version, p_id: r.id, p_keep_days: TOOL_RECORD_KEEP_DAYS });
      if (error) { console.error("tool-record: load", error.code); return "failed"; }
      const d = data as { status?: unknown; values?: unknown } | null;
      if (d?.status !== "ok") return reasonOf(d?.status);
      return toolRecordValuesOf(d.values) ?? "failed";
    },
  });
  return NextResponse.json(answer, { headers: NO_STORE });
}

// 中で思わぬ失敗（例外）が起きても、決まった形（failed）で答える（入力の中身はログに出さない）
export async function POST(req: Request) {
  try {
    return await handle(req);
  } catch (e) {
    console.error("tool-record: unexpected", e instanceof Error ? e.name : "error");
    return NextResponse.json({ ok: false, reason: "failed" }, { headers: NO_STORE });
  }
}
