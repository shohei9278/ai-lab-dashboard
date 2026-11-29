import crypto from "node:crypto";
import { isApiKeyVar } from "../lp/toolApi";

// 外部の API の鍵の変数が、公開サイト（Vercel）に入っているかを、ダッシュボードにだけ返す（docs/design-tool-limits.md の ②）
// - 返すのは、あるかないかだけ。値・長さ・一部は返さない
// - 呼べるのは、合言葉（LAB_API_CHECK_SECRET。Railway と Vercel の両方に、運営者が同じ値を入れる）を持つダッシュボードだけ
// - 調べられるのは、仕組みが決めた形の名前（LAB_API_KEY_<案件番号>_<鍵の番号>）だけ。ほかの変数があるかは答えない
// server-only を読み込まない（テストから呼ぶため）。呼ぶのは /api/tool-api-keys だけ
export const API_KEY_CHECK_MAX = 10;

const digest = (s: string) => crypto.createHash("sha256").update(s).digest();

export function apiKeyPresence(
  auth: string | null,
  body: unknown,
  env: Record<string, string | undefined>,
): { status: number; body: { present: Record<string, boolean> } | { error: string } } {
  const secret = env.LAB_API_CHECK_SECRET ?? "";
  // 合言葉が短すぎる・入っていないときは、確かめを開けない
  if (secret.length < 32) return { status: 503, body: { error: "unavailable" } };
  const given = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!crypto.timingSafeEqual(digest(given), digest(secret))) return { status: 401, body: { error: "unauthorized" } };
  const names = (body as { names?: unknown } | null)?.names;
  if (!Array.isArray(names) || names.length < 1 || names.length > API_KEY_CHECK_MAX || !names.every(isApiKeyVar)) return { status: 400, body: { error: "invalid" } };
  const present: Record<string, boolean> = {};
  for (const n of names as string[]) present[n] = !!env[n]?.trim();
  return { status: 200, body: { present } };
}
