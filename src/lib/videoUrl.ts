import crypto from "node:crypto";
import { DASHBOARD_URL } from "../../lp-site/src/lib/site";

// 遊ぶ様子の動画を、Buffer に取りに来てもらうための、期限付きの URL（12/6 に運営者が決めた。動画付きの宣伝を Buffer で自動で出すため）
// 動画は投稿前のものなので、ふだんは運営者だけに見せている（/api/videos/[file]）。署名と期限が正しいときだけ、ログインなしで返す
// 署名の鍵は、Buffer の API キーから作る（Buffer を使うときだけ要る。新しい秘密の値を増やさない）。キーがなければ URL を作らない
export const VIDEO_URL_TTL_SEC = 15 * 60;

const secret = (): Buffer | null => {
  const key = process.env.BUFFER_API_KEY;
  return key ? crypto.createHash("sha256").update(`ai-lab-video-url:${key}`).digest() : null;
};
const sign = (key: Buffer, file: string, exp: number) => crypto.createHmac("sha256", key).update(`${file}.${exp}`).digest("base64url");

// 期限付きの URL（キーがなければ null）
export function signedVideoUrl(file: string, nowMs = Date.now()): string | null {
  const key = secret();
  if (!key) return null;
  const exp = Math.floor(nowMs / 1000) + VIDEO_URL_TTL_SEC;
  return `${DASHBOARD_URL}/api/videos/${encodeURIComponent(file)}?exp=${exp}&sig=${sign(key, file, exp)}`;
}

// 署名と期限が正しいか（期限切れ・形がおかしい・キーがないときは false）
export function videoSigOk(file: string, exp: string | null, sig: string | null, nowMs = Date.now()): boolean {
  const key = secret();
  if (!key || !exp || !sig || !/^\d{1,12}$/.test(exp)) return false;
  const e = Number(exp);
  const now = Math.floor(nowMs / 1000);
  // 期限を過ぎた・遠すぎる先の期限（作った URL より長い）は通さない
  // 期限の時刻ちょうども通さない（PR #337 の ai-review の指摘）
  if (e <= nowMs / 1000 || e > now + VIDEO_URL_TTL_SEC) return false;
  const want = Buffer.from(sign(key, file, e));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
