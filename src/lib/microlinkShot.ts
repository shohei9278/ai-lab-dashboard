import { db } from "./db";
import { okUrl } from "./pageShot";

// 話題の投稿のリンク先の画面を、外の画面撮影サービス（Microlink）で撮る（12/4 に運営者が決めた）
// 本番の中のブラウザで知らない人のリンクを開かない（サンドボックスなしで動くため。PR #312 の ai-review の指摘）。
// 外に送るのは、X に公開された投稿の本文にあるリンクの URL だけ。撮った画面は、まとめの AI に見せるだけで保存しない
// - 鍵なし（https://api.microlink.io）は1日 MICROLINK_FREE_PER_DAY 件まで。Railway の変数 MICROLINK_API_KEY があれば、
//   有料の入口（https://pro.microlink.io・x-api-key）を使い、1日 MICROLINK_KEY_PER_DAY 件まで
// - 呼ぶ前に ai_calls（model_id = 'microlink'。費用 0）に行を先に書いて枠を取り、日本時間の今日の行の数で上限を見る（同時に呼んでも超えない。日付は送る前の時刻で数える）
// - 429（混み合い・上限）を受けた日は、その日のうちはもう呼ばない。呼び出し元には "limit" を返し、撮れなかった印を付けずに次の日に撮る
// - リダイレクトは受け付けない（鍵を別の所へ渡さない・画像を Microlink の置き場以外から読まない。PR #313 の ai-review の指摘）

export const MICROLINK_FREE_PER_DAY = 5;
export const MICROLINK_KEY_PER_DAY = 100;
const MICROLINK_ID = "microlink";
const PENDING = "pending";
const RATE_LIMITED = "429";

export type ShotResult = { kind: "ok"; image: Buffer; type: "image/png" | "image/jpeg" } | { kind: "limit" } | { kind: "fail"; why: string };

// 日本時間の今日のはじまり（ai_calls の at と同じ UTC の書き方）
function dayStartUtc(now = Date.now()): string {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(now));
  return new Date(Date.parse(`${day}T00:00:00+09:00`)).toISOString().slice(0, 19).replace("T", " ");
}

// 日本時間の今日、何回呼んだか（呼んでいる途中の分も数える）
export function microlinkUsedToday(now = Date.now()): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE model_id = ? AND at >= ?").get(MICROLINK_ID, dayStartUtc(now)) as { n: number }).n;
}

// 日本時間の今日、Microlink から 429 を受けたか
export function microlinkBlockedToday(now = Date.now()): boolean {
  return !!db().prepare("SELECT 1 FROM ai_calls WHERE model_id = ? AND at >= ? AND error = ? LIMIT 1").get(MICROLINK_ID, dayStartUtc(now), RATE_LIMITED);
}

export function microlinkPerDay(env: NodeJS.ProcessEnv = process.env): number {
  return env.MICROLINK_API_KEY ? MICROLINK_KEY_PER_DAY : MICROLINK_FREE_PER_DAY;
}

// 今日、まだ撮れるか（上限に届いていない・429 を受けていない）。撮り直しは、投稿を読み直す前にこれを見る
export function microlinkAvailable(env: NodeJS.ProcessEnv = process.env, now = Date.now()): boolean {
  return !microlinkBlockedToday(now) && microlinkUsedToday(now) < microlinkPerDay(env);
}

// 枠を1つ取る（確かめと書き込みを1つのトランザクションで。取れなければ null）
function reserve(env: NodeJS.ProcessEnv, now: number, projectId: number | null): number | null {
  return db().transaction(() => {
    if (!microlinkAvailable(env, now)) return null;
    return Number(db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, '話題の投稿のリンク先の画面（外のサービス）', ?, 0, 0, 0, ?)")
      .run(projectId, MICROLINK_ID, PENDING).lastInsertRowid);
  })();
}

// 中身の先頭が、PNG・JPEG の形か
export function imageKindOf(b: Buffer): "image/png" | "image/jpeg" | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return null;
}

// 撮る（スマホの幅・読み込みのあと1.5秒待つ・ページの情報は取らない）
// check: 送ってよい URL か（ふだんは、名前が指すアドレスまで確かめる okUrl。テストで差し替える）
export async function microlinkShot(url: string, opts: { env?: NodeJS.ProcessEnv; now?: number; projectId?: number | null; check?: (u: string) => Promise<boolean> } = {}): Promise<ShotResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  // 外に公開されたページでない URL（社内・手元のアドレス、それを指す名前、引けない名前）は送らない（PR #313 の ai-review の指摘）
  if (!(await (opts.check ?? okUrl)(url).catch(() => false))) return { kind: "fail", why: "外に公開されたページの URL ではない" };
  const id = reserve(env, now, opts.projectId ?? null);
  if (id === null) return { kind: "limit" };
  const done = (error: string | null) => db().prepare("UPDATE ai_calls SET error = ? WHERE id = ?").run(error, id);
  const key = env.MICROLINK_API_KEY;
  const q = new URLSearchParams({
    url, screenshot: "true", meta: "false", waitForTimeout: "1500",
    "viewport.width": "390", "viewport.height": "844", "viewport.isMobile": "true", "viewport.hasTouch": "true", "viewport.deviceScaleFactor": "1",
  });
  let res: Response;
  try {
    res = await fetch(`${key ? "https://pro.microlink.io" : "https://api.microlink.io"}/?${q}`, { headers: key ? { "x-api-key": key } : {}, redirect: "error", signal: AbortSignal.timeout(40_000) });
  } catch (e) {
    done((e instanceof Error ? e.message : String(e)).slice(0, 200));
    return { kind: "fail", why: "外のサービスに届かなかった" };
  }
  if (res.status === 429) {
    done(RATE_LIMITED);
    await res.body?.cancel().catch(() => {});
    return { kind: "limit" };
  }
  const data = (await res.json().catch(() => null)) as { status?: string; data?: { screenshot?: { url?: string } } } | null;
  const shotUrl = data?.data?.screenshot?.url;
  if (!res.ok || data?.status !== "success" || typeof shotUrl !== "string") {
    done(`${res.status} ${data?.status ?? ""}`.trim());
    return { kind: "fail", why: `外のサービスが撮れなかった（${res.status}）` };
  }
  done(null);
  // 画面の画像は、Microlink の置き場（https の *.microlink.io）からだけ、リダイレクトなしで読む
  let host = "";
  try {
    const u = new URL(shotUrl);
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    host = "";
  }
  if (!host.endsWith(".microlink.io")) return { kind: "fail", why: "画面の置き場が Microlink ではない" };
  const img = await fetch(shotUrl, { redirect: "error", signal: AbortSignal.timeout(20_000) }).catch(() => null);
  // 形式は、見出しの種類（付け足しを除いたもの）が PNG・JPEG で、中身の先頭もその形のときだけ使う
  const type = (img?.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!img?.ok || !img.body || (type !== "image/png" && type !== "image/jpeg")) {
    await img?.body?.cancel().catch(() => {});
    return { kind: "fail", why: "画面の画像を読めなかった" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = img.body.getReader();
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    size += value.length;
    if (size > 5_000_000) {
      await reader.cancel().catch(() => {});
      return { kind: "fail", why: "画面の画像が大きすぎる" };
    }
    chunks.push(value);
  }
  const image = Buffer.concat(chunks);
  if (imageKindOf(image) !== type) return { kind: "fail", why: "画面の画像の中身が、PNG・JPEG の形ではない" };
  return { kind: "ok", image, type };
}
