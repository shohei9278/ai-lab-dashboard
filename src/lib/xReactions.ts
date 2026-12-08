// 伸びた投稿への反応（返信・引用・作品のリンクを含む投稿）を、外の読み取りサービス twitterapi.io で読む（12/7 に運営者が決めた）
// - X の公式の読み取り（1件 0.005ドル）より約30分の1の値段（1,000件あたり約0.15ドル・1回の呼び出しの最低 0.00015ドル）。X の公式ではない
// - 本投稿の文や画面のスクショでは分からない、遊んだ人が何の瞬間をシェアしたか・どんな形でシェアしたか・何が不満かが、反応に出る
//   （12/7 に手元で、ジオード割り・野球人生スロットの反応278件を読んで確かめた）
// - 鍵は Railway の変数 TWITTERAPI_IO_KEY。なければ何もしない（今の分析はそのまま動く）
// - 無料の間は「5秒に1回まで」なので、呼び出しの間を空ける。混んでいる（503・429）ときは待って2回までやり直す（失敗した呼び出しは課金されない）

export const TWITTERAPI_BASE = "https://api.twitterapi.io";
export const TWITTERAPI_PER_TWEET_USD = 0.00015;
export const TWITTERAPI_MIN_CALL_USD = 0.00015;
// 呼び出しの間（ミリ秒）。無料の間の上限（5秒に1回）に合わせる
export const TWITTERAPI_GAP_MS = 5_500;

export type ReactionTweet = {
  id: string; text: string; likes: number; kind: "reply" | "quote" | "share";
  media: "video" | "image" | null;
  files?: MediaFile[]; // 付いている画像・動画の置き場所（X の置き場だけ。見るときだけ使い、DB には残さない。reactionMedia.ts）
};
export type MediaFile = { type: "video" | "image"; url: string };

export const twitterApiConfigured = () => !!process.env.TWITTERAPI_IO_KEY;

// 支払い（入金の残り）・鍵の問題で使えない（401・402・403）。待っても直らないので、読んだ結果としては扱わない
// （12/7 に、お試し分を使い切って 402 になった投稿を「反応なし」と記録してしまった）
export class TwitterApiUnavailable extends Error {}

// 使えないと分かったら、しばらく（TWITTERAPI_PAUSE_MS）反応の読み取りと検索の両方で使わない（サーバーの中だけで覚える。PR #348 の ai-review の指摘）
export const TWITTERAPI_PAUSE_MS = 6 * 3_600_000;
const gp = globalThis as unknown as { __twitterApiPausedUntil?: number };
export const pauseTwitterApi = (now = Date.now()) => { gp.__twitterApiPausedUntil = now + TWITTERAPI_PAUSE_MS; };
export const twitterApiPaused = (now = Date.now()) => (gp.__twitterApiPausedUntil ?? 0) > now;
// 鍵があり、止めていない（読みに行ってよい）
export const twitterApiUsable = (now = Date.now()) => twitterApiConfigured() && !twitterApiPaused(now);

type RawTweet = { id?: unknown; text?: unknown; likeCount?: unknown; extendedEntities?: unknown };
type Page = { tweets?: unknown; has_next_page?: unknown; next_cursor?: unknown };
export type ReactionDeps = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> };

const g = globalThis as unknown as { __twitterApiLast?: number };
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 1回呼ぶ。前の呼び出しから TWITTERAPI_GAP_MS あける。混んでいたら待ってやり直す。だめなら投げる
async function call(path: string, params: Record<string, string>, deps: ReactionDeps): Promise<Page> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? realSleep;
  const u = new URL(path, TWITTERAPI_BASE);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = (g.__twitterApiLast ?? 0) + TWITTERAPI_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    g.__twitterApiLast = Date.now();
    const res = await f(u, { headers: { "X-API-Key": process.env.TWITTERAPI_IO_KEY ?? "" }, signal: AbortSignal.timeout(30_000) });
    if (res.ok) return ((await res.json().catch(() => ({}))) ?? {}) as Page;
    if (res.status === 401 || res.status === 402 || res.status === 403) throw new TwitterApiUnavailable(`twitterapi.io を使えません（${res.status}。入金の残りか鍵を確かめてください）`);
    if (res.status !== 503 && res.status !== 429) throw new Error(`反応を読めませんでした（${res.status}）`);
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 10_000);
  }
  throw new Error("反応の読み取りが混み合っていて、読めませんでした");
}

// 画像・動画の情報が変な形（配列でない・null が混ざる など）なら、画像・動画なしとして扱う（読み取りを止めない。PR #347 の ai-review の指摘）
const mediaOf = (t: RawTweet): ReactionTweet["media"] => {
  const raw: unknown = typeof t.extendedEntities === "object" && t.extendedEntities !== null ? (t.extendedEntities as { media?: unknown }).media : null;
  const m = Array.isArray(raw) ? raw.filter((x): x is { type?: unknown } => typeof x === "object" && x !== null) : [];
  return m.some((x) => x.type === "video" || x.type === "animated_gif") ? "video" : m.length ? "image" : null;
};

// 画像・動画の置き場所。X の画像・動画の置き場（pbs.twimg.com・video.twimg.com）の https だけを使う
// 画像は小さめの版。動画は mp4 のうち、いちばん軽いもの
const onHost = (u: unknown, host: string): URL | null => {
  try {
    const x = new URL(String(u));
    return x.protocol === "https:" && x.hostname === host ? x : null;
  } catch {
    return null;
  }
};
export function filesOf(t: { extendedEntities?: unknown }): MediaFile[] {
  const raw = typeof t.extendedEntities === "object" && t.extendedEntities !== null ? (t.extendedEntities as { media?: unknown }).media : null;
  return (Array.isArray(raw) ? raw : []).flatMap((m): MediaFile[] => {
    if (typeof m !== "object" || m === null) return [];
    const x = m as { type?: unknown; media_url_https?: unknown; video_info?: { variants?: unknown } | null };
    if (x.type === "video" || x.type === "animated_gif") {
      const list = (Array.isArray(x.video_info?.variants) ? x.video_info.variants : []) as ({ content_type?: unknown; bitrate?: unknown; url?: unknown } | null)[];
      const url = list.filter((v) => v?.content_type === "video/mp4").sort((a, b) => Number(a?.bitrate ?? 0) - Number(b?.bitrate ?? 0)).map((v) => onHost(v?.url, "video.twimg.com")).find(Boolean);
      return url ? [{ type: "video", url: url.href }] : [];
    }
    const u = onHost(x.media_url_https, "pbs.twimg.com");
    if (!u) return [];
    u.searchParams.set("name", "small");
    return [{ type: "image", url: u.href }];
  });
}

// 何ページかまで読む（途中で失敗したら、そこまでの分を返す）
// 費用は、読めたページごとに「返った件数 × 1件の値段」と「1回の最低料金」の大きいほうを足す（PR #347 の ai-review の指摘）
// 返事の形が崩れたページ（tweets が配列でない など）は、そこで読むのをやめ、読めた分と費用は残す（PR #347 の ai-review の指摘）
// 支払い・鍵の問題（TwitterApiUnavailable）は、投げずに unavailable で返す（それまでに読めた分と費用を残す。PR #348 の ai-review の指摘）
async function pages(path: string, params: Record<string, string>, max: number, kind: ReactionTweet["kind"], deps: ReactionDeps): Promise<{ tweets: ReactionTweet[]; costUsd: number; error?: string; unavailable?: string }> {
  const out: ReactionTweet[] = [];
  let cursor = "";
  let costUsd = 0;
  for (let i = 0; i < max; i++) {
    let page: Page;
    try {
      page = await call(path, { ...params, cursor }, deps);
    } catch (e) {
      if (e instanceof TwitterApiUnavailable) return { tweets: out, costUsd, error: e.message, unavailable: e.message };
      return { tweets: out, costUsd, error: e instanceof Error ? e.message : String(e) };
    }
    const list = typeof page === "object" && page !== null && Array.isArray(page.tweets) ? page.tweets : null;
    costUsd += Math.max((list?.length ?? 0) * TWITTERAPI_PER_TWEET_USD, TWITTERAPI_MIN_CALL_USD);
    if (!list) return { tweets: out, costUsd, error: "反応の返事の形が違いました" };
    for (const t of list) {
      if (typeof t !== "object" || t === null || typeof t.id !== "string" || typeof t.text !== "string") continue;
      out.push({ id: t.id, text: t.text.slice(0, 500), likes: typeof t.likeCount === "number" ? t.likeCount : 0, kind, media: mediaOf(t), files: filesOf(t) });
    }
    if (!page.has_next_page || typeof page.next_cursor !== "string" || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return { tweets: out, costUsd };
}

// 作品のリンクから、シェアを探す検索の書き方に入れる文字列を作る（ホスト名とパス。決まった文字だけ。合わなければ null）
// ホスト名だけだと、同じサイトのほかの作品のシェアが混ざるので、パスまで含める（PR #347 の ai-review の指摘）
export function shareKeyOf(link: string | null): string | null {
  if (!link) return null;
  let u: URL;
  try { u = new URL(link); } catch { return null; }
  const host = u.hostname.replace(/^(www|mobile)\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  const key = `${host}${path}`;
  return /^[a-z0-9.-]+(\/[a-z0-9._~-]+)*$/i.test(key) && key.length <= 120 ? key : /^[a-z0-9.-]+$/i.test(host) && !path ? host : null;
}

// 投稿への反応を読む（返信・引用は3ページ（約60件）まで、作品のリンクを含むほかの人の投稿は2ページ（約40件）まで）
// link: 本文のリンク先（なければ・おかしな文字を含めば、シェアは探さない）。author: 投稿者の名前（@なし。シェアの検索から本人の投稿を外す）
// 支払い・鍵の問題が起きたら、残りの窓口は読まずに unavailable を返す（読めた分と費用は返す）
export async function fetchReactions(tweetId: string, link: string | null, author: string | null, deps: ReactionDeps = {}): Promise<{ tweets: ReactionTweet[]; costUsd: number; errors: string[]; unavailable?: string }> {
  const key = shareKeyOf(link);
  const safeAuthor = author && /^\w{1,15}$/.test(author) ? author : null;
  const plan: [string, Record<string, string>, number, ReactionTweet["kind"]][] = [
    ["/twitter/tweet/replies", { tweetId }, 3, "reply"],
    ["/twitter/tweet/quotes", { tweetId }, 3, "quote"],
    ...(key ? [["/twitter/tweet/advanced_search", { query: `url:"${key}"${safeAuthor ? ` -from:${safeAuthor}` : ""}`, queryType: "Top" }, 2, "share"] as [string, Record<string, string>, number, ReactionTweet["kind"]]] : []),
  ];
  const reads: Awaited<ReturnType<typeof pages>>[] = [];
  for (const [path, params, max, kind] of plan) {
    const r = await pages(path, params, max, kind, deps);
    reads.push(r);
    if (r.unavailable) break;
  }
  const seen = new Set<string>([tweetId]);
  const tweets = reads.flatMap((r) => r.tweets).filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  return { tweets, costUsd: reads.reduce((n, r) => n + r.costUsd, 0), errors: reads.flatMap((r) => (r.error ? [r.error] : [])), unavailable: reads.find((r) => r.unavailable)?.unavailable };
}

// ---- 話題の投稿・「欲しい」の声の検索（12/7 に運営者が決めた。X の公式の検索の代わり） ----
// X の公式の検索の書き方（-is:retweet・-is:reply）を、twitterapi.io の検索（X のウェブ検索の書き方）に直す。ほかの書き方（OR・かっこ・lang:・url:・#）はそのまま通じる
export function toWebQuery(q: string): string {
  return q.replace(/-is:retweet\b/g, "-filter:retweets").replace(/-is:reply\b/g, "-filter:replies");
}
// 公式の検索の結果と同じ形（xPost.ts の XSearchPost）
type SearchPost = {
  id: string; text: string; created_at?: string;
  public_metrics: { like_count: number; retweet_count: number; reply_count: number; quote_count: number; bookmark_count?: number; impression_count?: number };
};
type RawSearchTweet = { id?: unknown; text?: unknown; createdAt?: unknown; likeCount?: unknown; retweetCount?: unknown; replyCount?: unknown; quoteCount?: unknown; bookmarkCount?: unknown; viewCount?: unknown };
const n0 = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

// since〜until（ISO）の投稿を、話題の順（Top）に max 件まで読む（1ページ約20件）。費用は読めたページごとに数える
// 途中で失敗したら、そこまでの分と理由を返す
// 支払い・鍵の問題は、投げずに unavailable で返す（読めた分と費用を残す。PR #348 の ai-review の指摘）
export async function searchTopPosts(query: string, since: string, until: string | undefined, max: number, deps: ReactionDeps = {}): Promise<{ posts: SearchPost[]; costUsd: number; error?: string; unavailable?: string }> {
  const time = `since_time:${unix(since)}${until ? ` until_time:${unix(until)}` : ""}`;
  const out: SearchPost[] = [];
  let cursor = "";
  let costUsd = 0;
  const maxPages = Math.max(1, Math.ceil(max / 20));
  for (let i = 0; i < maxPages && out.length < max; i++) {
    let page: Page;
    try {
      page = await call("/twitter/tweet/advanced_search", { query: `${toWebQuery(query)} ${time}`, queryType: "Top", cursor }, deps);
    } catch (e) {
      if (e instanceof TwitterApiUnavailable) return { posts: out.slice(0, max), costUsd, error: e.message, unavailable: e.message };
      return { posts: out, costUsd, error: e instanceof Error ? e.message : String(e) };
    }
    const list = typeof page === "object" && page !== null && Array.isArray(page.tweets) ? (page.tweets as unknown[]) : null;
    costUsd += Math.max((list?.length ?? 0) * TWITTERAPI_PER_TWEET_USD, TWITTERAPI_MIN_CALL_USD);
    if (!list) return { posts: out, costUsd, error: "検索の返事の形が違いました" };
    for (const raw of list) {
      if (typeof raw !== "object" || raw === null) continue;
      const t = raw as RawSearchTweet;
      if (typeof t.id !== "string" || typeof t.text !== "string") continue;
      const at = typeof t.createdAt === "string" ? Date.parse(t.createdAt) : NaN;
      out.push({
        id: t.id, text: t.text, created_at: Number.isFinite(at) ? new Date(at).toISOString() : undefined,
        public_metrics: { like_count: n0(t.likeCount), retweet_count: n0(t.retweetCount), reply_count: n0(t.replyCount), quote_count: n0(t.quoteCount), bookmark_count: n0(t.bookmarkCount), impression_count: n0(t.viewCount) },
      });
    }
    if (!page.has_next_page || typeof page.next_cursor !== "string" || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return { posts: out.slice(0, max), costUsd };
}
