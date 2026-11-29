import "server-only";
import crypto from "node:crypto";

// その場で AI（/api/tool-ai）とみんなで共有する保存（/api/tool-shared）で、ブラウザごとに数える番号を、サーバーが発行して確かめる
// 本文で送られてくる番号（訪問者の側で作るので、変えれば別のブラウザになれる）は使わない（PR #244 の ai-review の指摘）
// - 番号はランダム。サーバーだけが持つ値で署名し、HttpOnly の Cookie（/api だけに送る）で1年持たせる。署名が合わなければ、新しく発行する
// - Cookie を消せば作り直せる（それは防げない）。そのぶん、接続元（IP）の印の1日の上限も合わせて使う（ipMark.ts）
// - 書き込み（投票・スコア・AI への頼み）は、すでに持っている正しい Cookie があるときだけ受け付ける（fresh なら断る）。Cookie を発行するのは /api/tool-visitor だけで、
//   ページはタブをまたいで1つずつ（Web Locks）ここを呼ぶ（Cookie のない初めての頼みが同時に来て、別々の番号で2票にならないように。PR #245 の ai-review の指摘）
export const VISITOR_COOKIE = "lab_vid";
const MAX_AGE = 60 * 60 * 24 * 365;

const sign = (id: string, secret: string) => crypto.createHmac("sha256", secret).update(`lab-visitor|${id}`).digest("base64url").slice(0, 32);

function cookieOf(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// 確かめた番号と、新しく発行したときに付ける Set-Cookie の値。署名に使う値がなければ null（使えない）
export function visitorOf(req: Request): { id: string; fresh: boolean; setCookie: string | null } | null {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return null;
  const raw = cookieOf(req.headers.get("cookie"), VISITOR_COOKIE);
  const m = raw ? /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{32})$/.exec(raw) : null;
  if (m) {
    const want = sign(m[1], secret);
    if (want.length === m[2].length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) return { id: m[1], fresh: false, setCookie: null };
  }
  const id = crypto.randomUUID();
  return { id, fresh: true, setCookie: `${VISITOR_COOKIE}=${id}.${sign(id, secret)}; Path=/api; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax` };
}
