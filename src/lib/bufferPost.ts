import { X_POST_COST_USD, postToX, xConfigured } from "./xPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
// Buffer の API（https://developers.buffer.com）。運営のアカウントの Buffer に X をつなぎ、API キーを環境変数に入れる
//   BUFFER_API_KEY … Buffer の設定（https://publish.buffer.com/settings/api）で発行したキー
//   BUFFER_X_CHANNEL_ID … 任意。Buffer につないだ X のチャンネルの番号（なければ、つないだチャンネルから X を1つ探す）
// キーがあれば Buffer で出す。X の API で出し直すのは、投稿を Buffer に送る前に失敗したとき（X のチャンネルを確かめられない・つながっていない）だけ
// 投稿を送ったあとは、どんな返事でも X の API では出し直さない（同じ投稿が2回出るのを防ぐ。PR #336 の ai-review の指摘で、12/6 に運営者が決めた）
// - はっきり断られたと分かるとき（断ったエラーの種類が返ってきた・入力の誤りや認証で実行前に止まった）: 出せなかったとしてエラーにする（下書きは残り、次の自動投稿でまた Buffer で出す）
// - それ以外（成功なのに番号がない・形が分からない・通信が切れた・打ち切った・Buffer の不調）: 出したもの（要確認）として扱う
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
  // 付ける動画の URL（Buffer が取りに来る。videoUrl.ts の期限付きの URL）。動画付きは Buffer でだけ出す（送る前に失敗しても、X の API で文だけを出さない）
  videoUrl?: string;
};

// 出した結果。url は、時間切れ・結果不明で X の投稿のURLが分からなかったときは null（専用リンクからの訪問は数えられる）
// costUsd: 実際にかかった費用（Buffer 経由は 0）。note: 記録に残すこと（出し直した理由・時間切れ・結果不明など）
// bufferId: Buffer が受け付けた投稿の番号（URL が分からなかったときだけ。あとで読み直して URL を埋める。提案箱 #172）
export type XPostResult = { url: string | null; costUsd: number; via: "buffer" | "x-api"; note?: string; bufferId?: string };

// 読むだけの問い合わせ（チャンネルの確認・投稿の状態）。timeoutMs を渡したら、その時間で打ち切る。失敗はエラーにする
// 投稿を作る問い合わせは、返事の形を見て扱いを決めるので createRaw を使う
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
    throw new Error(`Buffer に届いたか分かりません: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
  let data: { data?: T; errors?: { message?: string }[] };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new Error(`Buffer の返事を読めませんでした（${res.status}）`);
  }
  if (res.status >= 500) throw new Error(`Buffer の不調（${res.status}）`);
  if (!res.ok || data.errors?.length || !data.data) {
    throw new Error(`Buffer の API でエラー（${res.status}）: ${(data.errors?.map((e) => e.message).join(" / ") ?? "").slice(0, 200)}`);
  }
  return data.data;
}

// Buffer につないだ X のチャンネル（service が twitter）。2つ以上つながっていたら、どれに出すか決められないので止める
// 覚えておかず、投稿のたびに確かめる（あとで X のアカウントをつなぎ足したときに、前のアカウントに出し続けないように。PR #336 の ai-review の指摘）
export async function bufferXChannel(f: typeof fetch = fetch, timeoutMs?: number): Promise<string> {
  const fixed = process.env.BUFFER_X_CHANNEL_ID?.trim();
  if (fixed) return fixed;
  const orgs = await gql<{ account: { organizations: { id: string }[] } }>("query { account { organizations { id } } }", {}, f, timeoutMs);
  const found: string[] = [];
  for (const o of orgs.account.organizations) {
    const ch = await gql<{ channels: { id: string; service: string; isQueuePaused: boolean }[] }>(
      `query { channels(input: { organizationId: ${JSON.stringify(o.id)} }) { id service isQueuePaused } }`, {}, f, timeoutMs);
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

// 断ったと分かるエラーの種類（投稿を作らなかった）。UnexpectedError・RestProxyError は、どこまで進んだか分からないので入れない
const REJECTED = new Set(["NotFoundError", "UnauthorizedError", "LimitReachedError", "InvalidInputError"]);
// 送る前の問い合わせ（チャンネルの確認）と、投稿を作る問い合わせの打ち切り
const LOOKUP_TIMEOUT_MS = 20_000;
const CREATE_TIMEOUT_MS = 20_000;

// 投稿を作る問い合わせ。返事の形を自分で見るので、ここではエラーにしない（通信が切れた・打ち切った・読めないときだけ null）
async function createRaw(input: Record<string, unknown>, f: typeof fetch): Promise<{ status: number; data?: { createPost?: CreateRow | CreateRow[] | null }; errors?: { message?: string }[] } | null> {
  try {
    const res = await f(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.BUFFER_API_KEY ?? ""}` },
      body: JSON.stringify({ query: CREATE, variables: { input } }),
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });
    const body = (await res.json()) as { data?: { createPost?: CreateRow | CreateRow[] | null }; errors?: { message?: string }[] };
    return { status: res.status, ...body };
  } catch {
    return null;
  }
}

// X に投稿する（Buffer のキーがあれば Buffer で、なければ X の API で）
export async function postX(text: string, deps: BufferDeps = {}): Promise<XPostResult> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const now = deps.now ?? Date.now;
  const postXApi = deps.postX ?? ((t: string) => postToX(t));
  const xReady = deps.xReady ?? xConfigured;
  if (!bufferConfigured()) {
    if (deps.videoUrl) throw new Error("Buffer のキーがないため、動画付きの投稿は出せません");
    const r = await postXApi(text);
    return { url: r.url, costUsd: X_POST_COST_USD, via: "x-api" };
  }
  // 投稿を送る前の失敗（チャンネルを確かめられない・つながっていない）は、まだ何も送っていないので、X の API で出し直してよい
  let channelId: string;
  try {
    channelId = await bufferXChannel(f, LOOKUP_TIMEOUT_MS);
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    if (deps.videoUrl) throw new Error(`${why}（動画付きの投稿なので、X の API で文だけを出すことはしません）`);
    if (!xReady()) throw new Error(`${why}（X の API のキーもないため、出し直せませんでした）`);
    const r = await postXApi(text);
    return { url: r.url, costUsd: X_POST_COST_USD, via: "x-api", note: `Buffer に送る前に失敗したため、X の API で出しました: ${why}` };
  }
  // ここから先は、X の API では出し直さない
  const unknown = (why: string): XPostResult => ({ url: null, costUsd: 0, via: "buffer", note: `Buffer に送りましたが、出たかが分かりませんでした（X の API では出し直していません。X で出ているかを確かめてください）: ${why.slice(0, 200)}` });
  const assets = deps.videoUrl ? [{ video: { url: deps.videoUrl } }] : [];
  const res = await createRaw({ text, channelId, schedulingType: "automatic", mode: "shareNow", assets, needsApproval: false }, f);
  if (!res) return unknown("通信が切れたか、打ち切りました");
  const r = res.data?.createPost ? one(res.data.createPost) : undefined;
  const post = r?.post ? one(r.post) : undefined;
  let id: string;
  if (post?.id) {
    // 成功の返事に番号があれば、エラーの印が一緒に付いていても、出たかを読みに行く
    id = post.id;
  } else if (r && REJECTED.has(r.__typename)) {
    throw new Error(`Buffer が投稿を受け付けませんでした（${r.__typename}）: ${(r.message ?? "").slice(0, 200)}`);
  } else if (!res.data && res.status >= 400 && res.status < 500 && res.errors?.length) {
    // 入力の誤り・認証などで、実行する前に止まった（返事に data がない）
    throw new Error(`Buffer が投稿を受け付けませんでした（${res.status}）: ${res.errors.map((e) => e.message).join(" / ").slice(0, 200)}`);
  } else {
    return unknown(r ? `${r.__typename}${r.message ? `: ${r.message}` : ""}` : `返事の形が分かりません（${res.status}）`);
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
    // 読んでいる間に期限を過ぎたら、返事は使わない（PR #336 の ai-review の指摘）
    if (now() > deadline) break;
    if (!row) continue;
    if (row.status === "error") throw new Error(`Buffer から X への投稿に失敗しました: ${(row.error?.message ?? "").slice(0, 200)}`);
    if (row.status === "sent" && row.externalLink) return { url: normalizeXLink(row.externalLink), costUsd: 0, via: "buffer" };
  }
  return { url: null, costUsd: 0, via: "buffer", bufferId: id, note: `Buffer は受け付けましたが、${Math.round(waitMs / 1000)}秒たっても X の投稿のURLが返ってきませんでした（Buffer の投稿 ${id}。反応の取り込みはできませんが、専用リンクからの訪問は数えます）` };
}

// Buffer の投稿を読み直して、X に出ていれば投稿のURL（normalizeXLink でそろえた形）を返す。まだ・失敗・読めないときは null
// 90秒で URL が返らなかった投稿の URL を、あとで埋めるのに使う（postReactions.ts の fillBufferLinks。提案箱 #172）
// timeoutMs: 1回の問い合わせを打ち切る時間（読み直し全体の残り時間を渡せるように）
export async function readBufferLink(id: string, f: typeof fetch = fetch, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<string | null> {
  if (!bufferConfigured()) return null;
  try {
    const row = one((await gql<{ post: PostRow | PostRow[] }>(READ, { id }, f, Math.min(timeoutMs, LOOKUP_TIMEOUT_MS))).post);
    return row?.status === "sent" && row.externalLink ? normalizeXLink(row.externalLink) : null;
  } catch {
    return null;
  }
}
