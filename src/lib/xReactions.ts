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
};

export const twitterApiConfigured = () => !!process.env.TWITTERAPI_IO_KEY;

type RawTweet = { id?: unknown; text?: unknown; likeCount?: unknown; extendedEntities?: { media?: { type?: string }[] } };
type Page = { tweets?: RawTweet[]; has_next_page?: boolean; next_cursor?: string };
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
    if (res.status !== 503 && res.status !== 429) throw new Error(`反応を読めませんでした（${res.status}）`);
    const after = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 10_000);
  }
  throw new Error("反応の読み取りが混み合っていて、読めませんでした");
}

const mediaOf = (t: RawTweet): ReactionTweet["media"] => {
  const m = t.extendedEntities?.media ?? [];
  return m.some((x) => x.type === "video" || x.type === "animated_gif") ? "video" : m.length ? "image" : null;
};

// 何ページかまで読む（途中で失敗したら、そこまでの分を返す）。calls: 呼んだ回数（費用の計算に使う）
async function pages(path: string, params: Record<string, string>, max: number, kind: ReactionTweet["kind"], deps: ReactionDeps): Promise<{ tweets: ReactionTweet[]; calls: number; error?: string }> {
  const out: ReactionTweet[] = [];
  let cursor = "";
  let calls = 0;
  for (let i = 0; i < max; i++) {
    let page: Page;
    try {
      page = await call(path, { ...params, cursor }, deps);
    } catch (e) {
      return { tweets: out, calls, error: e instanceof Error ? e.message : String(e) };
    }
    calls++;
    for (const t of page.tweets ?? []) {
      if (typeof t.id !== "string" || typeof t.text !== "string") continue;
      out.push({ id: t.id, text: t.text.slice(0, 500), likes: typeof t.likeCount === "number" ? t.likeCount : 0, kind, media: mediaOf(t) });
    }
    if (!page.has_next_page || !page.next_cursor) break;
    cursor = page.next_cursor;
  }
  return { tweets: out, calls };
}

// 投稿への反応を読む（返信・引用は3ページ（約60件）まで、作品のリンクを含むほかの人の投稿は2ページ（約40件）まで）
// link: 本文のリンク先のホスト名（なければシェアは探さない）。author: 投稿者の名前（@なし。シェアの検索から本人の投稿を外す）
export async function fetchReactions(tweetId: string, link: string | null, author: string | null, deps: ReactionDeps = {}): Promise<{ tweets: ReactionTweet[]; costUsd: number; errors: string[] }> {
  const reads = [
    await pages("/twitter/tweet/replies", { tweetId }, 3, "reply", deps),
    await pages("/twitter/tweet/quotes", { tweetId }, 3, "quote", deps),
  ];
  // 検索の書き方に入るので、ホスト名と名前は決まった文字だけ通す
  if (link && /^[a-z0-9.-]+$/i.test(link)) {
    const safeAuthor = author && /^\w{1,15}$/.test(author) ? author : null;
    reads.push(await pages("/twitter/tweet/advanced_search", { query: `url:"${link}"${safeAuthor ? ` -from:${safeAuthor}` : ""}`, queryType: "Top" }, 2, "share", deps));
  }
  const seen = new Set<string>([tweetId]);
  const tweets = reads.flatMap((r) => r.tweets).filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  const calls = reads.reduce((n, r) => n + r.calls, 0);
  const n = reads.reduce((m, r) => m + r.tweets.length, 0);
  return { tweets, costUsd: Math.max(n * TWITTERAPI_PER_TWEET_USD, calls * TWITTERAPI_MIN_CALL_USD), errors: reads.flatMap((r) => (r.error ? [r.error] : [])) };
}
