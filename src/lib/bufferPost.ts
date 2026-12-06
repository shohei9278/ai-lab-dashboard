import { X_POST_COST_USD, postToX, xConfigured } from "./xPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
// Buffer の API（https://developers.buffer.com）。運営のアカウントの Buffer に X をつなぎ、API キーを環境変数に入れる
//   BUFFER_API_KEY … Buffer の設定（https://publish.buffer.com/settings/api）で発行したキー
//   BUFFER_X_CHANNEL_ID … 任意。Buffer につないだ X のチャンネルの番号（なければ、つないだチャンネルから X を1つ探す）
// キーがあれば Buffer で出し、Buffer がはっきり受け付けなかったときだけ X の API で出し直す（宣伝を止めないため）
// 受け付けたか分からないとき（送ったあとに通信が切れた・Buffer の不調）と、受け付けたあとの失敗・時間切れでは、X の API で出し直さない
// （同じ投稿が2回出るのを防ぐ。出し損ねても宣伝が1回減るだけのほうが害が小さい。PR #336 の ai-review の指摘）
// 反応（いいね・表示回数）の取り込みは、これまでどおり X の API で読む（postReactions.ts）
const ENDPOINT = "https://api.buffer.com";

export const bufferConfigured = () => !!process.env.BUFFER_API_KEY;

export type BufferDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // 投稿のURLが返ってくるまで待つ長さ（受け付けた時から時計で数える）と、読み直す間隔
  waitMs?: number;
  pollMs?: number;
  // Buffer が受け付けなかったときに出し直す X の API（テストで差し替える）
  postX?: (text: string) => Promise<{ id: string; url: string }>;
  xReady?: () => boolean;
};

// 出した結果。url は、時間切れ・結果不明で X の投稿のURLが分からなかったときは null（専用リンクからの訪問は数えられる）
// costUsd: 実際にかかった費用（Buffer 経由は 0）。note: 記録に残すこと（出し直した理由・時間切れ・結果不明など）
export type XPostResult = { url: string | null; costUsd: number; via: "buffer" | "x-api"; note?: string };

// Buffer の API の失敗。definite: Buffer がはっきり断った（入力の誤り・認証・エラーの返事）。false は、届いたか・受け付けたかが分からない
export class BufferError extends Error {
  constructor(message: string, readonly definite: boolean) { super(message); }
}

// 1回の問い合わせ。timeoutMs を渡したら、その時間で打ち切る（打ち切りは「分からない」の側）
async function gql<T>(query: string, variables: Record<string, unknown>, f: typeof fetch, timeoutMs?: number): Promise<T> {
  let res: Response;
  try {
    res = await f(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.BUFFER_API_KEY ?? ""}` },
      body: JSON.stringify({ query, variables }),
      ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(Math.max(1, timeoutMs)) } : {}),
    });
  } catch (e) {
    throw new BufferError(`Buffer に届いたか分かりません: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, false);
  }
  let data: { data?: T; errors?: { message?: string }[] };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new BufferError(`Buffer の返事を読めませんでした（${res.status}）`, false);
  }
  if (res.status >= 500) throw new BufferError(`Buffer の不調（${res.status}）`, false);
  if (!res.ok || data.errors?.length || !data.data) {
    throw new BufferError(`Buffer の API でエラー（${res.status}）: ${(data.errors?.map((e) => e.message).join(" / ") ?? "").slice(0, 200)}`, true);
  }
  return data.data;
}

// Buffer につないだ X のチャンネル（service が twitter）。2つ以上つながっていたら、どれに出すか決められないので止める
// 覚えておかず、投稿のたびに確かめる（あとで X のアカウントをつなぎ足したときに、前のアカウントに出し続けないように。PR #336 の ai-review の指摘）
export async function bufferXChannel(f: typeof fetch = fetch): Promise<string> {
  const fixed = process.env.BUFFER_X_CHANNEL_ID?.trim();
  if (fixed) return fixed;
  const orgs = await gql<{ account: { organizations: { id: string }[] } }>("query { account { organizations { id } } }", {}, f);
  const found: string[] = [];
  for (const o of orgs.account.organizations) {
    const ch = await gql<{ channels: { id: string; service: string; isQueuePaused: boolean }[] }>(
      `query { channels(input: { organizationId: ${JSON.stringify(o.id)} }) { id service isQueuePaused } }`, {}, f);
    found.push(...ch.channels.filter((c) => c.service === "twitter").map((c) => c.id));
  }
  if (found.length !== 1) throw new Error(found.length ? `Buffer に X のチャンネルが${found.length}つつながっていて、どれに出すか決められません（BUFFER_X_CHANNEL_ID で決めてください）` : "Buffer に X のチャンネルがつながっていません");
  return found[0];
}

// Buffer の投稿のURL（外部のリンク）から、X の投稿の番号を取り出して、ほかの X の投稿と同じ形のURLにそろえる（反応の取り込みが番号を読むため）
export function normalizeXLink(link: string): string {
  const m = link.match(/\/status(?:es)?\/(\d{5,25})/);
  return m ? `https://x.com/i/web/status/${m[1]}` : link;
}

const CREATE = `mutation ($input: CreatePostInput!) {
  createPost(input: $input) {
    __typename
    ... on PostActionSuccess { post { id } }
    ... on MutationError { message }
  }
}`;
const READ = "query ($id: PostId!) { post(input: { id: $id }) { id status externalLink error { message } } }";

type PostRow = { id: string; status: string; externalLink: string | null; error: { message: string } | null };
type CreateRow = { __typename: string; post?: { id: string } | { id: string }[]; message?: string };
const one = <T>(v: T | T[]): T | undefined => (Array.isArray(v) ? v[0] : v);

// X に投稿する（Buffer のキーがあれば Buffer で、なければ X の API で）
export async function postX(text: string, deps: BufferDeps = {}): Promise<XPostResult> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const now = deps.now ?? Date.now;
  const postXApi = deps.postX ?? ((t: string) => postToX(t));
  const xReady = deps.xReady ?? xConfigured;
  if (!bufferConfigured()) {
    const r = await postXApi(text);
    return { url: r.url, costUsd: X_POST_COST_USD, via: "x-api" };
  }
  // Buffer がはっきり受け付けなかったときだけ、X の API で出し直す
  const fallback = async (why: string): Promise<XPostResult> => {
    if (!xReady()) throw new Error(`${why}（X の API のキーもないため、出し直せませんでした）`);
    const r = await postXApi(text);
    return { url: r.url, costUsd: X_POST_COST_USD, via: "x-api", note: `Buffer で出せなかったため、X の API で出し直しました: ${why}` };
  };
  // 投稿を送る前の失敗（チャンネルを確かめられない・つながっていない）は、まだ何も送っていないので出し直してよい
  let channelId: string;
  try {
    channelId = await bufferXChannel(f);
  } catch (e) {
    return fallback((e instanceof Error ? e.message : String(e)).slice(0, 200));
  }
  let id: string;
  try {
    const out = await gql<{ createPost: CreateRow | CreateRow[] }>(CREATE, {
      input: { text, channelId, schedulingType: "automatic", mode: "shareNow", assets: [], needsApproval: false },
    }, f);
    const r = one(out.createPost);
    const post = r?.post ? one(r.post) : undefined;
    // エラーの返事（受け付けなかった）は、はっきり断られたので出し直す
    if (!post?.id) return fallback(`Buffer が投稿を受け付けませんでした（${r?.__typename ?? "返事なし"}）: ${(r?.message ?? "").slice(0, 200)}`);
    id = post.id;
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    if (e instanceof BufferError && e.definite) return fallback(msg);
    // 送ったあとに結果が分からない: Buffer が出しているかもしれないので、出し直さず、出したものとして扱う
    return { url: null, costUsd: 0, via: "buffer", note: `Buffer に送ったあと、受け付けたかが分かりませんでした（X の API では出し直していません。X で出ているかを確かめてください）: ${msg}` };
  }
  // 受け付けたあとは、X の投稿のURLが返ってくるまで読み直す（期限は受け付けた時から時計で数える。失敗・時間切れでも、X の API では出し直さない）
  const waitMs = deps.waitMs ?? 90_000;
  const pollMs = deps.pollMs ?? 3_000;
  const deadline = now() + waitMs;
  for (;;) {
    const before = deadline - now();
    if (before <= 0) break;
    await sleep(Math.min(pollMs, before));
    const left = deadline - now();
    if (left <= 0) break;
    let row: PostRow | undefined;
    try {
      row = one((await gql<{ post: PostRow | PostRow[] }>(READ, { id }, f, left)).post);
    } catch {
      continue; // 読み直しの失敗は、期限まで次の回にもう一度読む
    }
    if (!row) continue;
    if (row.status === "error") throw new Error(`Buffer から X への投稿に失敗しました: ${(row.error?.message ?? "").slice(0, 200)}`);
    if (row.status === "sent" && row.externalLink) return { url: normalizeXLink(row.externalLink), costUsd: 0, via: "buffer" };
  }
  return { url: null, costUsd: 0, via: "buffer", note: `Buffer は受け付けましたが、${Math.round(waitMs / 1000)}秒たっても X の投稿のURLが返ってきませんでした（Buffer の投稿 ${id}。反応の取り込みはできませんが、専用リンクからの訪問は数えます）` };
}
