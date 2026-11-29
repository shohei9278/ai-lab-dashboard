import crypto from "node:crypto";
import { TOOL_API_RESPONSE_MAX, TOOL_API_TIMEOUT_MS, apiQueryOf, pickReturns, toolApiCallOf, type ToolApiAnswer, type ToolApiReason, type ToolApiSpec } from "../lp/toolApi";
import { ApiFetchError, type ApiFetchResult } from "./toolApiFetch";
import { jstDay } from "./toolAiServer";

// 公開サイトのサーバーで、ツールの頼み（window.labApi.call）に、外部の API を代わりに呼んで答える（/api/tool-api。docs/design-tool-limits.md の ②）
// - 頼みのたびに、公開中の今の版か・その版で承認した API か・引数が決まりに合うかを確かめる（ページを通さない直接の呼び出しも来る前提）
// - 同じ引数の結果は、決まりの時間だけためて使い回す。ためた結果の名前には、案件・API・承認の版・決まりの中身の印・そろえた引数を入れる
//   （承認し直したら前の結果を使わない。版の番号が重なっても、決まりの中身が違えば別の名前になる。PR #251 の ai-review で第2段に回した指摘）
// - ためた結果がないときは、呼ぶ前に、回数の枠（API・ブラウザ・接続元）とお金の枠を Supabase の関数で1度にまとめて取る（reserve_tool_api）
// - 枠を戻すのは、提供元に送っていないと分かったときだけ（送ったあとに失敗したら、回数もお金も使ったものとして残す。PR #250 の ai-review で第2段に回した指摘）
// - 鍵はサーバーだけが付ける。答えに鍵の値が入っていたら、返さず・ためない（PR #250 の ai-review で第2段に回した指摘）
// - 訪問者の引数と提供元の答えは、ログに出さない（ログに出すのは、失敗の種類だけ）
// Supabase・提供元・変数への呼び出しは、引数で受け取る（テストで差し替えるため。実際の呼び出しは route.ts）

export type ApprovedApi = { projectId: number; spec: ToolApiSpec; rev: number; keyVar: string | null };

export type ToolApiDeps = {
  live: boolean;
  // 接続元の印（日替わりの値で混ぜた IP のハッシュ）と、印を作った日本時間の日付。分からなければ null
  ip: { hash: string; day: string } | null;
  // 公開中の今の版で、そのツールに承認した API の決まり（なければ null）
  approved: (slug: string, version: number, name: string) => Promise<ApprovedApi | null>;
  // 鍵の値（変数がなければ null）
  key: (keyVar: string) => string | null;
  // 鍵の値から作った印（サーバーの秘密で混ぜたもの。鍵そのものは入れない）。ためた結果の名前に入れ、鍵を差し替えたら前の結果を使わない（PR #252 の ai-review の指摘）
  keyMark: (value: string) => string;
  // ためた結果を読む。公開中の版・公開の中身の名前・承認（確かめた承認と同じか）・止めるスイッチの確かめと、取り出しを Supabase の1回の操作で行う
  // （読んでから取り出すまでの間に、非公開・承認の取り消し・緊急停止があっても返さない。PR #252 の ai-review の指摘）。hit: ためた結果・miss: ない・unavailable: 使えない
  cacheGet: (r: { slug: string; version: number; name: string; approved: ApprovedApi; key: string }) => Promise<{ hit: Record<string, unknown> } | "miss" | "unavailable">;
  cachePut: (key: string, data: Record<string, unknown>, seconds: number) => Promise<void>;
  // 先に枠を取る。取れたら番号、断られたら理由（limit: 今日の回数・お金を使い切った・unavailable: 止めている／公開中でない／承認が変わった）
  // approved: サーバーが読んで確かめた承認。予約の関数が、今の承認と同じかを照らし合わせる（PR #252 の ai-review の指摘）
  reserve: (r: { slug: string; version: number; name: string; approved: ApprovedApi; visitorId: string; ipHash: string; ipDay: string }) => Promise<number | ToolApiReason>;
  // 精算する。sent が false なら、提供元に送っていないので、取った枠を戻す
  settle: (id: number, sent: boolean) => Promise<void>;
  fetch: (url: string, headers: Record<string, string>) => Promise<ApiFetchResult>;
  log: (msg: string) => void;
};

const VISITOR_ID = /^[A-Za-z0-9-]{1,64}$/;
const SLUG = /^[a-z0-9-]{1,40}$/;
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

// ためた結果の名前（案件・API・承認の版・決まりの中身の印・鍵の印・そろえた引数）
export const apiCacheKey = (a: ApprovedApi, query: [string, string][], keyMark: string | null = null) => sha(JSON.stringify([a.projectId, a.spec.name, a.rev, sha(JSON.stringify(a.spec)), keyMark, query]));

// 答えに鍵の値が入っていないか。そのままの形・URL の形（encodeURIComponent と、送るときに使う URLSearchParams の両方）・JSON の中の形を探す
// （送ったときの書き方で返されても見落とさない。PR #252 の ai-review の指摘）
export function keyForms(key: string): string[] {
  const forms = [key, encodeURIComponent(key), new URLSearchParams({ k: key }).toString().slice(2), JSON.stringify(key).slice(1, -1)];
  return [...new Set(forms.filter((f) => f.length > 0))];
}
// URL の形の16進（%2b と %2B）は、大文字にそろえてから比べる（PR #252 の ai-review の指摘）
const upperHex = (s: string) => s.replace(/%[0-9a-fA-F]{2}/g, (m) => m.toUpperCase());
export function containsKey(data: unknown, key: string): boolean {
  if (!key) return false;
  const s = upperHex(JSON.stringify(data));
  const forms = keyForms(key).map(upperHex);
  return forms.some((f) => s.includes(f) || s.includes(JSON.stringify(f).slice(1, -1)));
}

// JSON の答えか（; より前の種類が application/json か application/…+json に完全に合うときだけ。PR #252 の ai-review の指摘）
export function isJsonType(contentType: string): boolean {
  const t = contentType.split(";")[0].trim().toLowerCase();
  // 種類の名前は、最初が英数字で、途中に + があってもよい（application/foo+bar+json は正しく、application/.+json は正しくない。PR #253 の ai-review の指摘）
  return t === "application/json" || /^application\/[a-z0-9][a-z0-9!#$&^_.+-]{0,121}\+json$/.test(t);
}

export async function answerToolApi(body: unknown, deps: ToolApiDeps): Promise<ToolApiAnswer> {
  if (!deps.live) return { ok: false, reason: "unavailable" };
  if (!body || typeof body !== "object") return { ok: false, reason: "invalid" };
  const b = body as Record<string, unknown>;
  if (typeof b.slug !== "string" || !SLUG.test(b.slug) || typeof b.version !== "number" || !Number.isInteger(b.version)) return { ok: false, reason: "invalid" };
  if (typeof b.visitorId !== "string" || !VISITOR_ID.test(b.visitorId)) return { ok: false, reason: "invalid" };
  const call = toolApiCallOf(b.call);
  if (!call) return { ok: false, reason: "invalid" };
  const a = await deps.approved(b.slug, b.version, call.name);
  if (!a) return { ok: false, reason: "unavailable" };
  const query = apiQueryOf(a.spec, call.params);
  if (!query) return { ok: false, reason: "invalid" };
  // 鍵が要るのに変数がなければ、枠を取らずに使えないと答える
  const keyValue = a.spec.key ? (a.keyVar ? deps.key(a.keyVar) : null) : null;
  if (a.spec.key && !keyValue) return { ok: false, reason: "unavailable" };

  const cacheKey = apiCacheKey(a, query, keyValue ? deps.keyMark(keyValue) : null);
  if (a.spec.cache_sec > 0) {
    // 止めている・承認が変わったときは、ためた結果も返さない（予約の関数でも、もう一度見る）。読めなかったときは、ためた結果を使わずに進む
    const c = await deps.cacheGet({ slug: b.slug, version: b.version, name: call.name, approved: a, key: cacheKey }).catch((): "miss" => "miss");
    if (c === "unavailable") return { ok: false, reason: "unavailable" };
    if (c !== "miss") return { ok: true, data: c.hit };
  }

  // 接続元が分からないときは、みんなで1つの枠を使う（数えずに通すことはしない）
  const ip = deps.ip ?? { hash: "unknown", day: jstDay() };
  const id = await deps.reserve({ slug: b.slug, version: b.version, name: call.name, approved: a, visitorId: b.visitorId, ipHash: ip.hash, ipDay: ip.day });
  if (typeof id === "string") return { ok: false, reason: id };

  const url = new URL(a.spec.url);
  for (const [k, v] of query) url.searchParams.append(k, v);
  const headers: Record<string, string> = {};
  if (a.spec.key && keyValue) {
    if (a.spec.key.in === "query") url.searchParams.append(a.spec.key.name, keyValue);
    else headers[a.spec.key.name] = keyValue;
  }
  let res: ApiFetchResult;
  try {
    res = await deps.fetch(url.toString(), headers);
  } catch (e) {
    const sent = !(e instanceof ApiFetchError) || e.sent;
    await deps.settle(id, sent).catch(() => {});
    deps.log(`tool-api: fetch ${e instanceof ApiFetchError ? e.kind : "error"}`);
    return { ok: false, reason: "failed" };
  }
  // 送ったので、ここから先の失敗でも枠は戻さない
  await deps.settle(id, true).catch(() => {});
  if (res.status < 200 || res.status >= 300) { deps.log(`tool-api: status ${res.status}`); return { ok: false, reason: "failed" }; }
  if (!isJsonType(res.contentType)) { deps.log("tool-api: not-json"); return { ok: false, reason: "failed" }; }
  if (Buffer.byteLength(res.body) > TOOL_API_RESPONSE_MAX) return { ok: false, reason: "failed" };
  let json: unknown;
  try { json = JSON.parse(res.body); } catch { deps.log("tool-api: bad-json"); return { ok: false, reason: "failed" }; }
  // 応答全体に鍵の値が入っていたら、返す項目に入っていなくても捨てる（返さず・ためない。PR #252 の ai-review の指摘）
  if (keyValue && containsKey(json, keyValue)) { deps.log("tool-api: key-in-answer"); return { ok: false, reason: "failed" }; }
  const data = pickReturns(a.spec, json);
  if (a.spec.cache_sec > 0) await deps.cachePut(cacheKey, data, a.spec.cache_sec).catch(() => {});
  return { ok: true, data };
}

export const TOOL_API_FETCH = { timeoutMs: TOOL_API_TIMEOUT_MS, maxBytes: TOOL_API_RESPONSE_MAX };
