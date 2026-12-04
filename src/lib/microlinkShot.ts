import { db } from "./db";
import { publicHttpUrl } from "./pageShot";

// 話題の投稿のリンク先の画面を、外の画面撮影サービス（Microlink）で撮る（12/4 に運営者が決めた）
// 本番の中のブラウザで知らない人のリンクを開かない（サンドボックスなしで動くため。PR #312 の ai-review の指摘）。
// 外に送るのは、X に公開された投稿の本文にあるリンクの URL だけ。撮った画面は、まとめの AI に見せるだけで保存しない
// - 鍵なし（https://api.microlink.io）は1日 MICROLINK_FREE_PER_DAY 件まで。Railway の変数 MICROLINK_API_KEY があれば、
//   有料の入口（https://pro.microlink.io・x-api-key）を使い、1日 MICROLINK_KEY_PER_DAY 件まで
// - 呼んだ回数は ai_calls（model_id = 'microlink'。費用 0）に残し、日本時間の今日の回数で上限を見る
// - 上限・混み合い（429）のときは "limit" を返す。呼び出し元は撮れなかった印を付けず、あとで撮り直す

export const MICROLINK_FREE_PER_DAY = 5;
export const MICROLINK_KEY_PER_DAY = 100;
const MICROLINK_ID = "microlink";

export type ShotResult = { kind: "ok"; image: Buffer; type: "image/png" | "image/jpeg" } | { kind: "limit" } | { kind: "fail"; why: string };

// 日本時間の今日、何回呼んだか（ai_calls の at は UTC）
export function microlinkUsedToday(now = Date.now()): number {
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(now));
  const startUtc = new Date(Date.parse(`${day}T00:00:00+09:00`)).toISOString().slice(0, 19).replace("T", " ");
  return (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE model_id = ? AND at >= ?").get(MICROLINK_ID, startUtc) as { n: number }).n;
}

export function microlinkPerDay(env: NodeJS.ProcessEnv = process.env): number {
  return env.MICROLINK_API_KEY ? MICROLINK_KEY_PER_DAY : MICROLINK_FREE_PER_DAY;
}

// 撮る（スマホの幅・読み込みのあと1.5秒待つ・ページの情報は取らない）
export async function microlinkShot(url: string, opts: { env?: NodeJS.ProcessEnv; now?: number; projectId?: number | null } = {}): Promise<ShotResult> {
  const env = opts.env ?? process.env;
  // 書き方として外に公開されたページでない URL は、送らない
  if (!publicHttpUrl(url)) return { kind: "fail", why: "外に公開されたページの URL ではない" };
  if (microlinkUsedToday(opts.now) >= microlinkPerDay(env)) return { kind: "limit" };
  const key = env.MICROLINK_API_KEY;
  const q = new URLSearchParams({
    url, screenshot: "true", meta: "false", waitForTimeout: "1500",
    "viewport.width": "390", "viewport.height": "844", "viewport.isMobile": "true", "viewport.hasTouch": "true", "viewport.deviceScaleFactor": "1",
  });
  const record = (error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, '話題の投稿のリンク先の画面（外のサービス）', ?, 0, 0, 0, ?)").run(opts.projectId ?? null, MICROLINK_ID, error);
  let res: Response;
  try {
    res = await fetch(`${key ? "https://pro.microlink.io" : "https://api.microlink.io"}/?${q}`, { headers: key ? { "x-api-key": key } : {}, signal: AbortSignal.timeout(40_000) });
  } catch (e) {
    record((e instanceof Error ? e.message : String(e)).slice(0, 200));
    return { kind: "fail", why: "外のサービスに届かなかった" };
  }
  if (res.status === 429) {
    record("429");
    await res.body?.cancel().catch(() => {});
    return { kind: "limit" };
  }
  const data = (await res.json().catch(() => null)) as { status?: string; data?: { screenshot?: { url?: string } } } | null;
  const shotUrl = data?.data?.screenshot?.url;
  if (!res.ok || data?.status !== "success" || typeof shotUrl !== "string") {
    record(`${res.status} ${data?.status ?? ""}`.trim());
    return { kind: "fail", why: `外のサービスが撮れなかった（${res.status}）` };
  }
  record(null);
  // 画面の画像は、Microlink の置き場（https の *.microlink.io）からだけ読む。形式と大きさを確かめる
  let host = "";
  try {
    const u = new URL(shotUrl);
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    host = "";
  }
  if (!host.endsWith(".microlink.io")) return { kind: "fail", why: "画面の置き場が Microlink ではない" };
  const img = await fetch(shotUrl, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  const type = img?.headers.get("content-type") ?? "";
  if (!img?.ok || !img.body || !/^image\/(png|jpeg)/.test(type)) {
    await img?.body?.cancel().catch(() => {});
    return { kind: "fail", why: "画面の画像を読めなかった" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = img.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 5_000_000) {
      await reader.cancel().catch(() => {});
      return { kind: "fail", why: "画面の画像が大きすぎる" };
    }
    chunks.push(value);
  }
  return { kind: "ok", image: Buffer.concat(chunks), type: type.startsWith("image/png") ? "image/png" : "image/jpeg" };
}
