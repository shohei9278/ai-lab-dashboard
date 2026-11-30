import { toolRecordOpOf, TOOL_RECORD_ID, type ToolRecordReason } from "../lp/toolRecord";
import { jstDay } from "./toolAiServer";

// 公開サイトのサーバーで、ツールの「URLで呼び出せる記録」の頼み（window.labRecord）に答える（/api/tool-record。提案箱 #134）
// - 頼みのたびに、公開中の今の版か・その版で記録を使ってよいか（lps.content.tool.record）・数の配列の形を確かめる（直接の呼び出しも来る前提）
// - 保存するのは数（と null）だけ。番号はサーバーが乱数で作る（ツール・ページ・訪問者には作らせない）
// - 書き込み（save）は、ブラウザごと・接続元ごとに1日の回数を決める（Supabase の関数で数える）。読み出し（load）は番号を知っている人だけができる
// - 止めるスイッチ（ダッシュボードの緊急停止）が入っていたら、書き込みも読み出しも断る（Supabase の関数が tool_ai_settings.enabled を見る）
// Supabase への呼び出しと番号の作り方は、引数で受け取る（テストで差し替えるため。実際の呼び出しは route.ts）

export type ToolRecordDeps = {
  live: boolean;
  // 接続元の印（日替わりの値で混ぜた IP のハッシュ）と、印を作った日本時間の日付。分からなければ null
  ip: { hash: string; day: string } | null;
  newId: () => string;
  // 断られたら理由（none: 見つからない・期限切れ・limit: 今日の回数を使い切った・unavailable: 止めている／公開中でない／使ってよくない・failed: 予期しない失敗）
  save: (r: { slug: string; version: number; id: string; values: (number | null)[]; visitorId: string; ipHash: string; ipDay: string }) => Promise<"ok" | ToolRecordReason>;
  load: (r: { slug: string; version: number; id: string }) => Promise<(number | null)[] | ToolRecordReason>;
};

export type ToolRecordServerAnswer =
  | { ok: true; op: "save"; id: string }
  | { ok: true; op: "load"; id: string; values: (number | null)[] }
  | { ok: false; reason: ToolRecordReason };

const VISITOR_ID = /^[A-Za-z0-9-]{1,64}$/;
const SLUG = /^[a-z0-9-]{1,40}$/;

// visitorId: サーバーが確かめた Cookie の番号（save だけで使う。load は Cookie のない初めての人（家族など）も読めるよう、なくてよい）
export async function answerToolRecord(body: unknown, visitorId: string | null, deps: ToolRecordDeps): Promise<ToolRecordServerAnswer> {
  if (!deps.live) return { ok: false, reason: "unavailable" };
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, reason: "invalid" };
  const b = body as Record<string, unknown>;
  if (typeof b.slug !== "string" || !SLUG.test(b.slug) || typeof b.version !== "number" || !Number.isInteger(b.version)) return { ok: false, reason: "invalid" };
  const op = toolRecordOpOf(b.op);
  if (!op) return { ok: false, reason: "invalid" };
  if (op.op === "load") {
    if (typeof b.id !== "string" || !TOOL_RECORD_ID.test(b.id)) return { ok: false, reason: "none" };
    const r = await deps.load({ slug: b.slug, version: b.version, id: b.id });
    return typeof r === "string" ? { ok: false, reason: r } : { ok: true, op: "load", id: b.id, values: r };
  }
  if (!visitorId || !VISITOR_ID.test(visitorId)) return { ok: false, reason: "invalid" };
  const id = deps.newId();
  if (!TOOL_RECORD_ID.test(id)) return { ok: false, reason: "failed" };
  // 接続元が分からないときは、みんなで1つの枠を使う（数えずに通すことはしない）
  const ip = deps.ip ?? { hash: "unknown", day: jstDay() };
  const r = await deps.save({ slug: b.slug, version: b.version, id, values: op.values, visitorId, ipHash: ip.hash, ipDay: ip.day });
  return r === "ok" ? { ok: true, op: "save", id } : { ok: false, reason: r };
}
