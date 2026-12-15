import { db, getSettings } from "./db";
import { logEvent } from "./loop";
import { bufferConfigured, readBufferLink } from "./bufferPost";
import { threadsFetch, threadsToken } from "./snsApi";
import { X_READ_COST_USD, tweetMetrics, xConfigured } from "./xPost";

// AIの投稿（宣伝・普通の投稿）と、運営者が手で出した投稿についた反応（いいね・返信・リポスト）を取り込む。毎日の計画で「どの手が効いたか」を見るため
// - 投稿の翌日（20時間後）と、3日後（70時間後）の2回。10日より前の投稿は読まない
// - Bluesky は無料の公開API。Threads は分析（insights）の権限があれば無料。X は1件読むごとに費用がかかるので、翌日の1回だけ
// - ただし X で伸びている宣伝の投稿（訪問が GROW_VISITS 人以上・出してから3日以内）は、1・3・6・20・70時間の区切りごとに読み直す（12/14 に運営者が決めた）
//   #101 の動画の投稿は、出した日のうちに表示が850回から3000回を超えたが、翌日の1回だけでは伸び方が分からず、その1回の数で止まっていた。
//   訪問は自分たちのサイトの記録から無料で分かるので、それで伸びている投稿を見分け、当たった投稿にだけ読む費用を使う
// - 自動で読んだ表示回数は、読むたびに新しい数に上書きする（運営者が画面で入れた数は上書きしない。impressions_by_hand）
// - 宣伝の投稿は、読むたびの数を sns_post_reads に残す（どう伸びたかを後から見るため）

type Target = { table: "sns_posts" | "plan_tasks"; id: number; platform: string; url: string; at: string; reactions_at: string | null };
type Reaction = { likes: number; replies: number; reposts: number; impressions?: number | null };

// 伸びている X の投稿とみなす訪問の人数と、読み直す区切り（出してからの時間）
export const GROW_VISITS = 10;
export const GROW_CHECKPOINTS_H = [1, 3, 6, 20, 70] as const;

const g = globalThis as unknown as { __aiLabReactionsAt?: number; __aiLabThreadsInsightsOff?: number; __aiLabBufferLinkTried?: Map<number, number> };

function due(platform: string): Target[] {
  // 1回目: 20時間たって、まだ読んでいない。2回目: 70時間たって、前に読んだのが70時間より前（X は1回目だけ）
  const when = (at: string) => `${at} IS NOT NULL AND julianday('now') - julianday(${at}) <= 10 AND (
    (reactions_at IS NULL AND julianday('now') >= julianday(${at}) + 20.0 / 24)
    ${platform === "x" ? "" : `OR (julianday(reactions_at) < julianday(${at}) + 70.0 / 24 AND julianday('now') >= julianday(${at}) + 70.0 / 24)`})`;
  // X は、運営者が手で出した投稿（author = 'human'）も読む。来訪がいちばん多かった、手で出した動画の投稿が、引用やリポストで伸びたのかを見るため（12/9 に運営者が決めた）
  // 前から読んでいなかった手の投稿は、10日を過ぎていても、30日以内なら1回だけ読む（そのときまでにたまった数になる）
  // Bluesky・Threads は今までどおり AI の投稿だけ。成績の集計（postStats・plan）も、これまでどおり AI の投稿だけを数える（それぞれ author = 'ai' で絞っている）
  const human = platform === "x"
    ? ` OR (author = 'human' AND (${when("posted_at")} OR (reactions_at IS NULL AND posted_at IS NOT NULL AND julianday('now') - julianday(posted_at) <= 30
        AND julianday('now') >= julianday(posted_at) + 20.0 / 24)))`
    : "";
  // X で伸びている宣伝の投稿（AI・手のどちらも）は、まだ読んでいない区切りを過ぎていたら読む
  const grow = platform === "x"
    ? ` OR (visits >= ${GROW_VISITS} AND posted_at IS NOT NULL AND julianday('now') - julianday(posted_at) <= ${(GROW_CHECKPOINTS_H.at(-1)! + 12) / 24} AND (${GROW_CHECKPOINTS_H.map((h) =>
        `(julianday('now') >= julianday(posted_at) + ${h}.0 / 24 AND (reactions_at IS NULL OR julianday(reactions_at) < julianday(posted_at) + ${h}.0 / 24))`).join(" OR ")}))`
    : "";
  const a = db().prepare(`SELECT id, platform, post_url AS url, posted_at AS at, reactions_at FROM sns_posts
    WHERE platform = ? AND status = 'posted' AND post_url IS NOT NULL AND ((author = 'ai' AND ${when("posted_at")})${human}${grow})`).all(platform) as Omit<Target, "table">[];
  const b = db().prepare(`SELECT id, platform, result_url AS url, done_at AS at, reactions_at FROM plan_tasks
    WHERE platform = ? AND kind = 'plain' AND status = 'done' AND result_url IS NOT NULL AND ${when("done_at")}`).all(platform) as Omit<Target, "table">[];
  return [...a.map((r) => ({ ...r, table: "sns_posts" as const })), ...b.map((r) => ({ ...r, table: "plan_tasks" as const }))];
}

function save(t: Target, r: Reaction) {
  // X の宣伝の投稿は、表示回数も残す（案件の画面の「表示回数」の欄。12/4 に運営者が決めた）
  // 自動で読んだ数は、読むたびに上書きする。運営者が手で入れた数（impressions_by_hand）は上書きしない。読めなかったときは今の数のまま
  // 反応と同じ1回の UPDATE で保存する（別々だと、途中で止まったときに読んだ印だけが付き、表示回数が空のまま残って読み直されない。PR #308 の ai-review の指摘）
  const conn = db();
  conn.transaction(() => {
    if (t.table === "sns_posts" && typeof r.impressions === "number") {
      conn.prepare("UPDATE sns_posts SET likes = ?, replies = ?, reposts = ?, impressions = CASE WHEN impressions_by_hand = 1 THEN impressions ELSE ? END, reactions_at = datetime('now') WHERE id = ?").run(r.likes, r.replies, r.reposts, r.impressions, t.id);
    } else {
      conn.prepare(`UPDATE ${t.table} SET likes = ?, replies = ?, reposts = ?, reactions_at = datetime('now') WHERE id = ?`).run(r.likes, r.replies, r.reposts, t.id);
    }
    // 宣伝の投稿は、読んだときの数を履歴に残す（そのときの訪問も一緒に）
    if (t.table === "sns_posts") {
      conn.prepare("INSERT INTO sns_post_reads (post_id, impressions, likes, replies, reposts, visits) SELECT id, ?, ?, ?, ?, visits FROM sns_posts WHERE id = ?")
        .run(typeof r.impressions === "number" ? r.impressions : null, r.likes, r.replies, r.reposts, t.id);
    }
  })();
}

// 読めなかった投稿（消えた投稿など）も、読んだことにする（毎回読みに行かないように）
// 前に読んだ数があれば、その数のまま残す（伸びている投稿を読み直したときに、0 で上書きしない）。初めてなら今までどおり 0 を入れる
// 読めなかったときは、読んだときの数の履歴（sns_post_reads）には入れない
function markUnread(t: Target) {
  if (t.reactions_at) db().prepare(`UPDATE ${t.table} SET reactions_at = datetime('now') WHERE id = ?`).run(t.id);
  else db().prepare(`UPDATE ${t.table} SET likes = 0, replies = 0, reposts = 0, reactions_at = datetime('now') WHERE id = ?`).run(t.id);
}

async function bluesky(targets: Target[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < targets.length; i += 25) {
    const chunk = targets.slice(i, i + 25);
    const uris = chunk.map((t) => {
      const m = t.url.match(/profile\/([^/]+)\/post\/([^/?#]+)/);
      return m ? `at://${m[1]}/app.bsky.feed.post/${m[2]}` : null;
    });
    const qs = uris.filter(Boolean).map((u) => `uris=${encodeURIComponent(u!)}`).join("&");
    if (!qs) continue;
    const res = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?${qs}`);
    const data = (await res.json().catch(() => ({}))) as { posts?: { uri: string; likeCount?: number; replyCount?: number; repostCount?: number; quoteCount?: number }[] };
    const byUri = new Map((data.posts ?? []).map((p) => [p.uri, p]));
    chunk.forEach((t, j) => {
      const p = uris[j] ? byUri.get(uris[j]!) : undefined;
      if (!p) return;
      save(t, { likes: p.likeCount ?? 0, replies: p.replyCount ?? 0, reposts: (p.repostCount ?? 0) + (p.quoteCount ?? 0) });
      n++;
    });
  }
  return n;
}

async function threads(targets: Target[]): Promise<number> {
  // 権限がないと分かったら、1日は試さない
  if (!targets.length || (g.__aiLabThreadsInsightsOff && Date.now() - g.__aiLabThreadsInsightsOff < 86_400_000)) return 0;
  const token = encodeURIComponent(threadsToken());
  // 投稿のURLの最後の部分から、Threads の投稿のIDを引く
  const mineRes = await threadsFetch(`https://graph.threads.net/v1.0/me/threads?fields=id,permalink&limit=100&access_token=${token}`, "自分の投稿の一覧");
  const mine = (await mineRes.json().catch(() => ({}))) as { data?: { id: string; permalink: string }[]; error?: { message?: string } };
  // トークンが切れたときなどに、0件として黙らないように例外にする（syncReactions が reactions-error として記録する）
  if (!mineRes.ok) throw new Error(`Threads の自分の投稿の一覧を読めません（${mineRes.status}）: ${(mine.error?.message ?? "").slice(0, 200)}`);
  const code = (u: string) => u.split("/post/")[1]?.replace(/[/?#].*$/, "");
  const byCode = new Map((mine.data ?? []).map((m) => [code(m.permalink), m.id]));
  let n = 0;
  for (const t of targets) {
    const id = byCode.get(code(t.url));
    if (!id) continue;
    const res = await threadsFetch(`https://graph.threads.net/v1.0/${id}/insights?metric=likes,replies,reposts,quotes&access_token=${token}`, "投稿の反応");
    const data = (await res.json().catch(() => ({}))) as { data?: { name: string; values?: { value: number }[]; total_value?: { value: number } }[]; error?: { message?: string } };
    if (!res.ok) {
      g.__aiLabThreadsInsightsOff = Date.now();
      logEvent(null, "system", "reactions-error", `Threads の投稿の反応を読めません（分析の権限 threads_manage_insights が必要です）: ${(data.error?.message ?? res.status).toString().slice(0, 200)}`);
      return n;
    }
    const v = (name: string) => { const m = data.data?.find((x) => x.name === name); return m?.total_value?.value ?? m?.values?.[0]?.value ?? 0; };
    save(t, { likes: v("likes"), replies: v("replies"), reposts: v("reposts") + v("quotes") });
    n++;
  }
  return n;
}

async function x(targets: Target[]): Promise<number> {
  const ids = targets.map((t) => t.url.match(/status\/(\d+)/)?.[1]).filter((v): v is string => !!v);
  if (!ids.length) return 0;
  const m = await tweetMetrics(ids);
  db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (NULL, 'X の投稿の反応の取り込み', 'x-api', 0, 0, ?, NULL)").run(m.size * X_READ_COST_USD);
  let n = 0;
  for (const t of targets) {
    const r = m.get(t.url.match(/status\/(\d+)/)?.[1] ?? "");
    if (!r) {
      markUnread(t);
      continue;
    }
    save(t, r);
    n++;
  }
  return n;
}

// Buffer で出して90秒で URL が返らなかった X の投稿を、Buffer で読み直して URL を埋める（反応の取り込み・成績・切り口の集計に入るように。提案箱 #172）
// 出してから7日を過ぎたものは読まない（Buffer の読み込みは無料）
// 1回に使う時間は budgetMs まで。残りは次の回へ回す。読みに行った時刻を覚えておき、まだ読んでいない・前に読んだのが古い投稿から読む
// （Buffer が応えないときに、件数分の時間切れを待って Bluesky・Threads・X の反応の取り込みが遅れたり、同じ投稿ばかり読んで後ろが残ったりしないように）
export const BUFFER_LINK_BUDGET_MS = 30_000;
export async function fillBufferLinks(f: typeof fetch = fetch, opts: { budgetMs?: number; now?: () => number } = {}): Promise<number> {
  if (!bufferConfigured()) return 0;
  const now = opts.now ?? Date.now;
  const budget = opts.budgetMs ?? BUFFER_LINK_BUDGET_MS;
  const tried = (g.__aiLabBufferLinkTried ??= new Map());
  const rows = db().prepare(`SELECT id, buffer_post_id FROM sns_posts WHERE platform = 'x' AND status = 'posted' AND post_url IS NULL
    AND buffer_post_id IS NOT NULL AND posted_at IS NOT NULL AND julianday('now') - julianday(posted_at) <= 7 ORDER BY id`).all() as { id: number; buffer_post_id: string }[];
  // 対象から外れた投稿は忘れる（覚えた分が増え続けないように）
  const live = new Set(rows.map((r) => r.id));
  for (const id of tried.keys()) if (!live.has(id)) tried.delete(id);
  rows.sort((a, b) => (tried.get(a.id) ?? -Infinity) - (tried.get(b.id) ?? -Infinity));
  const start = now();
  let n = 0;
  for (const r of rows) {
    const left = budget - (now() - start);
    if (left <= 0) break;
    tried.set(r.id, now());
    const url = await readBufferLink(r.buffer_post_id, f, left);
    if (!url) continue;
    db().prepare("UPDATE sns_posts SET post_url = ? WHERE id = ? AND post_url IS NULL").run(url, r.id);
    tried.delete(r.id);
    n++;
  }
  return n;
}

// 5分ごとの見回りから呼ぶ。1時間に1回だけ動く
export async function syncReactions(): Promise<number> {
  const s = getSettings();
  if (s.killSwitch || (g.__aiLabReactionsAt && Date.now() - g.__aiLabReactionsAt < 3_600_000)) return 0;
  g.__aiLabReactionsAt = Date.now();
  let n = 0;
  const run = async (platform: string, fn: (t: Target[]) => Promise<number>) => {
    const targets = due(platform);
    if (!targets.length) return;
    try {
      n += await fn(targets);
    } catch (e) {
      logEvent(null, "system", "reactions-error", `投稿の反応の取り込みでエラー（${platform}）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  };
  try {
    await fillBufferLinks();
  } catch (e) {
    logEvent(null, "system", "reactions-error", `Buffer の投稿のURLの読み直しでエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
  await run("bluesky", bluesky);
  if (process.env.THREADS_ACCESS_TOKEN) await run("threads", threads);
  if (xConfigured()) await run("x", x);
  return n;
}
