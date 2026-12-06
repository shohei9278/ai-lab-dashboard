import { postToX, xConfigured } from "./xPost";

// Buffer 経由で X に投稿する（12/6 に運営者が決めた。X の API はリンク付きの投稿が1件 $0.20 かかるため）
// Buffer の API（https://developers.buffer.com）。運営のアカウントの Buffer に X をつなぎ、API キーを環境変数に入れる
//   BUFFER_API_KEY … Buffer の設定（https://publish.buffer.com/settings/api）で発行したキー
//   BUFFER_X_CHANNEL_ID … 任意。Buffer につないだ X のチャンネルの番号（なければ、つないだチャンネルから X を1つ探す）
// キーがあれば Buffer で出し、Buffer が受け付けなかったときだけ X の API で出し直す（宣伝を止めないため）
// Buffer が受け付けたあとに失敗・時間切れになったときは、X の API で出し直さない（同じ投稿が2回出るのを防ぐ）
// 反応（いいね・表示回数）の取り込みは、これまでどおり X の API で読む（postReactions.ts）
const ENDPOINT = "https://api.buffer.com";

export const bufferConfigured = () => !!process.env.BUFFER_API_KEY;

export type BufferDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  // 投稿のURLが返ってくるまで待つ長さと、読み直す間隔
  waitMs?: number;
  pollMs?: number;
  // Buffer が受け付けなかったときに出し直す X の API（テストで差し替える）
  postX?: (text: string) => Promise<{ id: string; url: string }>;
  xReady?: () => boolean;
};

// 出した結果。url は、時間切れで X の投稿のURLが分からなかったときは null（専用リンクからの訪問は数えられる）
// costUsd: 実際にかかった費用（Buffer 経由は 0）。note: 記録に残すこと（出し直した理由・時間切れなど）
export type XPostResult = { url: string | null; costUsd: number; via: "buffer" | "x-api"; note?: string };

class BufferRejected extends Error {}

async function gql<T>(query: string, variables: Record<string, unknown>, f: typeof fetch): Promise<T> {
  const res = await f(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.BUFFER_API_KEY ?? ""}` },
    body: JSON.stringify({ query, variables }),
  });
  const data = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message?: string }[] };
  if (!res.ok || data.errors?.length || !data.data) {
    throw new Error(`Buffer の API でエラー（${res.status}）: ${(data.errors?.map((e) => e.message).join(" / ") ?? "").slice(0, 200)}`);
  }
  return data.data;
}

const g = globalThis as unknown as { __aiLabBufferXChannel?: string };

// Buffer につないだ X のチャンネル（service が twitter）。2つ以上つながっていたら、どれに出すか決められないので止める
export async function bufferXChannel(f: typeof fetch = fetch): Promise<string> {
  const fixed = process.env.BUFFER_X_CHANNEL_ID?.trim();
  if (fixed) return fixed;
  if (g.__aiLabBufferXChannel) return g.__aiLabBufferXChannel;
  const orgs = await gql<{ account: { organizations: { id: string }[] } }>("query { account { organizations { id } } }", {}, f);
  const found: string[] = [];
  for (const o of orgs.account.organizations) {
    const ch = await gql<{ channels: { id: string; service: string; isQueuePaused: boolean }[] }>(
      `query { channels(input: { organizationId: ${JSON.stringify(o.id)} }) { id service isQueuePaused } }`, {}, f);
    found.push(...ch.channels.filter((c) => c.service === "twitter").map((c) => c.id));
  }
  if (found.length !== 1) throw new Error(found.length ? `Buffer に X のチャンネルが${found.length}つつながっていて、どれに出すか決められません（BUFFER_X_CHANNEL_ID で決めてください）` : "Buffer に X のチャンネルがつながっていません");
  g.__aiLabBufferXChannel = found[0];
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
const one = <T>(v: T | T[]): T | undefined => (Array.isArray(v) ? v[0] : v);

// X に投稿する（Buffer のキーがあれば Buffer で、なければ X の API で）
export async function postX(text: string, deps: BufferDeps = {}): Promise<XPostResult> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const postXApi = deps.postX ?? ((t: string) => postToX(t));
  const xReady = deps.xReady ?? xConfigured;
  if (!bufferConfigured()) {
    const r = await postXApi(text);
    return { url: r.url, costUsd: 0.2, via: "x-api" };
  }
  let id: string;
  try {
    const channelId = await bufferXChannel(f);
    const out = await gql<{ createPost: { __typename: string; post?: { id: string } | { id: string }[]; message?: string } | { __typename: string; post?: { id: string } | { id: string }[]; message?: string }[] }>(CREATE, {
      input: { text, channelId, schedulingType: "automatic", mode: "shareNow", assets: [], needsApproval: false },
    }, f);
    const r = one(out.createPost);
    const post = r?.post ? one(r.post) : undefined;
    if (!post?.id) throw new BufferRejected(`Buffer が投稿を受け付けませんでした（${r?.__typename ?? "返事なし"}）: ${(r?.message ?? "").slice(0, 200)}`);
    id = post.id;
  } catch (e) {
    // 受け付ける前に失敗したので、X の API で出し直しても2回は出ない
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    if (!xReady()) throw new Error(`${why}（X の API のキーもないため、出し直せませんでした）`);
    const r = await postXApi(text);
    return { url: r.url, costUsd: 0.2, via: "x-api", note: `Buffer で出せなかったため、X の API で出し直しました: ${why}` };
  }
  // 受け付けたあとは、X の投稿のURLが返ってくるまで読み直す（失敗・時間切れでも、X の API では出し直さない）
  const waitMs = deps.waitMs ?? 90_000;
  const pollMs = deps.pollMs ?? 3_000;
  for (let waited = 0; waited <= waitMs; waited += pollMs) {
    await sleep(pollMs);
    let row: PostRow | undefined;
    try {
      row = one((await gql<{ post: PostRow | PostRow[] }>(READ, { id }, f)).post);
    } catch {
      continue; // 読み直しの失敗は、次の回にもう一度読む
    }
    if (!row) continue;
    if (row.status === "error") throw new Error(`Buffer から X への投稿に失敗しました: ${(row.error?.message ?? "").slice(0, 200)}`);
    if (row.status === "sent" && row.externalLink) return { url: normalizeXLink(row.externalLink), costUsd: 0, via: "buffer" };
  }
  return { url: null, costUsd: 0, via: "buffer", note: `Buffer は受け付けましたが、${Math.round(waitMs / 1000)}秒たっても X の投稿のURLが返ってきませんでした（Buffer の投稿 ${id}。反応の取り込みはできませんが、専用リンクからの訪問は数えます）` };
}
