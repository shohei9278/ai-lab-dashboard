// 伸びた投稿への反応（返信・引用・作品のリンクを含む投稿）を、外の読み取りサービスで読む（12/7 に運営者が決めた）
// - 読み取り先は TwitterAPIs（api.twitterapis.com）。12/7 から使っていた twitterapi.io が 12/19 にサービスを終えた（どの呼び出しも 410）ので、
//   12/21 に運営者が乗り換えると決めた。X の公式ではない
// - 1回の呼び出し（1ページ・約20件）で 0.0008ドル。1,000件あたり約0.04ドル（X の公式の1件 0.005ドルの100分の1ほど）。混雑・上限（429・502・503・504）は課金されない
// - 本投稿の文や画面のスクショでは分からない、遊んだ人が何の瞬間をシェアしたか・どんな形でシェアしたか・何が不満かが、反応に出る
//   （12/7 に手元で、ジオード割り・野球人生スロットの反応278件を読んで確かめた）
// - 鍵は Railway の変数 TWITTERAPIS_KEY。なければ何もしない（今の分析はそのまま動く。検索は X の公式で読む）
// - 上限は1分に600回なので、呼び出しの間を少し空けるだけにする。混んでいる（429・502・503・504）ときは待って2回までやり直す

export const TWITTERAPI_BASE = "https://api.twitterapis.com";
// 1回の呼び出しの値段（返った件数によらない）。1件あたりの目安は、1ページ約20件で割ったもの（画面の見積もり用）
export const TWITTERAPI_PER_CALL_USD = 0.0008;
export const TWITTERAPI_PER_TWEET_USD = TWITTERAPI_PER_CALL_USD / 20;
// 呼び出しの間（ミリ秒）
export const TWITTERAPI_GAP_MS = 1_000;
// 費用の記録に使う読み取り先の名前（ai_calls の model_id。前の twitterapi.io は "twitterapi-io"）
export const TWITTERAPI_MODEL_ID = "twitterapis";

export type ReactionTweet = {
  id: string; text: string; likes: number; kind: "reply" | "quote" | "share";
  media: "video" | "image" | null;
  files?: MediaFile[]; // 付いている画像・動画の置き場所（X の置き場だけ。見るときだけ使い、DB には残さない。reactionMedia.ts）
};
export type MediaFile = { type: "video" | "image"; url: string };

export const twitterApiConfigured = () => !!process.env.TWITTERAPIS_KEY;

// 支払い（入金の残り）・鍵の問題（401・402）と、サービスの終了（410。twitterapi.io は 12/19 にこれで終わった）で使えない。
// 待っても直らないので、読んだ結果としては扱わない（12/7 に、お試し分を使い切って 402 になった投稿を「反応なし」と記録してしまった）
// 403 は TwitterAPIs では「X の側が断った（鍵のかかった人の投稿など）」なので、その投稿だけの失敗として扱う
export class TwitterApiUnavailable extends Error {}
// 混んでいて読めなかった（429・502・503・504 を待ってやり直しても）。しばらくすれば直るので止めないが、検索はその回だけ X の公式で読む
export class TwitterApiBusy extends Error {}

// 使えないと分かったら、しばらく（TWITTERAPI_PAUSE_MS）反応の読み取りと検索の両方で使わない（サーバーの中だけで覚える。PR #348 の ai-review の指摘）
export const TWITTERAPI_PAUSE_MS = 6 * 3_600_000;
const gp = globalThis as unknown as { __twitterApiPausedUntil?: number };
export const pauseTwitterApi = (now = Date.now()) => { gp.__twitterApiPausedUntil = now + TWITTERAPI_PAUSE_MS; };
export const twitterApiPaused = (now = Date.now()) => (gp.__twitterApiPausedUntil ?? 0) > now;
// 鍵があり、止めていない（読みに行ってよい）
export const twitterApiUsable = (now = Date.now()) => twitterApiConfigured() && !twitterApiPaused(now);

type RawTweet = { id?: unknown; text?: unknown; favorite_count?: unknown; media?: unknown; extendedEntities?: unknown; extended_entities?: unknown };
// has_more は引用だけが返す（false なら終わり）。ほかは、投稿が0件・next_cursor がないときに終わる
type Page = { tweets?: unknown; has_more?: unknown; next_cursor?: unknown };
export type ReactionDeps = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> };

const g = globalThis as unknown as { __twitterApiLast?: number; __twitterApiSlot?: Promise<void> };
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 送る順番を1つずつ取る（検索と反応の読み取りが重なっても、送り始めの間を TWITTERAPI_GAP_MS あける。PR #509 の ai-review の指摘）
async function slot(sleep: (ms: number) => Promise<void>): Promise<void> {
  const mine = (g.__twitterApiSlot ?? Promise.resolve()).then(async () => {
    const wait = (g.__twitterApiLast ?? 0) + TWITTERAPI_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    g.__twitterApiLast = Date.now();
  });
  g.__twitterApiSlot = mine.catch(() => {});
  await mine;
}

// 1回呼ぶ。前の呼び出しから TWITTERAPI_GAP_MS あける。混んでいたら待ってやり直す。だめなら投げる
async function call(path: string, params: Record<string, string>, deps: ReactionDeps): Promise<Page> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? realSleep;
  const u = new URL(path, TWITTERAPI_BASE);
  // 空の値（最初のページの cursor など）は送らない
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  for (let attempt = 0; attempt < 3; attempt++) {
    await slot(sleep);
    const res = await f(u, { headers: { Authorization: `Bearer ${process.env.TWITTERAPIS_KEY ?? ""}` }, signal: AbortSignal.timeout(30_000) });
    if (res.ok) return ((await res.json().catch(() => ({}))) ?? {}) as Page;
    if (res.status === 401 || res.status === 402) throw new TwitterApiUnavailable(`TwitterAPIs を使えません（${res.status}。入金の残りか鍵を確かめてください）`);
    if (res.status === 410) throw new TwitterApiUnavailable("読み取りサービスが終わっています（410）");
    if (![429, 502, 503, 504].includes(res.status)) throw new Error(`反応を読めませんでした（${res.status}）`);
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 10_000);
  }
  throw new TwitterApiBusy("読み取りが混み合っていて、読めませんでした");
}

// 画像・動画の情報が変な形（配列でない・null が混ざる など）なら、画像・動画なしとして扱う（読み取りを止めない。PR #347 の ai-review の指摘）
// 画像・動画の並び。TwitterAPIs の説明書には形が書いていないので、media（並び）と、X の形（extended_entities.media・extendedEntities.media）のどれでも読む
// 概要だけの並びと詳しい並びが両方あることもあるので、どれか1つに決めず、全部の候補を返す（PR #509 の ai-review の指摘）
function mediaLists(t: { media?: unknown; extendedEntities?: unknown; extended_entities?: unknown }): unknown[][] {
  const inner = (v: unknown) => (typeof v === "object" && v !== null ? (v as { media?: unknown }).media : null);
  return [t.media, inner(t.extended_entities), inner(t.extendedEntities)].filter((raw): raw is unknown[] => Array.isArray(raw) && raw.length > 0);
}
const mediaOf = (t: RawTweet): ReactionTweet["media"] => {
  const raw = mediaLists(t).flat();
  const m = raw.filter((x): x is { type?: unknown } => typeof x === "object" && x !== null);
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
// 候補の並びを順に見て、取り出せるファイルがある最初の並びを使う（同じ画像を2回数えない）
export function filesOf(t: { media?: unknown; extendedEntities?: unknown; extended_entities?: unknown }): MediaFile[] {
  for (const list of mediaLists(t)) {
    const files = filesIn(list);
    if (files.length) return files;
  }
  return [];
}
function filesIn(list: unknown[]): MediaFile[] {
  return list.flatMap((m): MediaFile[] => {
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
// 費用は、読めたページごとに1回の値段を足す（TwitterAPIs は返った件数によらず1回いくら）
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
    costUsd += TWITTERAPI_PER_CALL_USD;
    if (!list) return { tweets: out, costUsd, error: "反応の返事の形が違いました" };
    for (const t of list) {
      if (typeof t !== "object" || t === null || typeof t.id !== "string" || typeof t.text !== "string") continue;
      out.push({ id: t.id, text: t.text.slice(0, 500), likes: typeof t.favorite_count === "number" ? t.favorite_count : 0, kind, media: mediaOf(t), files: filesOf(t) });
    }
    if (!list.length || page.has_more === false || typeof page.next_cursor !== "string" || !page.next_cursor) break;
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
    ["/twitter/tweet/replies", { id: tweetId }, 3, "reply"],
    ["/twitter/tweet/quotes", { id: tweetId, count: "20" }, 3, "quote"],
    ...(key ? [["/twitter/tweet/advanced_search", { query: `url:"${key}"${safeAuthor ? ` -from:${safeAuthor}` : ""}`, product: "Top" }, 2, "share"] as [string, Record<string, string>, number, ReactionTweet["kind"]]] : []),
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
// X の公式の検索の書き方（-is:retweet・-is:reply）を、外の読み取りサービスの検索（X のウェブ検索の書き方）に直す。ほかの書き方（OR・かっこ・lang:・url:・#）はそのまま通じる
export function toWebQuery(q: string): string {
  return q.replace(/-is:retweet\b/g, "-filter:retweets").replace(/-is:reply\b/g, "-filter:replies");
}
// 公式の検索の結果と同じ形（xPost.ts の XSearchPost）
type SearchPost = {
  id: string; text: string; created_at?: string;
  public_metrics: { like_count: number; retweet_count: number; reply_count: number; quote_count: number; bookmark_count?: number; impression_count?: number };
};
type RawSearchTweet = { id?: unknown; text?: unknown; created_at?: unknown; favorite_count?: unknown; retweet_count?: unknown; reply_count?: unknown; quote_count?: unknown; bookmark_count?: unknown; view_count?: unknown };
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
      page = await call("/twitter/tweet/advanced_search", { query: `${toWebQuery(query)} ${time}`, product: "Top", cursor }, deps);
    } catch (e) {
      if (e instanceof TwitterApiUnavailable) return { posts: out.slice(0, max), costUsd, error: e.message, unavailable: e.message };
      return { posts: out, costUsd, error: e instanceof Error ? e.message : String(e) };
    }
    const list = typeof page === "object" && page !== null && Array.isArray(page.tweets) ? (page.tweets as unknown[]) : null;
    costUsd += TWITTERAPI_PER_CALL_USD;
    if (!list) return { posts: out, costUsd, error: "検索の返事の形が違いました" };
    for (const raw of list) {
      if (typeof raw !== "object" || raw === null) continue;
      const t = raw as RawSearchTweet;
      if (typeof t.id !== "string" || typeof t.text !== "string") continue;
      // 日時は「Tue Feb 20 14:02:11 +0000 2026」の形（読めなければ付けない）
      const at = typeof t.created_at === "string" ? Date.parse(t.created_at) : NaN;
      out.push({
        id: t.id, text: t.text, created_at: Number.isFinite(at) ? new Date(at).toISOString() : undefined,
        public_metrics: { like_count: n0(t.favorite_count), retweet_count: n0(t.retweet_count), reply_count: n0(t.reply_count), quote_count: n0(t.quote_count), bookmark_count: n0(t.bookmark_count), impression_count: n0(t.view_count) },
      });
    }
    if (!list.length || typeof page.next_cursor !== "string" || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return { posts: out.slice(0, max), costUsd };
}
