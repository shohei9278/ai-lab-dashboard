import crypto from "node:crypto";
import { db } from "./db";
import { TWITTERAPI_MODEL_ID, TWITTERAPI_PER_TWEET_USD, pauseTwitterApi, searchTopPosts, twitterApiUsable, type ReactionDeps } from "./xReactions";

// X（旧Twitter）に、運営のアカウントとして投稿する（API の従量課金。2026年時点で、リンク付きの投稿は1件 $0.20）
// キーは .env.local（サーバーでは環境変数）に入れる。X の Developer Console で、アプリに Read and write の権限を付けてから発行する
//   X_API_KEY / X_API_SECRET … アプリの Consumer Key と Secret
//   X_ACCESS_TOKEN / X_ACCESS_SECRET … 運営のアカウントの Access Token と Secret
export const X_POST_COST_USD = 0.2;
export const X_PLAIN_POST_COST_USD = 0.015; // リンクのない投稿

const env = () => ({
  key: process.env.X_API_KEY ?? "",
  secret: process.env.X_API_SECRET ?? "",
  token: process.env.X_ACCESS_TOKEN ?? "",
  tokenSecret: process.env.X_ACCESS_SECRET ?? "",
});

export function xConfigured(): boolean {
  const e = env();
  return !!(e.key && e.secret && e.token && e.tokenSecret);
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// OAuth 1.0a の署名（本文が JSON のときは、署名に本文を含めない。GET のときは、URLの引数を署名に含める）
function authHeader(method: string, url: string, query: Record<string, string> = {}): string {
  const e = env();
  const oauth: Record<string, string> = {
    oauth_consumer_key: e.key,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: e.token,
    oauth_version: "1.0",
  };
  const all: Record<string, string> = { ...query, ...oauth };
  const params = Object.keys(all).sort().map((k) => `${enc(k)}=${enc(all[k])}`).join("&");
  const base = [method.toUpperCase(), enc(url), enc(params)].join("&");
  oauth.oauth_signature = crypto.createHmac("sha1", `${enc(e.secret)}&${enc(e.tokenSecret)}`).update(base).digest("base64");
  return "OAuth " + Object.keys(oauth).sort().map((k) => `${enc(k)}="${enc(oauth[k])}"`).join(", ");
}

// mediaIds: 先に uploadXImage・uploadXVideo で上げた画像・動画（画像は4枚・動画は1本まで）
export async function postToX(text: string, mediaIds: string[] = []): Promise<{ id: string; url: string }> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  const url = "https://api.x.com/2/tweets";
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: authHeader("POST", url), "Content-Type": "application/json" },
    body: JSON.stringify(mediaIds.length ? { text, media: { media_ids: mediaIds } } : { text }),
  });
  const data = (await res.json().catch(() => ({}))) as { data?: { id?: string }; detail?: string; title?: string };
  if (!res.ok || !data.data?.id) throw new Error(`X への投稿に失敗（${res.status}）: ${(data.detail ?? data.title ?? "").slice(0, 200)}`);
  return { id: data.data.id, url: `https://x.com/i/web/status/${data.data.id}` };
}

// ---- 投稿に付ける画像・動画（12/4 に運営者が決めた。公開したときの X の宣伝に、遊ぶ様子の録画の画像や動画を付ける）----
// X の料金表には載っていないが、上げた画像・動画1つごとに、リンクのない投稿と同じ額がかかる（X の開発者の掲示板で、X の担当者が答えた）
export const X_MEDIA_COST_USD = 0.015;
const MEDIA_URL = "https://api.x.com/2/media/upload";
// 上げる問い合わせ1回あたりの期限（X が返事をしないまま止まると、文とリンクだけで出すこともできなくなるため。PR #310 の ai-review の指摘）
const UPLOAD_TIMEOUT_MS = 60_000;
type MediaRes = { data?: { id?: string; processing_info?: { state?: string; check_after_secs?: number; error?: { message?: string } } }; detail?: string; title?: string; errors?: { message?: string }[] };
const mediaError = (what: string, status: number, d: MediaRes) => new Error(`X に${what}を上げられません（${status}）: ${(d.detail ?? d.title ?? d.errors?.[0]?.message ?? "").slice(0, 200)}`);

// 画像（JPEG・PNG。5MB まで）を1回で上げる。返すのは投稿に付ける id
export async function uploadXImage(bytes: Buffer): Promise<string> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  if (bytes.length > 5 * 1024 * 1024) throw new Error("画像が大きすぎます（X は5MBまで）");
  // 本文は JSON（画像は base64）。署名に本文は含めない。この入口は media と media_category だけを受け付ける（ほかの項目を付けると断られる）
  const res = await fetch(MEDIA_URL, {
    method: "POST",
    headers: { Authorization: authHeader("POST", MEDIA_URL), "Content-Type": "application/json" },
    body: JSON.stringify({ media: bytes.toString("base64"), media_category: "tweet_image" }),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  const d = (await res.json().catch(() => ({}))) as MediaRes;
  if (!res.ok || !d.data?.id) throw mediaError("画像", res.status, d);
  return d.data.id;
}

// 動画（MP4）を、始め・送る・終わりの3つの手順で上げ、X の側の処理が終わるまで待つ。返すのは投稿に付ける id
// 動画は 720×1280 にしてから渡すこと（X の推奨。遊ぶ様子の録画は 1080×1920 なので、xVideoFor で縮める）
export async function uploadXVideo(bytes: Buffer, opts: { wait?: (ms: number) => Promise<void>; maxWaitMs?: number } = {}): Promise<string> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const json = (url: string, body?: unknown) => fetch(url, {
    method: "POST",
    headers: { Authorization: authHeader("POST", url), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  const init = await json(`${MEDIA_URL}/initialize`, { media_type: "video/mp4", total_bytes: bytes.length, media_category: "tweet_video" });
  const i = (await init.json().catch(() => ({}))) as MediaRes;
  const id = i.data?.id;
  if (!init.ok || !id) throw mediaError("動画", init.status, i);
  // 1回に送るのは4MBまで（X の上限は8MB。余裕をもたせる）。本文は multipart なので、署名に本文は含めない
  const CHUNK = 4 * 1024 * 1024;
  for (let n = 0, at = 0; at < bytes.length; n++, at += CHUNK) {
    const url = `${MEDIA_URL}/${id}/append`;
    const form = new FormData();
    form.append("segment_index", String(n));
    form.append("media", new Blob([new Uint8Array(bytes.subarray(at, at + CHUNK))], { type: "video/mp4" }), "chunk.mp4");
    const res = await fetch(url, { method: "POST", headers: { Authorization: authHeader("POST", url) }, body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
    if (!res.ok) throw mediaError("動画", res.status, (await res.json().catch(() => ({}))) as MediaRes);
  }
  const fin = await json(`${MEDIA_URL}/${id}/finalize`);
  const f = (await fin.json().catch(() => ({}))) as MediaRes;
  // 答えが読めない・id がないときは、使えるか分からないので上げられなかったことにする（PR #310 の ai-review の指摘）
  if (!fin.ok || f.data?.id !== id) throw mediaError("動画", fin.status, f);
  // X の側で動画を処理している間は、言われた秒数だけ待って様子を聞く（最大2分。待つ時間も問い合わせも、残りの時間で打ち切る）
  // 処理が要らないときは、終わりの答えに processing_info が付かない（そのまま使える）。様子を聞き始めたら、succeeded を見るまで使わない
  // （答えが読めない・状態がないときは、期限まで聞き直す。PR #310 の ai-review の指摘）
  let info = f.data?.processing_info;
  const deadline = Date.now() + (opts.maxWaitMs ?? 120_000);
  while (info?.state !== "succeeded") {
    if (info?.state === "failed") throw new Error(`X が動画を処理できませんでした: ${(info.error?.message ?? "").slice(0, 200)}`);
    if (!info && f.data?.processing_info === undefined) break;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("X の動画の処理が2分たっても終わりませんでした");
    await wait(Math.min(left, Math.max(1, info?.check_after_secs ?? 2) * 1000));
    const rest = deadline - Date.now();
    if (rest <= 0) throw new Error("X の動画の処理が2分たっても終わりませんでした");
    const q = { command: "STATUS", media_id: id };
    const res = await fetch(`${MEDIA_URL}?${Object.entries(q).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&")}`, {
      headers: { Authorization: authHeader("GET", MEDIA_URL, q) },
      signal: AbortSignal.timeout(rest),
    }).catch(() => null);
    if (!res) continue; // 問い合わせが止まったときは、期限まで聞き直す
    const st = (await res.json().catch(() => ({}))) as MediaRes;
    if (!res.ok) throw mediaError("動画", res.status, st);
    info = st.data?.processing_info ?? { state: "unknown" };
    // 期限を過ぎてから届いた答えは使わない
    if (info.state === "succeeded" && Date.now() > deadline) throw new Error("X の動画の処理が2分たっても終わりませんでした");
  }
  return id;
}

// 投稿を1件読むごとの費用（pay-per-use。2026年時点）
export const X_READ_COST_USD = 0.005;

// 直近7日の投稿の検索（1回100件まで。次のページの印 next_token を返す）
export type XSearchPost = {
  id: string; text: string; created_at?: string; attachments?: { media_keys?: string[] };
  public_metrics?: { like_count: number; retweet_count: number; reply_count: number; quote_count: number; bookmark_count?: number; impression_count?: number };
};
export async function searchRecent(query: string, nextToken?: string, maxResults = 100, startTime?: string, endTime?: string): Promise<{ posts: XSearchPost[]; next?: string }> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  const url = "https://api.x.com/2/tweets/search/recent";
  const params: Record<string, string> = { query, max_results: String(maxResults), sort_order: "relevancy", "tweet.fields": "public_metrics,created_at,attachments" };
  if (nextToken) params.next_token = nextToken;
  if (startTime) params.start_time = startTime;
  if (endTime) params.end_time = endTime;
  const qs = Object.entries(params).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const res = await fetch(`${url}?${qs}`, { headers: { Authorization: authHeader("GET", url, params) } });
  const data = (await res.json().catch(() => ({}))) as { data?: XSearchPost[]; meta?: { next_token?: string }; detail?: string; title?: string };
  if (!res.ok) throw new Error(`X の検索に失敗（${res.status}）: ${(data.detail ?? data.title ?? "").slice(0, 200)}`);
  return { posts: data.data ?? [], next: data.meta?.next_token };
}

// 運営のアカウントのフォロワー数を読む（1回読むごとに費用がかかる。X_READ_COST_USD）
export async function xMyFollowers(): Promise<number> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  const url = "https://api.x.com/2/users/me";
  const params: Record<string, string> = { "user.fields": "public_metrics" };
  const qs = Object.entries(params).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const res = await fetch(`${url}?${qs}`, { headers: { Authorization: authHeader("GET", url, params) } });
  const data = (await res.json().catch(() => ({}))) as { data?: { public_metrics?: { followers_count?: number } }; detail?: string; title?: string };
  const n = data.data?.public_metrics?.followers_count;
  if (!res.ok || typeof n !== "number") throw new Error(`X のフォロワー数を読めません（${res.status}）: ${(data.detail ?? data.title ?? "").slice(0, 200)}`);
  return n;
}

// 自分の投稿の反応（いいね・返信・リポスト）と表示回数を読む。1件ごとに読む費用がかかる（X_READ_COST_USD）
// 表示回数（impression_count）は、同じ読み取りで返ってくるので追加の費用はかからない。返ってこなければ null（12/4 に運営者が決めた）
export async function tweetMetrics(ids: string[]): Promise<Map<string, { likes: number; replies: number; reposts: number; impressions: number | null }>> {
  if (!xConfigured()) throw new Error("X のAPIキーが設定されていません");
  const url = "https://api.x.com/2/tweets";
  const params: Record<string, string> = { ids: ids.slice(0, 100).join(","), "tweet.fields": "public_metrics" };
  const qs = Object.entries(params).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const res = await fetch(`${url}?${qs}`, { headers: { Authorization: authHeader("GET", url, params) } });
  const data = (await res.json().catch(() => ({}))) as { data?: { id: string; public_metrics?: { like_count: number; reply_count: number; retweet_count: number; quote_count: number; impression_count?: number } }[]; detail?: string; title?: string };
  if (!res.ok) throw new Error(`X の投稿の反応を読めません（${res.status}）: ${(data.detail ?? data.title ?? "").slice(0, 200)}`);
  return new Map((data.data ?? []).map((t) => [t.id, {
    likes: t.public_metrics?.like_count ?? 0, replies: t.public_metrics?.reply_count ?? 0,
    reposts: (t.public_metrics?.retweet_count ?? 0) + (t.public_metrics?.quote_count ?? 0),
    impressions: typeof t.public_metrics?.impression_count === "number" ? t.public_metrics.impression_count : null,
  }]));
}

// 検索で読める期間（X の検索は直近7日まで。境目で失敗しないよう少し内側にする）
const SEARCH_WINDOW_MS = 7 * 86_400_000 - 3_600_000;
// 読み始める日時: 前回の検索のあとから（同じ投稿を読み直して費用をかけないため）。前回がない・7日より前なら、読める一番古いところから
export function searchSince(last: string | undefined, now = Date.now()): string {
  const oldest = now - SEARCH_WINDOW_MS;
  const t = last ? Date.parse(last) : NaN;
  return new Date(Number.isFinite(t) && t > oldest && t < now ? t : oldest).toISOString().replace(/\.\d{3}Z$/, "Z");
}
// 遅らせて読む範囲: 前回読み終えた所（cursor）から、今から lagDays 日前まで（生まれてから lagDays 日以上たった投稿を読む）
// 話題になる投稿は2〜3日かけて伸びるので、生まれたばかりで読むと、まだ伸びておらず拾えない（読んだ範囲には戻らないので、あとで伸びても拾えない）
// 始まりは、前回の範囲の終わりそのもの（呼ぶ側が覚えておく）。日数を変えても、すき間も重なりもできない（PR #101 の ai-review の指摘）
// - 日数を増やしたときは、終わりが前回の終わりに追いつくまで読まない（同じ範囲を読み直さない）
// - 読める一番古いところ（直近7日）より前にはさかのぼらない。前回の終わりがない・壊れている・未来のときも、そこから
// - X の検索は、終わりを今から10秒以上前にする決まりがあるので、30秒の余裕をとる。範囲が1分に満たないときは読まない（null）
export function lagWindow(cursor: string | undefined, lagDays: number, now = Date.now()): { start: string; end: string } | null {
  const lag = Math.max(0, lagDays) * 86_400_000;
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const end = now - lag - 30_000;
  const t = cursor ? Date.parse(cursor) : NaN;
  const start = Math.max(Number.isFinite(t) && t < now ? t : -Infinity, now - SEARCH_WINDOW_MS);
  return end - start < 60_000 ? null : { start: iso(start), end: iso(end) };
}
// 1回の検索で読む件数（X の API は1回10〜100件）
export const clampPerQuery = (n: number) => Math.max(10, Math.min(100, Math.round(n)));

// 検索に使う読み取り先（12/7 に運営者が決めた）。外の読み取りサービス（12/21 から TwitterAPIs。前の twitterapi.io は 12/19 に終わった）の鍵があればそれを使い（X の公式の約100分の1の値段）、なければ X の公式
// via: 費用の記録（ai_calls の model_id）に使う名前
export type SearchVia = typeof TWITTERAPI_MODEL_ID | "x-api";
// 外の読み取りサービスを使えないと分かって止めている間は、X の公式で読む（反応の読み取りと止める印を共有する。PR #348 の ai-review の指摘）
export const searchVia = (): SearchVia | null => (twitterApiUsable() ? TWITTERAPI_MODEL_ID : xConfigured() ? "x-api" : null);
export const searchConfigured = () => searchVia() !== null;
// 1件読むごとの費用の目安（画面の見積もりに使う。外の読み取りサービスは1回いくらなので、返った件数で少し上下する）
export const searchReadCostUsd = () => (searchVia() === TWITTERAPI_MODEL_ID ? TWITTERAPI_PER_TWEET_USD : X_READ_COST_USD);

// 複数の検索を、それぞれ1回（perQuery 件まで）ずつ、since のあとの投稿から話題の順に読む
// 読んだ分だけ費用がかかるので、途中で失敗しても数えられるよう onRead で件数を知らせる。読み取り先ごとの費用（costs）も返す
// 外の読み取りサービスが支払い・鍵の問題やサービスの終了で使えなくなったら（混んでいる・断られたときも、その回は）、X の公式の鍵があれば、そこから先は X の公式で読む（前回の日時は進むので、読み落とさないように）。note にその旨
// 途中で失敗したら残りの検索はやめ（回数の上限などで続けて失敗するため）、それまでに読めた投稿と、失敗の理由を返す
export async function searchEach(queries: string[], perQuery: number, since: string, onRead: (n: number) => void, until?: string, deps: ReactionDeps = {}): Promise<{ posts: XSearchPost[]; error?: string; costs: { via: SearchVia; usd: number }[]; note?: string }> {
  const seen = new Map<string, XSearchPost>();
  let via: SearchVia = searchVia() ?? "x-api";
  const cost = new Map<SearchVia, number>();
  const add = (v: SearchVia, usd: number) => cost.set(v, (cost.get(v) ?? 0) + usd);
  const costs = () => [...cost.entries()].map(([v, usd]) => ({ via: v, usd }));
  let note: string | undefined;
  const take = (posts: XSearchPost[]) => {
    onRead(posts.length);
    for (const p of posts) seen.set(p.id, p);
  };
  for (const [i, q] of queries.entries()) {
    try {
      if (via === TWITTERAPI_MODEL_ID) {
        const r = await searchTopPosts(q, since, until, clampPerQuery(perQuery), deps);
        // 支払い・鍵の問題でも、読めた分と費用は先に取り込む（PR #348 の ai-review の指摘）
        add(TWITTERAPI_MODEL_ID, r.costUsd);
        take(r.posts);
        if (r.unavailable) {
          // しばらく使わない（このあとの英語・「欲しい」の声の検索や、反応の読み取りも）
          pauseTwitterApi();
          if (!xConfigured()) throw new Error(r.unavailable);
          via = "x-api";
          note = `${r.unavailable.slice(0, 120)}。${i + 1}種類目から X の公式で読みました`;
        } else if (r.error) {
          // 混んでいる・その検索だけ断られた（403）などの失敗: X の公式の鍵があれば、この検索から先は X の公式で読む（残りの検索も読み落とさない。PR #509 の ai-review の指摘）
          // 止める印（pauseTwitterApi）は付けない（しばらくすれば直るので、反応の読み取りは次の回に試す）
          if (!xConfigured()) throw new Error(r.error);
          via = "x-api";
          note = `${r.error.slice(0, 120)}。${i + 1}種類目から X の公式で読みました`;
        } else {
          continue;
        }
      }
      const r = await searchRecent(q, undefined, clampPerQuery(perQuery), since, until);
      add("x-api", r.posts.length * X_READ_COST_USD);
      take(r.posts);
    } catch (e) {
      return { posts: [...seen.values()], error: `${queries.length}種類のうち${i + 1}種類目で失敗: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, costs: costs(), note };
    }
  }
  return { posts: [...seen.values()], costs: costs(), note };
}

// 検索の費用を、読み取り先ごとに残す（費用の画面で、X の公式と外の読み取りサービスを分けて見られるように）
export function recordSearchCosts(purpose: string, costs: { via: SearchVia; usd: number }[]) {
  const by = new Map<SearchVia, number>();
  for (const c of costs) by.set(c.via, (by.get(c.via) ?? 0) + c.usd);
  for (const [via, usd] of by) if (usd > 0) db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (NULL, ?, ?, 0, 0, ?, NULL)").run(purpose, via, usd);
}
