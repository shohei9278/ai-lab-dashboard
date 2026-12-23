import { AiOutputError, GuardError, aiPaused, callClaude, callJson, isObj, isStr, type ClaudeContent } from "./ai";
import { hasKey } from "./models";
import { db, getSettings, saveSettings } from "./db";
import { logEvent, newProjectBlock } from "./loop";
import { lagWindow, recordSearchCosts, searchConfigured, searchEach, searchReadCostUsd, searchSince, type SearchVia, type XSearchPost } from "./xPost";
import { WANT_AIMS, WANT_QUERIES, searchWants } from "./userWants";
import { planPausesNew } from "./plan";
import { external } from "./untrusted";
import { safeGet } from "./pageShot";
import { microlinkAvailable, microlinkShot } from "./microlinkShot";
import { FUN_SCALE_VERSION, funScaleText, parseFunPlace, parsePolish, parseTraits, type FunPlace, type FunTrait, type PolishLevel } from "./funTraits";
import { HAS_PLAY_SQL } from "./lookScores";
import { noticeSimilar, parseSimilar, similarRule, type Similar } from "./similarWorks";
import { playText, readPlayLook, type PlayLook, type PlayLookDeps } from "./reactionMedia";
import { TWITTERAPI_MODEL_ID, TWITTERAPI_PAUSE_MS, TwitterApiUnavailable, fetchReactions, pauseTwitterApi, twitterApiUsable, type ReactionDeps, type ReactionTweet } from "./xReactions";

// 話題の個人開発の投稿
// あなたが貼ったURLと、アイデアを出す日の X の検索で拾った「伸びた投稿」を、AIが読んで「なぜ伸びたか」をまとめる。
// 本文・数字・画像は公開されている情報（fxtwitter の無料の API）から取り、画像はAIに見せるだけで保存しない。
// まとめは、SNSの投稿の書き方・LPの見せ方・アイデア出し（切り口だけ。題材はまねさせない）に渡す

// type: launch = 作った人の紹介 / share = 使った人が結果をシェアした投稿（診断・ジェネレーターなどのツールで伸びる形）
// aim: どのねらいの参考になるか（役に立つ・広がる・また来てもらう・稼ぐ）
// 話題の投稿の分析に使うモデル（Claude のキーがあるときに使う。callClaude はキーがなければ断る）
export const VIRAL_ANALYZE_MODEL = "claude-sonnet-5-5";
export const VIRAL_AIMS = { useful: "役に立つ", spread: "広がる", return: "また来てもらう", earn: "稼ぐ" } as const;
export type ViralAim = keyof typeof VIRAL_AIMS;
// fun・polish・traits: 面白さの置き場・見た目の作り込み・型（funTraits.ts。12/7 に足した。前にまとめた投稿にはない）
// polish は、リンク先の実際の画面を見たときだけ（見ていなければ null）。tagTried: 足す前の投稿に付け直そうとして、画面を撮れなかった（もう試さない）
// reaction: 投稿への反応（返信・引用・遊んだ人のシェア）のまとめ（12/7 に足した。大きく伸びた投稿だけ。xReactions.ts）
export type ViralReaction = {
  at: string; n: number; media: { video: number; image: number };
  moments: { what: string; count: number; examples: string[] }[];
  tips: { what: string; count: number }[];
  wants: { what: string; count: number }[];
  share_form: string; takeaway: string;
} | { at: string; n: number; none: true; checked?: true; summaryFailed?: true; media?: { video: number; image: number } };
// none の media: 文のまとめはないが、画像・動画は付いていた（遊んでいる画面だけを読む。12/9）
// summaryFailed: 反応は n 件読めたが、AI のまとめを読み取れなかった（「反応がなかった」とは別。PR #348 の ai-review の指摘）
// checked: 反応を実際に読めて、少なかったと確かめた印（12/7 に足した。これがない「反応0件のなし」は、前に読み取りの失敗を「なし」と記録したもので、もう1回読み直す）
// similar: 同じ遊びの、私たちの作品（公開中・お休み中）と、この作品にあってそちらにないもの（similarWorks.ts）
export type ViralAnalysis = { similar?: Similar[]; type?: "launch" | "share"; aim?: ViralAim; app?: string; genre: string; format: string; hook: string; visual: string; why: string; takeaway: string; angle: string; fun?: FunPlace | null; polish?: PolishLevel | null; traits?: FunTrait[]; scaleV?: number; traitsUnknown?: boolean; retagTries?: number; tagTried?: boolean; reaction?: ViralReaction; reactionRetryAt?: string; play?: PlayLook | { at: string; none: true }; playRetryAt?: string; playTries?: number };
// play: 反応の画像・動画から読んだ、遊んでいる画面の見せ方（12/8 に足した。reactionMedia.ts）。none は、読んだが作品の画面が写っていなかったもの
// scaleV: 置き場・型を付けた物差しの版（funTraits.ts の FUN_SCALE_VERSION。ないものは版1）
export type ViralPost = {
  id: number; at: string; tweet_id: string; url: string; source: "manual" | "search"; status: "queued" | "ok" | "error"; error: string | null;
  author: string | null; text: string | null; posted_at: string | null;
  likes: number | null; reposts: number | null; bookmarks: number | null; views: number | null; images: number | null; analysis: string | null;
  // 1 = リンク先の画面を撮った（アイデア出しに渡す）/ 0 = 撮れなかった・リンクがない / 空 = まだ撮っていない。shot_by: 撮った所
  page_shot?: number | null; shot_by?: string | null;
  idea_used_at?: string | null; // 最後にアイデア出しに渡した時刻（UTC）。空はまだ渡していない
};

// x.com / twitter.com の投稿のURLから、投稿の番号を取り出す
export function tweetIdOf(url: string): string | null {
  const m = url.trim().match(/^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:[^/]+|i\/web)\/status\/(\d{5,25})/);
  return m ? m[1] : null;
}

// shot_window: 撮り直しの対象か（SHOT_TARGET。1 / 0）。auto_before: 外のサービスで撮る前に取り込んだ自動の検索の投稿か（1 / 0）。画面の印に使う
export function listViral(now = Date.now()): (ViralPost & { a: ViralAnalysis | null; shot_window: number; auto_before: number })[] {
  return (db().prepare(`SELECT *, (${SHOT_TARGET}) AS shot_window, (${AUTO_BEFORE}) AS auto_before FROM viral_posts ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT 200`).all({ now: sqlNow(now) }) as (ViralPost & { shot_window: number; auto_before: number })[])
    .map((r) => ({ ...r, a: r.analysis ? (JSON.parse(r.analysis) as ViralAnalysis) : null }));
}

export function queueViral(urls: string[], source: ViralPost["source"] = "manual"): number {
  let n = 0;
  for (const u of urls) {
    const id = tweetIdOf(u);
    if (!id) continue;
    n += db().prepare("INSERT OR IGNORE INTO viral_posts (tweet_id, url, source) VALUES (?, ?, ?)").run(id, `https://x.com/i/web/status/${id}`, source).changes;
  }
  if (n) void processQueue();
  return n;
}

export function deleteViral(id: number) {
  db().prepare("DELETE FROM viral_posts WHERE id = ?").run(id);
}

type SearchResult = { read: number; added: number; wants: number; wantsError?: string };
const g = globalThis as unknown as { __aiLabViralQueue?: boolean; __aiLabViralSearch?: Promise<SearchResult>; __aiLabViralShots?: boolean; __aiLabViralReactions?: boolean };

async function processQueue() {
  if (g.__aiLabViralQueue) return;
  g.__aiLabViralQueue = true;
  try {
    for (;;) {
      // 緊急停止・予算の上限の間は始めない（待ちのまま残し、解けたあとの見回りで続ける）
      if (aiPaused()) break;
      const r = db().prepare("SELECT * FROM viral_posts WHERE status = 'queued' ORDER BY id LIMIT 1").get() as ViralPost | undefined;
      if (!r) break;
      try {
        await analyze(r);
      } catch (e) {
        // 途中で緊急停止・予算の上限になったときも、失敗にせず待ちのまま抜ける
        if (e instanceof GuardError && aiPaused()) break;
        db().prepare("UPDATE viral_posts SET status = 'error', error = ? WHERE id = ?").run((e instanceof Error ? e.message : String(e)).slice(0, 300), r.id);
      }
    }
  } finally {
    g.__aiLabViralQueue = false;
  }
}

export function resumeViralQueue() {
  if (db().prepare("SELECT 1 FROM viral_posts WHERE status = 'queued' LIMIT 1").get()) void processQueue();
}

type FxTweet = {
  url?: string; text?: string; created_at?: string; author?: { screen_name?: string; name?: string };
  likes?: number; retweets?: number; bookmarks?: number; views?: number; replies?: number;
  media?: { photos?: { url: string }[]; videos?: unknown[] };
};

// 本文の中のリンク先（作ったもののページ）の題名・説明・OGP画像
// 投稿の本文が「作りました」とリンクだけのときも、何のアプリかを読み違えないように、AIに題名と説明を渡す（12/4 に運営者が決めた）
// 画像は、添付のない投稿だけに使う（診断の結果カードなど、タイムラインに出る見た目をAIに見せる）
export type LinkMeta = { url: string; title: string | null; description: string | null; image: string | null };

// 本文の中の最初のリンク（X の投稿へのリンクは、引用などで作ったもののページではないので飛ばす）
export function firstLinkOf(text: string): string | null {
  for (const m of text.matchAll(/https?:\/\/[^\s]+/g)) {
    let host = "";
    try {
      host = new URL(m[0]).hostname.replace(/^(www|mobile)\./, "");
    } catch {
      continue;
    }
    if (host === "x.com" || host === "twitter.com") continue;
    return m[0];
  }
  return null;
}

// ページの HTML から、題名・説明・OGP画像を取り出す（属性の順番はどちらでもよい。長すぎる文は切る）
export function parseLinkMeta(html: string, base: string): LinkMeta {
  // content の値は、囲んだ引用符と同じ引用符で終わるまで（"It's" のように、中にもう一方の引用符があっても切らない。タグの外には出ない）
  const meta = (key: string) => {
    const v = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=(["'])([^>]*?)\\1`, "i"))?.[2]
      ?? html.match(new RegExp(`<meta[^>]+content=(["'])([^>]*?)\\1[^>]+(?:property|name)=["']${key}["']`, "i"))?.[2];
    return v === undefined ? null : decode(v);
  };
  const clip = (v: string | null | undefined, n: number) => (v ? v.replace(/\s+/g, " ").trim().slice(0, n) || null : null);
  const og = meta("og:image");
  let image: string | null = null;
  if (og) {
    try {
      image = new URL(og, base).toString();
    } catch {
      image = null;
    }
  }
  return {
    url: base,
    title: clip(meta("og:title") ?? decode(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? ""), 120),
    description: clip(meta("og:description") ?? meta("description"), 300),
    image,
  };
}

const decode = (v: string) => v.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

// 社内・手元のアドレスには通信しない（知らない人の投稿のリンクなので。リダイレクトも1段ずつ確かめる。pageShot.ts の safeGet）
async function linkMeta(link: string): Promise<LinkMeta | null> {
  const res = await safeGet(link, { maxBytes: 500_000 });
  if (!res || res.status < 200 || res.status >= 300) return null;
  if (res.type.startsWith("image/")) return { url: res.url, title: null, description: null, image: res.url };
  return parseLinkMeta(res.body.toString("utf8").slice(0, 200_000), res.url);
}

// 投稿の添付画像を読む。形式（JPEG・PNG）を本文を読む前に確かめ、5MBを超えたら読むのをやめる（PR #312 の ai-review の指摘）
export async function readImage(x: Response): Promise<{ type: string; body: Buffer } | null> {
  const type = x.headers.get("content-type") ?? "";
  if (!x.ok || !/image\/(jpeg|png)/.test(type) || !x.body) {
    await x.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = x.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 5_000_000) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return { type, body: Buffer.concat(chunks) };
}

// needShot: 撮り直しのとき。リンク先の画面を撮れなければ、AIでまとめ直さず、撮れなかった印だけを残す（前のまとめを上書きしない。PR #312 の ai-review の指摘）
// 外のサービスの1日の上限に届いたときは "limit" を返す（撮り直しはそこでやめ、次の日に続ける）
// retag: 面白さの置き場などを足す前にまとめた、画面を撮れていた投稿に付け直すとき（needShot と一緒に使う）。撮れなければ、前のまとめと
// 画面を撮れた印（page_shot）をそのまま残し、付け直しを試した印だけを付ける（アイデア出しに渡せる投稿を減らさない）
type AnalyzeOpts = { needShot?: boolean; retag?: boolean };

// 付け直しを試した印を付ける（前のまとめはそのまま）
// 読んだ時点のまとめで丸ごと上書きせず、データベースの中の今のまとめに印だけを書き足す（文から置き場と型を付ける処理と
// 同じ投稿を同時に扱っても、相手が付けた値を消さないように。PR #346 の ai-review の指摘）
export function markTagTried(r: Pick<ViralPost, "id">) {
  db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.tagTried', json('true')) WHERE id = ? AND analysis IS NOT NULL").run(r.id);
}

// AI のまとめから、面白さの置き場・見た目の作り込み・型を取り出す（決めた値だけ。見た目は、実際の画面を見たときだけ残す）
// 型の答えがはっきりしているか（配列で、知らない名前だけではない。はっきり空の配列は「型なし」としてよい）
export const clearTraits = (raw: unknown) => Array.isArray(raw) && !(raw.length > 0 && parseTraits(raw).length === 0);
// 型の答えがはっきりしないときは「型が分からない」（traitsUnknown）の印を付け、数えない（「どの型もない」と混ぜない。PR #350 の ai-review の指摘）
export function analysisTags(v: Record<string, unknown>, sawPage: boolean): Pick<ViralAnalysis, "fun" | "polish" | "traits" | "scaleV" | "traitsUnknown"> {
  return { fun: parseFunPlace(v.fun), polish: sawPage ? parsePolish(v.polish) : null, traits: parseTraits(v.traits), scaleV: FUN_SCALE_VERSION, ...(clearTraits(v.traits) ? {} : { traitsUnknown: true }) };
}
// 今の物差しで付け直す必要がある（置き場がまだない・古い版で付けた）投稿の条件
export const RETAG_SQL = `(json_type(analysis, '$.fun') IS NULL OR COALESCE(json_extract(analysis, '$.scaleV'), 1) < ${FUN_SCALE_VERSION})`;

async function analyze(r: ViralPost, opts: AnalyzeOpts = {}): Promise<"limit" | void> {
  const res = await fetch(`https://api.fxtwitter.com/status/${r.tweet_id}`, { headers: { "User-Agent": "ai-product-lab (viral reader)" }, signal: AbortSignal.timeout(20_000) });
  const data = (await res.json().catch(() => ({}))) as { tweet?: FxTweet; message?: string };
  const t = data.tweet;
  if (!res.ok || !t) throw new Error(`投稿を読めませんでした（${res.status}）${data.message ? `: ${data.message}` : ""}`);
  const photos = t.media?.photos ?? [];
  const author = t.author?.screen_name ? `@${t.author.screen_name}` : null;
  const url = t.url ?? r.url;
  db().prepare("UPDATE viral_posts SET url = ?, author = ?, text = ?, posted_at = ?, likes = ?, reposts = ?, bookmarks = ?, views = ?, images = ? WHERE id = ?")
    .run(url, author, (t.text ?? "").slice(0, 2000), t.created_at ? new Date(t.created_at).toISOString().slice(0, 19).replace("T", " ") : null,
      t.likes ?? null, t.retweets ?? null, t.bookmarks ?? null, t.views ?? null, photos.length, r.id);

  // 画像は小さいサイズで最大4枚、AIに見せるだけ（保存しない）
  const content: ClaudeContent = [{
    type: "text",
    text: `投稿者: ${t.author?.name ?? ""}（${author ?? ""}）\n本文: ${t.text ?? ""}\n反応: いいね ${t.likes ?? "?"}・リポスト ${t.retweets ?? "?"}・ブックマーク ${t.bookmarks ?? "?"}・表示 ${t.views ?? "?"}・返信 ${t.replies ?? "?"}\n画像 ${photos.length}枚${t.media?.videos?.length ? `・動画 ${t.media.videos.length}本` : ""}`,
  }];
  // リンク先の最初の画面を撮って見せる（何のツールかを、投稿の文や画像からの推測でなく、実際の画面で確かめる。12/4 に運営者が決めた）
  // 撮れた投稿だけをアイデア出しに渡す（page_shot。ideaViral）。題名・説明の読み取りとは切り離す（読み取りを断るサイトでも、撮れることがある。PR #312 の ai-review の指摘）
  // 撮るのは外の画面撮影サービス（microlinkShot.ts）。本番の中のブラウザでは、知らない人のリンクを開かない（運営者が貼った投稿も同じ。12/4 に運営者が決めた）
  const linkUrl = firstLinkOf(t.text ?? "");
  const got = linkUrl ? await microlinkShot(linkUrl).catch(() => ({ kind: "fail" as const, why: "撮る途中で失敗した" })) : null;
  if (opts.needShot && got?.kind === "limit") return "limit";
  const shot = got?.kind === "ok" ? got : null;
  if (opts.needShot && !shot) {
    if (opts.retag) markTagTried(r);
    else db().prepare("UPDATE viral_posts SET page_shot = 0 WHERE id = ?").run(r.id);
    return;
  }
  const link = linkUrl ? await linkMeta(linkUrl).catch(() => null) : null;
  if (link && (link.title || link.description)) {
    content.push({ type: "text", text: `本文のリンク先のページ（${new URL(link.url).hostname}）の題名と説明:\n${external(`題名: ${link.title ?? "なし"}\n説明: ${link.description ?? "なし"}`)}` });
  }
  if (shot) content.push({ type: "text", text: "本文のリンク先のページを、スマホの幅で開いた最初の画面（実際の画面）:" }, { type: "image", source: { type: "base64", media_type: shot.type, data: shot.image.toString("base64") } });
  const urls = photos.slice(0, 4).map((ph) => ph.url.replace(/name=\w+/, "name=small"));
  if (!urls.length && link?.image) {
    urls.push(link.image);
    content.push({ type: "text", text: "（画像の添付はなし。本文のリンク先が、タイムラインに出す画像（OGP）は次のとおり）" });
  }
  // 投稿の添付は X の画像の置き場から読む。リンク先の OGP 画像は、ページが指定した外の URL なので、社内・手元のアドレスには通信しない読み取りで読む（PR #312 の ai-review の指摘）
  for (const [i, u] of urls.entries()) {
    const fromPost = i < photos.length;
    const img = fromPost
      ? await fetch(u, { signal: AbortSignal.timeout(20_000) }).then((x) => readImage(x)).catch(() => null)
      : await safeGet(u, { maxBytes: 5_000_000 }).then((x) => (x && x.status >= 200 && x.status < 300 ? { type: x.type, body: x.body } : null)).catch(() => null);
    if (!img || !/image\/(jpeg|png)/.test(img.type)) continue;
    content.push({ type: "image", source: { type: "base64", media_type: img.type.includes("png") ? "image/png" : "image/jpeg", data: img.body.toString("base64") } });
  }
  const out = await callClaude({
    purpose: "話題の投稿の分析",
    // Sonnet で分析する（12/6 に運営者が決めた。5件を Opus・Sonnet・Haiku で比べ、Sonnet は Opus とほぼ同じ質で費用は約4割、Haiku は少し浅めだった）
    modelId: VIRAL_ANALYZE_MODEL,
    system: `あなたはSNSマーケティングとプロダクトの編集者です。Xでよく伸びた、個人が作ったもの（アプリ・Webサービス・ツールのほか、ブラウザゲーム・診断・ネタ・おもちゃなど、遊べる・使えるもの）に関する投稿を読み、ほかの作品の投稿やLP・ツールの作りに活かせる形で「なぜ伸びたか」をまとめます。
役に立つものだけでなく、遊び・ネタとして伸びたものも同じように参考にする。
英語など日本語以外の投稿も、まとめは日本語で書く（日本で作るときに活かせる形にする）。
投稿は次のどちらかです。
- launch: 作った人が、自分の作ったものを紹介した投稿
- share: 使った人・遊んだ人が、診断・ジェネレーター・計算ツール・ゲームなどの結果をシェアした投稿（自動で作られたシェア文やOGP画像を含む）。シェアされる仕組みとして参考にする
- type: launch / share
- aim: 何の参考になるか。useful（役に立つ。使われる道具として伸びた）/ spread（広がる。遊び・ネタ・結果の見せ合いで伸びた）/ return（また来てもらう。毎日・日替わり・続けて遊ぶ仕組み）/ earn（稼ぐ。収益化の話）のどれか1つ
- app: どんなアプリ・ツールで、何ができるのか（1文。投稿と、リンク先のページの題名・説明・実際の画面から読み取れる範囲で。実際の画面があれば、それを優先する）
- genre: 題材の分野（例: 旅行・暮らし / 家計 / 勉強 / 仕事効率化 / ゲーム・遊び / あるある・ネタ）
- format: 作ったものの形（例: スマホアプリ / Webサービス / ブラウザゲーム / 診断 / ブラウザ拡張 / デジタル商品）
- hook: 本文の言葉の型。具体的な題材を抜いた形で書く（例: 「もっと〇〇したくなる〇〇」と使ったあとの気持ちで言い切る、説明なしの一言）
- visual: 画像・動画の見せ方（例: 実際の画面を4枚、使う場面が一目で分かる / 余白が多い淡い配色）
- why: 伸びた理由を1〜2文（反応の数字の特徴も踏まえる。ブックマークがいいねの2割を超えるなら「あとで使いたい」が強い、など）
- takeaway: 別のプロダクトの投稿やLPに活かせることを1文
- angle: アイデアの切り口を1文。題材は抽象化し、このアプリと同じものを作る方向にしない（例: 機能より「〇〇したくなる気持ち」を売る）。アニメ・漫画・ゲームなど既存の作品を題材にして伸びた投稿は、作品名やキャラを書かず、借りられる「誰もが知る型」（どんな場面・展開・言い回しの構造か）として書く
share のときは、hook に「シェア文の型」、visual に「シェアされる結果の見せ方（OGP画像など）」、takeaway に「ツールの結果をシェアされやすくする作り方」を書く。
作ったもの自体を、次の物差しでも記録する（週ごとに全体をまとめ、伸びるものの傾向を見るため。share のときも、シェアされた作品について書く）:
${funScaleText()}
${similarRule()}
推測で書くところは言い切らない。launch でも share でもない投稿（作ったものと関係のない話題など）なら、why に「参考にならない」と書く。
出力はJSONのみ: {"type":"launch","aim":"spread","app":"","genre":"","format":"","hook":"","visual":"","why":"","takeaway":"","angle":"","fun":"look","polish":"high","traits":["one_verb"],"similar":[]}`,
    content,
    maxTokens: 4000,
  });
  const s = out.replace(/```(?:json)?/g, "");
  const v = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)) as Record<string, unknown>;
  if (!isObj(v) || !isStr(v.why)) throw new Error("まとめを読み取れませんでした");
  const a: ViralAnalysis = {
    type: v.type === "share" ? "share" : "launch",
    // 決めた値だけ（in だと constructor などの組み込みの名前も通るので、自分の項目かで見る）
    aim: typeof v.aim === "string" && Object.hasOwn(VIRAL_AIMS, v.aim) ? (v.aim as ViralAim) : undefined,
    app: String(v.app ?? "").slice(0, 200),
    genre: String(v.genre ?? ""), format: String(v.format ?? ""), hook: String(v.hook ?? ""), visual: String(v.visual ?? ""),
    why: String(v.why).slice(0, 300), takeaway: String(v.takeaway ?? "").slice(0, 200), angle: String(v.angle ?? "").slice(0, 200),
    ...analysisTags(v, !!shot),
    similar: parseSimilar(v.similar),
  };
  const useless = /参考にならない/.test(a.why);
  // 撮り直しで「参考にならない」となったときは、前のまとめと状態をそのまま残し、撮れなかったとして扱う（前は使えていた投稿を外さない。PR #312 の ai-review の指摘）
  if (opts.needShot && useless) {
    if (opts.retag) markTagTried(r);
    else db().prepare("UPDATE viral_posts SET page_shot = 0 WHERE id = ?").run(r.id);
    return;
  }
  // 保存の直前に、データベースの今のまとめを読み、AI が書かなかった置き場・型・見た目は今の値を残す（読むのと書くのの間で待たない）
  const cur = db().prepare("SELECT analysis FROM viral_posts WHERE id = ?").get(r.id) as { analysis: string | null } | undefined;
  const kept = keepPrevTags(a, v, cur?.analysis ? (JSON.parse(cur.analysis) as ViralAnalysis) : null);
  // 外のサービスの上限で撮れなかったときは、撮れなかった印を付けない（空のまま。撮り直しが、次の日に撮る）
  db().prepare("UPDATE viral_posts SET status = ?, error = ?, analysis = ?, page_shot = ?, shot_by = ? WHERE id = ?").run(useless ? "error" : "ok", useless ? "自分で作った、遊べる・使えるものの紹介ではありませんでした" : null, JSON.stringify(kept), shot ? 1 : got?.kind === "limit" ? null : 0, shot ? "microlink" : null, r.id);
  // 私たちの作品と同じ遊びなら、運営者に知らせる（知らせに失敗しても、まとめは残す）
  if (!useless) {
    try { noticeSimilar({ id: r.id, url, likes: t.likes ?? r.likes, source: r.source }, a.app ?? "", a.similar ?? []); }
    catch (e) { logEvent(null, "system", "viral-error", `似た話題作を知らせられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`); }
  }
}

// 新しいまとめで、AI が置き場・見た目を書かなかった（決めた値でなかった）・型を配列で返さなかったときは、前のまとめの値を残す
// （文から先に付けた値を、画面での付け直しが空で上書きしないように。AI が空の配列をはっきり返したときは、それを使う。PR #346 の ai-review の指摘）
// 型の答えがはっきりしないときに前の型を残す場合は、前の型の版と「型が分からない」の印も前のまま残す（今の物差しで付け直していないので、版を新しくしない。PR #350 の ai-review の指摘）
export function keepPrevTags(a: ViralAnalysis, v: Record<string, unknown>, prev: ViralAnalysis | null): ViralAnalysis {
  if (!prev) return a;
  const out: ViralAnalysis = { ...a, fun: a.fun ?? prev.fun ?? null, polish: a.polish ?? prev.polish ?? null };
  // 反応のまとめと、遊んでいる画面の記録は、画面の撮り直しでは変わらないので残す（前は、撮り直すたびに消えて、お金をかけて読み直していた。12/8 に見つけた）
  for (const k of ["reaction", "reactionRetryAt", "play", "playRetryAt", "playTries"] as const) if (prev[k] !== undefined) Object.assign(out, { [k]: prev[k] });
  if (!clearTraits(v.traits) && prev.traits) {
    out.traits = prev.traits;
    out.scaleV = prev.scaleV;
    if (prev.traitsUnknown) out.traitsUnknown = true;
    else delete out.traitsUnknown;
  }
  return out;
}

// ---- アイデアを出す日の検索 ----

// 作った人の投稿だけだと開発者どうしの話に偏るので、使った人のシェアと、便利なものの紹介も読む
// 役に立つものだけでなく、遊び・ネタ（広がる）、毎日遊ぶもの（また来てもらう）、収益化（稼ぐ）の投稿も読む
// 伸びる投稿は「作りました」と書かないことも多いので、個人が作ったものを置く場所へのリンクでも探す
// 公開サイトのカテゴリ（診断・クイズ・メーカー など）に合わせた検索と、AIで作ったものの検索も読む
// 画像・動画の付いた投稿だけに絞らない（リンクのカード（OGP）だけで伸びる投稿も多いため）
export const VIRAL_QUERIES = [
  "(個人開発 OR アプリ作った OR アプリを作りました OR リリースしました OR 作ってみた) -is:retweet -is:reply lang:ja",
  "(診断 OR メーカー OR ジェネレーター OR シミュレーター) (やってみた OR 結果 OR 作れる OR できた) -is:retweet -is:reply lang:ja",
  "(神ツール OR 神アプリ OR これ便利 OR 便利すぎ OR 無料で使える) (アプリ OR ツール OR サイト) -is:retweet -is:reply lang:ja",
  "(ゲーム作りました OR ゲームを作りました OR ゲーム作った OR ブラウザゲーム OR ブラウザで遊べ OR #ゲーム制作 OR #個人開発ゲーム OR #unity1week OR #インディーゲーム OR url:unityroom.com OR url:freem.ne.jp OR url:plicy.net) -is:retweet -is:reply lang:ja",
  "(日替わり OR 毎日更新 OR 今日のお題 OR デイリー OR 毎日遊べる OR 連続正解) (ゲーム OR クイズ OR パズル OR 診断 OR 占い) -is:retweet -is:reply lang:ja",
  "(個人開発 OR 自作アプリ OR 自作ツール OR 自作サービス) (収益 OR 売上 OR 万円 OR 課金 OR 広告収入 OR 黒字) -is:retweet -is:reply lang:ja",
  "(url:github.io OR url:vercel.app OR url:netlify.app OR url:pages.dev OR url:unityroom.com OR url:itch.io) -is:retweet -is:reply lang:ja",
  "(占い OR 心理テスト OR 性格診断 OR タイプ診断 OR 年齢がわかる OR 年齢診断) (やってみた OR 結果 OR だった OR でした) -is:retweet -is:reply lang:ja",
  "(クイズ OR 検定 OR 全問正解 OR 正答率 OR 何問わかる OR 何問正解) (やってみた OR 結果 OR 点 OR 問) -is:retweet -is:reply lang:ja",
  "(Claudeで作った OR ChatGPTで作った OR Codexで作った OR 生成AIで作った OR AIで作った OR バイブコーディング OR \"Claude Code\") (アプリ OR ツール OR ゲーム OR サイト) -is:retweet -is:reply lang:ja",
  "(メーカー OR ジェネレーター OR 作れるサイト OR 画像が作れる OR カードが作れる) (作ってみた OR 作りました OR 作れる OR できた) -is:retweet -is:reply lang:ja",
];

// 海外で伸びた、個人が作ったもの（アイデアの参考にする）。日本語の投稿が埋もれないよう、日本語の検索とは分けて読み、取り込む件数も分ける
export const VIRAL_QUERIES_EN = [
  "(\"I built\" OR \"I made\" OR \"just launched\" OR \"I created\") (app OR tool OR website OR \"web app\") (free OR browser OR \"no signup\") -is:retweet -is:reply lang:en",
  "(#gamedev OR #indiedev OR #indiegame) (browser OR \"play it\" OR \"play for free\" OR url:itch.io) -is:retweet -is:reply lang:en",
  "(quiz OR \"personality test\" OR generator OR \"what's your\" OR \"which one are you\") (\"I made\" OR \"I built\" OR \"try it\" OR \"my result\") -is:retweet -is:reply lang:en",
];

// ゲームの公開の投稿だけを読むときの言葉（設定の viralGameOnly。12/23 に運営者が決めた）
// 外の読み取りサービス（1回0.1円ほど）がなくなり、X の公式は読んだ投稿1件ごとに $0.005 かかる。全部の言葉で読むと1回約1,050円になるので、
// 「広がる」の材料になるゲームの公開の投稿だけに絞る（「欲しい」の声も読まない）。見込みは1回200〜300円
export const VIRAL_GAME_QUERIES = [
  VIRAL_QUERIES[3],
  "(ゲーム OR 遊べる OR 遊んで) (url:github.io OR url:vercel.app OR url:netlify.app OR url:pages.dev OR url:unityroom.com OR url:itch.io OR url:freem.ne.jp) -is:retweet -is:reply lang:ja",
];
export const VIRAL_GAME_QUERIES_EN = [VIRAL_QUERIES_EN[1]];
// 設定に合わせた、検索の言葉
export const viralQueriesFor = (s: { viralGameOnly: boolean }) => (s.viralGameOnly ? { ja: VIRAL_GAME_QUERIES, en: VIRAL_GAME_QUERIES_EN, wants: false } : { ja: VIRAL_QUERIES, en: VIRAL_QUERIES_EN, wants: true });

// 取り込む下限（いいね）と、言葉ごとに取り込む最大の件数（反応の大きい順）
// 前は「いいね50以上」の固い線だったが、生まれたばかりの投稿ではほとんど超えず、0件の日が続いた
export const VIRAL_MIN_LIKES = 20;
// 1回の検索で取り込む件数（日本語7件・英語3件の10件）。12/6 に20件にしたが、12/16 に運営者が費用を削るため半分にすると決めた
// （話題の投稿の分析・反応のまとめ・遊んでいる画面・X の検索で、直近7日に約5ドルかかっていた。アイデア出しの材料は少し減る）
export const VIRAL_PICKS = { ja: 7, en: 3 } as const;

// 1回の検索（話題の投稿と「欲しい」の声）で読む投稿の数。X の API は、読んだ投稿1件ごとに費用がかかる
// 1回の検索の費用の目安（円。読み取り先の1件の値段で見積もる。画面に出す）
export const searchYen = (s: { viralPerQuery: number; wantsPerQuery: number; viralGameOnly: boolean; usdJpy?: number }) => Math.max(1, Math.round(searchReads(s) * searchReadCostUsd() * (s.usdJpy ?? 150)));

export function searchReads(s: { viralPerQuery: number; wantsPerQuery: number; viralGameOnly: boolean }): number {
  const q = viralQueriesFor(s);
  return (q.ja.length + q.en.length) * s.viralPerQuery + (q.wants && s.wantsPerQuery > 0 ? WANT_QUERIES.length * s.wantsPerQuery : 0);
}

type Found = { id: string; score: number; likes: number };
// 見つけた投稿から、まだ取り込んでいない・下限を超えたものを、反応の大きい順に max 件まで選ぶ
export function pickViral(found: Found[], known: Set<string>, max: number): Found[] {
  return found.filter((x) => x.likes >= VIRAL_MIN_LIKES && !known.has(x.id)).sort((a, b) => b.score - a.score).slice(0, max);
}

// 決めた範囲（since〜until。遅らせて読む）の投稿を、日本語と英語に分けて読み、言葉ごとに反応の大きいものを取り込む
export async function searchViral(since: string, until?: string): Promise<{ read: number; added: number; error?: string }> {
  const s = getSettings();
  let read = 0;
  // 実際にかかった、読み取り先（TwitterAPIs・X の公式）ごとの費用（xPost.ts の searchEach）
  const costs: { via: SearchVia; usd: number }[] = [];
  try {
    const known = new Set((db().prepare("SELECT tweet_id FROM viral_posts").all() as { tweet_id: string }[]).map((x) => x.tweet_id));
    const score = (posts: XSearchPost[]): Found[] => posts.flatMap((p) => {
      const m = p.public_metrics;
      return m ? [{ id: p.id, likes: m.like_count, score: m.like_count + (m.bookmark_count ?? 0) * 2 + m.retweet_count * 3 }] : [];
    });
    const q = viralQueriesFor(s);
    const ja = await searchEach(q.ja, s.viralPerQuery, since, (n) => { read += n; }, until);
    costs.push(...ja.costs);
    // 日本語の検索が途中で失敗したら、英語は読まない（回数の上限などで続けて失敗するため）
    const en = ja.error ? { posts: [] as XSearchPost[], error: undefined, costs: [], note: undefined } : await searchEach(q.en, s.viralPerQuery, since, (n) => { read += n; }, until);
    costs.push(...en.costs);
    const note = ja.note ?? en.note;
    if (note) logEvent(null, "system", "viral-error", note);
    const jaPicks = pickViral(score(ja.posts), known, VIRAL_PICKS.ja);
    const enPicks = pickViral(score(en.posts), new Set([...known, ...jaPicks.map((x) => x.id)]), VIRAL_PICKS.en);
    const added = queueViral([...jaPicks, ...enPicks].map((x) => `https://x.com/i/web/status/${x.id}`), "search");
    const error = ja.error ?? en.error;
    // 途中で失敗しても、それまでに読めた分は取り込む（前回の日時は進むので、ここで捨てると二度と読まない）
    if (error) logEvent(null, "system", "viral-error", `Xで話題の投稿の検索が途中で失敗（読めた${read}件から${added}件を取り込みました）: ${error}`);
    else logEvent(null, "system", "viral-search", `Xで話題の投稿を検索: ${read}件を読み、${added}件を取り込みました（日本語${jaPicks.length}件・英語${enPicks.length}件）`);
    return { read, added, error };
  } finally {
    // 読んだ分だけ費用がかかる（失敗しても、それまでに読んだ分は記録する）
    recordSearchCosts("Xで話題の投稿を検索", costs);
  }
}

// 話題の投稿と「欲しい」の声を、続けて検索する（どちらも前回の検索のあとの投稿だけを読む）
// 話題の投稿の検索が途中で失敗したら、「欲しい」の声は読まない（回数の上限などで続けて失敗するため）
// 検索の一式（話題の投稿・「欲しい」の声・前回の日時の保存）は同時に1つだけ動かす。動いている間に呼ばれたら、その結果を待つ
// （2つ動くと、読む費用が二重にかかり、保存する前回の日時がずれて投稿を読み落とすため）
export function searchAll(): Promise<SearchResult> {
  if (g.__aiLabViralSearch) return g.__aiLabViralSearch;
  const run = searchAllOnce().finally(() => {
    g.__aiLabViralSearch = undefined;
  });
  g.__aiLabViralSearch = run;
  return run;
}
// いま検索しているか（型のまとめ viralForms.ts が、検索の終わりを待つために見る）
export const viralSearching = () => !!g.__aiLabViralSearch;

async function searchAllOnce(): Promise<SearchResult> {
  const s = getSettings();
  // 「欲しい」の声は、前回の検索のあとの投稿を読む。話題の投稿は、前回読み終えた所（viralCursor）から、設定の日数だけ遅らせた所までを読む（lagWindow）
  const since = searchSince(s.lastViralSearch || undefined);
  const window = lagWindow(s.viralCursor || undefined, s.viralLagDays);
  // 次の検索は、この検索を始めた時刻のあとから読む（終わった時刻にすると、検索している間に出た投稿を二度と読まない）
  const startedAt = new Date().toISOString();
  try {
    let v: { read: number; added: number; error?: string } = { read: 0, added: 0 };
    if (window) {
      try {
        v = await searchViral(window.start, window.end);
      } finally {
        // 次の話題の投稿は、この範囲の終わりから読む（途中で失敗しても進める。前回の検索の時刻と同じく、同じ失敗で費用をかけ続けないため）
        saveSettings({ viralCursor: window.end });
      }
    }
    if (v.error) return { read: v.read, added: v.added, wants: 0, wantsError: `話題の投稿の検索が途中で失敗したため、読みませんでした（${v.error}）` };
    // ゲームの投稿だけを読む設定では、「欲しい」の声は読まない（12/23 に運営者が決めた）
    if (!viralQueriesFor(s).wants) return { read: v.read, added: v.added, wants: 0 };
    // 声を使う回（役に立つ・需要を確かめる）を今日作れず、まだ渡していない声が残っているなら、「欲しい」の声は読まない（話題の投稿の検索は変えない）
    const wantsPause = wantsSearchPause();
    if (wantsPause) {
      // 見送った記録は1日に1回だけ残す
      if (!db().prepare("SELECT 1 FROM events WHERE kind = 'wants-skip' AND date(at, '+9 hours') = date('now', '+9 hours')").get()) logEvent(null, "system", "wants-skip", wantsPause);
      return { read: v.read, added: v.added, wants: 0 };
    }
    try {
      const w = await searchWants(since);
      return { read: v.read + w.read, added: v.added, wants: w.added, wantsError: w.error };
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      logEvent(null, "system", "wants-error", `「欲しい」の声の検索でエラー: ${msg}`);
      return { read: v.read, added: v.added, wants: 0, wantsError: msg };
    }
  } finally {
    // 失敗しても、次の検索の日まではもう検索しない（同じ失敗で費用をかけ続けないため。手では押せる）
    saveSettings({ lastViralSearch: startedAt });
  }
}

// 日本時間の日付（YYYY-MM-DD）
const jstDateOf = (iso: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(iso));
// 定期の検索をする日の間隔の既定と、検索する時刻（日本時間。朝9時の毎日の自動実行の3時間前。12/4 に運営者が決めた）
export const VIRAL_SEARCH_HOUR = 6;

// 定期の検索をする時か: 前回の検索の日（日本時間）から everyDays 日以上たった日の、VIRAL_SEARCH_HOUR 時以降
// 前回がない・壊れた値・未来の日時なら、その日の時刻を過ぎていればする
export function searchDue(last: string, everyDays: number, now = Date.now()): boolean {
  const iso = new Date(now).toISOString();
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", hourCycle: "h23" }).format(new Date(now)));
  if (hour < VIRAL_SEARCH_HOUR) return false;
  const t = Date.parse(last);
  if (!last || !Number.isFinite(t) || t > now) return true;
  const days = (Date.parse(jstDateOf(iso)) - Date.parse(jstDateOf(last))) / 86_400_000;
  return days >= Math.max(1, everyDays);
}

// 取り込んだ投稿のまとめが終わるまで待つ（ほかで動いているまとめも待つ。長くても ms まで）
export async function drainQueue(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // 緊急停止・予算の上限の間は、まとめが進まないので待たない
    if (aiPaused()) return;
    if (!g.__aiLabViralQueue) {
      if (!db().prepare("SELECT 1 FROM viral_posts WHERE status = 'queued' LIMIT 1").get()) return;
      // まとめ1回分（AIの呼び出し）が止まっても長く待ちすぎないよう、残りの時間で区切る（まとめは裏で続ける）
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([processQueue(), new Promise((ok) => { timer = setTimeout(ok, Math.max(0, end - Date.now())); })]);
      clearTimeout(timer);
      continue;
    }
    // ほかのまとめが動いている間は、少し待って確かめ直す。待つのは残りの時間まで（2秒のまま待つと、決めた時間を最大2秒過ぎる。CI で見つかった）
    await new Promise((ok) => setTimeout(ok, Math.min(2000, Math.max(0, end - Date.now()))));
  }
}

// 決まった日（前回から設定の日数ごと）の朝に、X で話題の投稿と「欲しい」の声を検索して取り込む（毎日の見回りから呼ぶ）
// アイデア出しの前に必ず検索する形から、定期の検索に変えた（取り込んだ投稿は、リンク先の画面を撮ってからまとめるので時間がかかる。
// アイデア出しは検索を待たず、そのときまでにまとめ終えた投稿を使う。検索の費用を抑えるため、毎日でなく日を空ける。12/4 に運営者が決めた）
// 定期の検索を見送るか（12/7 に運営者が決めた。アイデア出しが休んでいる間に検索しても、材料が使われずに溜まり、検索と分析の費用だけがかかるため）
// アイデア出しが休む（新しい案件を作れない）うえに、まだ渡していない、画面を撮れた投稿が VIRAL_PAUSE_STOCK 件以上あるときだけ見送る。理由を返す（見送らないなら null）
export const VIRAL_PAUSE_STOCK = 24; // アイデア出しに渡す数（VIRAL_IDEA_COUNT・12件）の2日分
// 実際の画面が分かっている投稿（リンク先の最初の画面を撮れたか、反応の画像・動画で遊んでいる画面を見られたもの）だけをアイデア出しに渡す
// 運営者が貼った投稿は、画面が分からなくても必ず渡す（12/8 に運営者が決めた。文に「画面は見ていない」と添える）。反応の画像・動画を読み終えるのを待ち、3日たっても読めなければそのまま渡す
// 画面をまだ撮っていない投稿（page_shot が空）も、3日たてば渡す
// 自動の検索で拾った投稿も、最近（VIRAL_FAST_DAYS 日）取り込んだ、大きく伸びたもの（いいね VIRAL_FAST_LIKES 以上）は、同じ決まりで渡す（12/11 に運営者が決めた。
// 外のサービスで撮れるのは1日5件で、運営者が貼った投稿から撮るので、画面が撮れないまま流行が過ぎていた）
export const VIRAL_FAST_LIKES = 1000;
export const VIRAL_FAST_DAYS = 14;
const FAST_SQL = `(source != 'manual' AND COALESCE(likes, 0) >= ${VIRAL_FAST_LIKES} AND at >= datetime('now', '-${VIRAL_FAST_DAYS} days'))`;
// 反応をまだ読み終えていない投稿（前に読めなかったのを「なし」と残したものも、読み直すのでここに入る。reactionTargets と同じ条件）
const REACTION_UNREAD_SQL = `(json_type(analysis, '$.reaction') IS NULL
         OR COALESCE(json_extract(analysis, '$.reaction.none') = 1 AND json_extract(analysis, '$.reaction.n') = 0 AND json_type(analysis, '$.reaction.checked') IS NULL, 0))`;
const UNSEEN_OK_SQL = `((source = 'manual' OR ${FAST_SQL}) AND COALESCE(page_shot, 0) = 0 AND (at < datetime('now', '-3 days') OR (page_shot = 0 AND json_type(analysis, '$.play') IS NOT NULL)
  OR (page_shot = 0 AND NOT ${REACTION_UNREAD_SQL} AND COALESCE(json_extract(analysis, '$.reaction.media.image'), 0) + COALESCE(json_extract(analysis, '$.reaction.media.video'), 0) = 0)))`;
const SEEN_SQL = `(page_shot = 1 OR ${HAS_PLAY_SQL} OR ${UNSEEN_OK_SQL})`;
// まだ渡していない投稿。渡したあとで遊んでいる画面を読めた投稿も、材料が増えたので、まだ渡していないとみなす（12/9）
// 記録のない投稿では比べる値が NULL になるので、0（渡した）にそろえる（NULL のままだと、渡したことのある投稿が先頭に並ぶ）
const FRESH_SQL = `(idea_used_at IS NULL OR COALESCE(${HAS_PLAY_SQL} AND datetime(json_extract(analysis, '$.play.at')) >= idea_used_at, 0))`;
export function unusedIdeaViral(): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM viral_posts WHERE status = 'ok' AND ${SEEN_SQL} AND ${FRESH_SQL} AND at >= datetime('now', '-60 days')`).get() as { n: number }).n;
}
export function viralSearchPause(block: () => string | null = () => newProjectBlock(undefined, { daily: true })): string | null {
  const why = block();
  if (!why) return null;
  const stock = unusedIdeaViral();
  if (stock < VIRAL_PAUSE_STOCK) return null;
  return `アイデア出しが休んでいて（${why.slice(0, 120)}）、まだ渡していない話題の投稿が${stock}件あるので、Xで話題の投稿の定期の検索を見送りました（アイデア出しが再開したら検索します）`;
}

// 「欲しい」の声の検索を見送るか（提案箱 #194。声は役に立つ・需要を確かめるの回にだけ渡す（userWants.ts の wantsAimed）ので、
// その回を今日作れない日に検索しても、声が使われずに溜まり、読む費用と選り分けの費用だけがかかるため）
// 声を使うねらい（WANT_AIMS）がどれも作れないか、今日の計画が新しい案件を休む日（「広がる」だけを作る）で、
// まだ渡していない声が WANTS_PAUSE_STOCK 件以上あるときだけ見送る。理由を返す（見送らないなら null）
export const WANTS_PAUSE_STOCK = 12; // アイデア出しに1回で渡す声の数（userWants.ts の wantsForIdeas）
export function unusedIdeaWants(): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM user_wants w WHERE w.status = 'ok' AND w.at >= datetime('now', '-60 days') AND w.idea_used_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.want_id = w.id)`).get() as { n: number }).n;
}
export function wantsSearchPause(
  block: (aim: (typeof WANT_AIMS)[number]) => string | null = (aim) => newProjectBlock(aim, { daily: true }),
  paused: () => string | null = planPausesNew,
): string | null {
  const blocks = WANT_AIMS.map((a) => block(a));
  const why = blocks.every(Boolean) ? [...new Set(blocks)].join("。") : paused();
  if (!why) return null;
  const stock = unusedIdeaWants();
  if (stock < WANTS_PAUSE_STOCK) return null;
  return `声を使う案（役に立つ・需要を確かめる）を今日は作らず（${why.slice(0, 120)}）、まだ渡していない「欲しい」の声が${stock}件あるので、Xで「欲しい」の声の検索を見送りました（話題の投稿の検索は続けます）`;
}

export async function maybeScheduledSearch(now = Date.now()): Promise<void> {
  const s = getSettings();
  if (!s.viralSearch || s.killSwitch || !searchConfigured() || !searchDue(s.lastViralSearch, s.viralEveryDays, now)) return;
  // アイデア出しが休んでいて、まだ渡していない材料が残っているなら、検索を見送る（次の検索の日は進めない。アイデア出しが再開したら、すぐ検索する）
  const pause = viralSearchPause();
  if (pause) {
    // 見回りは5分ごとなので、見送った記録は1日に1回だけ残す
    if (!db().prepare("SELECT 1 FROM events WHERE kind = 'viral-skip' AND date(at, '+9 hours') = date('now', '+9 hours')").get()) logEvent(null, "system", "viral-skip", pause);
    return;
  }
  try {
    await searchAll();
    await drainQueue(10 * 60_000);
  } catch (e) {
    logEvent(null, "system", "viral-error", `定期の、Xで話題の投稿の検索でエラー（次の検索の日に続けます）: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
}

// 撮り直すのは、取り込んでからこの日数までの投稿（アイデア出しに渡すのも直近60日なので、同じにする）
export const VIRAL_SHOT_DAYS = 60;
// 自動の検索で拾った投稿は、外の画面撮影サービスで撮るようにしてから取り込んだもの（この時刻より後。UTC）だけを撮り直す
// それより前の分（約90件）は撮らない（1日の枠を、これから入る投稿と運営者が貼った投稿に使う。12/5 に運営者が決めた）
export const VIRAL_AUTO_SHOT_SINCE = "2026-12-05 02:45:00";
// 撮り直しの対象か（SQL の条件。直近 VIRAL_SHOT_DAYS 日で、運営者が貼った投稿か、VIRAL_AUTO_SHOT_SINCE より後に取り込んだ自動の検索の投稿）
// 切り替えの時刻ちょうどの投稿は、撮らない側（「11:45 まで」は撮らない。PR #315 の ai-review の指摘）
// 「今」は名前付きの引数 @now（UTC の 'YYYY-MM-DD HH:MM:SS'）で渡す（テストで時刻を決められるように。PR #315 の ai-review の指摘）
const SHOT_TARGET = `at >= datetime(@now, '-${VIRAL_SHOT_DAYS} days') AND (source = 'manual' OR at > '${VIRAL_AUTO_SHOT_SINCE}')`;
const AUTO_BEFORE = `source != 'manual' AND at <= '${VIRAL_AUTO_SHOT_SINCE}'`;
const sqlNow = (now = Date.now()) => new Date(now).toISOString().slice(0, 19).replace("T", " ");

// まだ画面を撮っていない投稿（SHOT_TARGET）を、少しずつ撮ってまとめ直す（見回りごとに2件まで。12/4 に運営者が決めた）
// 運営者が貼った投稿を新しい順に先に、そのあと自動の検索で拾った投稿をいいねの多い順に。外のサービスの1日の上限に届いたら、その日はやめる
// 撮り直すまでは、アイデア出しには渡らない（page_shot が空）。まとめ直せなかった投稿は、前のまとめのまま撮れなかったとして残す（何度も試さない）
// 見た目の作り込み（polish）を足す前にまとめた、画面を撮れていた投稿（画面を撮り直して付け直す対象。いいねの多い順）
// 置き場と型は、backfillViralTags が文から先に付ける。見た目は実際の画面を見ないと分からないので、画面を撮り直して付ける
export function retagRows(limit: number): ViralPost[] {
  return db().prepare(
    `SELECT * FROM viral_posts WHERE status = 'ok' AND page_shot = 1 AND analysis IS NOT NULL
       AND json_type(analysis, '$.polish') IS NULL AND COALESCE(json_extract(analysis, '$.tagTried'), 0) = 0
     ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`,
  ).all(limit) as ViralPost[];
}

export async function backfillViralShots(n = 2, now = Date.now()): Promise<number> {
  if (aiPaused() || g.__aiLabViralShots) return 0;
  g.__aiLabViralShots = true;
  try {
    const rows = db().prepare(
      `SELECT * FROM viral_posts WHERE status = 'ok' AND page_shot IS NULL AND ${SHOT_TARGET}
       ORDER BY source != 'manual', CASE WHEN source = 'manual' THEN -id ELSE -COALESCE(likes, 0) END, id DESC LIMIT @n`,
    ).all({ now: sqlNow(now), n }) as ViralPost[];
    // 撮り直しを待つ投稿がなければ、見た目の作り込みを足す前にまとめた、画面を撮れていた投稿に付け直す（いいねの多い順。12/7 に運営者が決めた）
    const retag = rows.length < n ? (retagRows(n - rows.length)) : [];
    let done = 0;
    for (const [r, isRetag] of [...rows.map((x) => [x, false] as const), ...retag.map((x) => [x, true] as const)]) {
      // 投稿を読み直す前に、今日まだ撮れるかを見る（上限・429 のあとに読み直して、読めずに「撮れなかった」にしないように。PR #313 の ai-review の指摘）
      if (!microlinkAvailable()) break;
      try {
        if ((await analyze(r, { needShot: true, retag: isRetag })) === "limit") break;
        done++;
      } catch (e) {
        // 付け直しのときは、画面を撮れた印を残す（アイデア出しに渡せる投稿を減らさない）。もう試さない印だけを付ける
        if (isRetag) markTagTried(r);
        else db().prepare("UPDATE viral_posts SET page_shot = 0 WHERE id = ?").run(r.id);
        logEvent(null, "system", "viral-error", `話題の投稿の${isRetag ? "付け直し" : "撮り直し"}ができませんでした（前のまとめのまま残します）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    }
    return done;
  } finally {
    g.__aiLabViralShots = false;
  }
}

// ---- AIに渡す文章 ----

// 「どんなアプリか」を分析に足す前に取り込んだ投稿に、保存してある本文から後付けする（安いモデルで、1回に20件まで。5分ごとの見回りから呼ぶ）
export async function backfillViralApps(): Promise<number> {
  // 緊急停止・予算の上限の間は呼ばない（5分ごとにエラーの記録を残さないように）
  if (aiPaused()) return 0;
  const rows = db().prepare("SELECT id, text, analysis FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND json_extract(analysis, '$.app') IS NULL ORDER BY id DESC LIMIT 20").all() as { id: number; text: string | null; analysis: string }[];
  if (!rows.length) return 0;
  const out = await callJson<{ apps: { id: number; app: string }[] }>({
    purpose: "話題の投稿の分析（アプリの説明の追加）",
    modelId: hasKey("anthropic") ? "claude-haiku-5-5" : undefined,
    system: `Xでよく伸びた投稿の本文と分析から、「どんなアプリ・ツールで、何ができるのか」を1文で書きます。投稿から読み取れる範囲だけを書き、分からなければ空にします。
形式: {"apps":[{"id":番号,"app":"1文（分からなければ空）"}]}`,
    user: external(rows.map((r) => { const a = JSON.parse(r.analysis) as ViralAnalysis; return `【${r.id}】ジャンル: ${a.genre} / 形: ${a.format}\n本文: ${(r.text ?? "").slice(0, 400)}`; }).join("\n\n")),
    validate: (v): v is { apps: { id: number; app: string }[] } => isObj(v) && Array.isArray(v.apps),
  });
  const upd = db().prepare("UPDATE viral_posts SET analysis = ? WHERE id = ?");
  // 答えがなかった投稿も空で埋める（次の見回りで同じ投稿を読み直さないように）
  for (const r of rows) {
    const app = out.apps.find((x) => Number(x.id) === r.id)?.app;
    upd.run(JSON.stringify({ ...(JSON.parse(r.analysis) as ViralAnalysis), app: typeof app === "string" ? app.slice(0, 200) : "" }), r.id);
  }
  return rows.length;
}

// 面白さの置き場と型を足す前にまとめた投稿に、保存してあるまとめと本文から付ける（1回に20件まで。5分ごとの見回りから呼ぶ。12/7 に運営者が決めた）
// 見た目の作り込み（polish）は、実際の画面を見ないと分からないので付けない（画面を撮れた投稿は、backfillViralShots が撮り直して付ける）
export const VIRAL_TAG_BATCH = 20;
// call: AI の呼び出し（テストで差し替える）
export async function backfillViralTags(call: typeof callJson = callJson): Promise<number> {
  if (aiPaused()) return 0;
  const rows = db().prepare(`SELECT id, text, analysis FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND ${RETAG_SQL} ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ${VIRAL_TAG_BATCH}`)
    .all() as { id: number; text: string | null; analysis: string }[];
  if (!rows.length) return 0;
  // AI は答えたが形が違った（2回とも）ときは、空の答えとして先へ進める（同じ投稿を5分ごとに送り続けないように）。
  // 呼び出し自体の失敗（通信など）は、次の見回りでやり直す（PR #346 の ai-review の指摘）
  let out: Record<string, unknown>;
  try {
    out = await call<Record<string, unknown>>({
      purpose: "話題の投稿の分析（置き場と型の追加）",
      modelId: hasKey("anthropic") ? VIRAL_ANALYZE_MODEL : undefined,
      system: `Xでよく伸びた、個人が作ったもの（アプリ・ツール・遊びなど）の投稿の本文と分析を読み、作ったもの自体を次の物差しで記録します（週ごとに全体をまとめ、伸びるものの傾向を見るため）。
${funScaleText().split("\n").filter((l) => !l.startsWith("- polish")).join("\n")}
本文と分析から読み取れることだけで決める。分からなければ fun は空、traits は空の配列にする。
形式: {"items":[{"id":番号,"fun":"look など（分からなければ空）","traits":["one_verb"]}]}`,
      user: external(rows.map((r) => { const a = JSON.parse(r.analysis) as ViralAnalysis; return `【${r.id}】${a.app ? `何か: ${a.app} / ` : ""}ジャンル: ${a.genre} / 形: ${a.format} / 見せ方: ${a.visual}\n本文: ${(r.text ?? "").slice(0, 300)}`; }).join("\n\n")),
      validate: (v): v is Record<string, unknown> => isObj(v),
    });
  } catch (e) {
    if (!(e instanceof AiOutputError)) throw e;
    out = {};
    logEvent(null, "system", "viral-error", `話題の投稿の置き場と型を読み取れなかったので、${rows.length}件を空のまま進めました`);
  }
  applyViralTags(rows.map((r) => r.id), Array.isArray(out.items) ? out.items : []);
  return rows.length;
}

// AI の答えを、今回の対象の投稿に書き足す（backfillViralTags。テストのため分けている）
// - 答えは1件ずつ、形（オブジェクト）と番号（今回の対象の整数）を確かめ、合わないものは無視する（PR #346 の ai-review の指摘）
// - 答えがなかった投稿も空で埋める（次の見回りで同じ投稿を読み直さないように）
// - 読んだ時点のまとめで丸ごと上書きせず、データベースの中の今のまとめに、置き場と型だけを書き足す。保存の時点で置き場がもう付いていれば書かない
//   （画面を撮り直して付け直す処理が、同じ投稿を同時に扱っても、相手が付けた値を消さないように。PR #346 の ai-review の指摘）。見た目（polish）は触らない
export function applyViralTags(ids: number[], items: unknown[]): void {
  const answers = new Map<number, Record<string, unknown>>();
  for (const x of items) {
    if (!isObj(x)) continue;
    const id = typeof x.id === "number" ? x.id : typeof x.id === "string" && /^\d+$/.test(x.id) ? Number(x.id) : NaN;
    if (Number.isInteger(id) && ids.includes(id) && !answers.has(id)) answers.set(id, x);
  }
  // 置き場がまだない投稿: 置き場と型を付ける。古い版の物差しで付けた投稿: 型だけを付け直す（置き場は前のまま。画面を見て付けたものを、文から付けた値で上書きしない）
  // 付け直しは、はっきりした答え（型が配列で、知らない名前だけではない）があるときだけ書き換える。答えが欠けたら前の型のまま
  // VIRAL_RETAG_TRIES 回までやり直し、それでもだめなら版だけを新しくして「型が分からない」（traitsUnknown）の印を付け、数えない（PR #350 の ai-review の指摘）
  // 打ち切るときは、やり直しの回数を消す（次に版を上げたとき、また VIRAL_RETAG_TRIES 回やり直せるように）
  // 初めて付けるときも、型の答えがはっきりしなければ「型が分からない」の印を付ける（PR #350 の ai-review の指摘）
  const fresh = db().prepare("UPDATE viral_posts SET analysis = CASE WHEN ? THEN json_set(analysis, '$.fun', ?, '$.traits', json(?), '$.scaleV', ?) ELSE json_set(analysis, '$.fun', ?, '$.traits', json(?), '$.scaleV', ?, '$.traitsUnknown', json('true')) END WHERE id = ? AND analysis IS NOT NULL AND json_type(analysis, '$.fun') IS NULL");
  const oldScale = "analysis IS NOT NULL AND json_type(analysis, '$.fun') IS NOT NULL AND COALESCE(json_extract(analysis, '$.scaleV'), 1) < ?";
  const retag = db().prepare(`UPDATE viral_posts SET analysis = json_remove(json_set(analysis, '$.traits', json(?), '$.scaleV', ?), '$.retagTries', '$.traitsUnknown') WHERE id = ? AND ${oldScale}`);
  const miss = db().prepare(`UPDATE viral_posts SET analysis = CASE WHEN COALESCE(json_extract(analysis, '$.retagTries'), 0) + 1 >= ?
      THEN json_remove(json_set(analysis, '$.scaleV', ?, '$.traitsUnknown', json('true')), '$.retagTries')
      ELSE json_set(analysis, '$.retagTries', COALESCE(json_extract(analysis, '$.retagTries'), 0) + 1) END
    WHERE id = ? AND ${oldScale}`);
  for (const id of ids) {
    const t = answers.get(id);
    const traits = parseTraits(t?.traits);
    const clear = clearTraits(t?.traits);
    const fun = parseFunPlace(t?.fun);
    if (fresh.run(clear ? 1 : 0, fun, JSON.stringify(traits), FUN_SCALE_VERSION, fun, JSON.stringify(traits), FUN_SCALE_VERSION, id).changes) continue;
    if (clear) retag.run(JSON.stringify(traits), FUN_SCALE_VERSION, id, FUN_SCALE_VERSION);
    else miss.run(VIRAL_RETAG_TRIES, FUN_SCALE_VERSION, id, FUN_SCALE_VERSION);
  }
}
export const VIRAL_RETAG_TRIES = 2;

// ---- 反応を読む（12/7 に運営者が決めた。xReactions.ts） ----
// 大きく伸びた投稿（いいね VIRAL_REACTION_MIN_LIKES 以上・取り込んで VIRAL_REACTION_DAYS 日以内）だけ、いいねの多い順に、1日 VIRAL_REACTIONS_PER_DAY 件まで
// 1件あたり、読み取り約0.02ドル・まとめ（Sonnet）約0.04ドル。見回りごとに1件（呼び出しの間を空けるので、1件に1分ほどかかる）
export const VIRAL_REACTION_MIN_LIKES = 5000;
// アイデア出しに渡す期間（60日）とそろえる（前は30日で、あとから足した仕組みの前に取り込んだ大きな投稿が、読む対象から外れていた。12/9）
export const VIRAL_REACTION_DAYS = 60;
// 運営者が貼った投稿で、リンク先の画面を撮れなかったもの（いいねの数に関係なく、反応と、その画像・動画を読む。12/8 に運営者が決めた）
const MANUAL_NO_SHOT = "(source = 'manual' AND page_shot = 0)";
// 1日の上限は40件（12/7 に運営者が、たまっていた約35件を先に読み終えると決めた。対象はいいね5千以上・30日以内の投稿だけで、
// 読み終えたあとは、検索で新しく取り込んだ大きな投稿の分しか増えないので、ふだんは数件。1件あたり約0.06ドル）
// 12/16 に、費用を削るため20件にした（運営者が決めた）
export const VIRAL_REACTIONS_PER_DAY = 20;
export const VIRAL_REACTION_ROWS = 120;

export function reactionTargets(limit: number): ViralPost[] {
  return db().prepare(
    `SELECT * FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND (COALESCE(likes, 0) >= ? OR ${MANUAL_NO_SHOT}) AND at >= datetime('now', ?)
       AND ${REACTION_UNREAD_SQL}
       AND COALESCE(json_extract(analysis, '$.reactionRetryAt'), '') <= datetime('now')
     ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`,
  ).all(VIRAL_REACTION_MIN_LIKES, `-${VIRAL_REACTION_DAYS} days`, limit) as ViralPost[];
}
const reactionsToday = () =>
  (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'viral-reaction' AND date(at, '+9 hours') = date('now', '+9 hours')").get() as { n: number }).n;

// 反応の文を AI に渡す形にする（同じ文は1つに。いいねの多い順に VIRAL_REACTION_ROWS 件まで。リンク・宛先は消す）
export function reactionLines(tweets: ReactionTweet[]): { lines: string[]; media: { video: number; image: number } } {
  const seen = new Set<string>();
  const clean = (s: string) => s.replace(/https?:\/\/\S+/g, "").replace(/@\w+/g, "").replace(/\s+/g, " ").trim();
  // 先にいいねの多い順に並べてから、同じ文を1つにする（同じ文なら、いいねの多い方を残す）
  // 本文が空（リンク・宛先だけ）でも、画像・動画が付いていれば残す（結果の画像とリンクだけのシェア・動画だけの引用。PR #347 の ai-review の指摘）
  const ids = new Set<string>();
  const rows = [...tweets].sort((a, b) => b.likes - a.likes)
    .filter((t) => {
      if (ids.has(t.id)) return false;
      ids.add(t.id);
      const k = clean(t.text);
      if (!k) return !!t.media;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, VIRAL_REACTION_ROWS);
  const label = { reply: "返信", quote: "引用", share: "シェア" } as const;
  return {
    lines: rows.map((t, i) => `${i + 1}. [${label[t.kind]}${t.media ? `・${t.media === "video" ? "動画" : "画像"}付き` : ""}・いいね${t.likes}] ${clean(t.text).slice(0, 160) || "（本文なし）"}`),
    media: { video: rows.filter((t) => t.media === "video").length, image: rows.filter((t) => t.media === "image").length },
  };
}

// AI のまとめを、決めた形に整える（形の違う所は捨てる。長さを切る）
const byCount = <T extends { count: number }>(xs: T[]): T[] => [...xs].sort((a, b) => b.count - a.count);
export function parseReaction(v: Record<string, unknown>, n: number, media: { video: number; image: number }): ViralReaction {
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.round(x) : 0);
  const list = (x: unknown) => (Array.isArray(x) ? x.filter(isObj) : []);
  return {
    at: new Date().toISOString(), n, media,
    // 件数の多い順に並べてから絞る（AI の書いた順で切ると、件数の多い瞬間が落ちることがある。PR #347 の ai-review の指摘）
    moments: byCount(list(v.moments).map((m) => ({ what: str(m.what, 80), count: num(m.count), examples: (Array.isArray(m.examples) ? m.examples : []).filter(isStr).slice(0, 3).map((e) => e.slice(0, 40)) })).filter((m) => m.what)).slice(0, 8),
    tips: byCount(list(v.tips).map((m) => ({ what: str(m.what, 80), count: num(m.count) })).filter((m) => m.what)).slice(0, 4),
    wants: byCount(list(v.wants).map((m) => ({ what: str(m.what, 80), count: num(m.count) })).filter((m) => m.what)).slice(0, 4),
    share_form: str(v.share_form, 200), takeaway: str(v.takeaway, 200),
  };
}

// 反応を1件も読めなかった（読み取りの失敗。「なし」とは決めない）
export class ReactionReadError extends Error {}

const recordReactionCost = (got: { costUsd: number; errors: string[] }) => {
  if (got.costUsd > 0 || got.errors.length) db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (NULL, '話題の投稿の反応の読み取り', ?, 0, 0, ?, ?)").run(TWITTERAPI_MODEL_ID, got.costUsd, got.errors.length ? got.errors.join(" / ").slice(0, 300) : null);
};

// 1件の反応を読んでまとめ、まとめに書き足す（今のまとめの他の項目は触らない）
export async function readReaction(r: ViralPost, deps: ReactionDeps & PlayLookDeps & { call?: typeof callJson } = {}): Promise<void> {
  const a = JSON.parse(r.analysis ?? "{}") as ViralAnalysis;
  const got = await fetchReactions(r.tweet_id, firstLinkOf(r.text ?? ""), r.author?.replace(/^@/, "") ?? null, deps);
  // 費用は先に残す（支払いの問題で止めるときも、それまでに読めた分はかかっている。PR #348 の ai-review の指摘）
  recordReactionCost(got);
  if (got.unavailable) throw new TwitterApiUnavailable(got.unavailable);
  const { lines, media } = reactionLines(got.tweets);
  // 読めなかった窓口が残っていて、反応が少ないときは、「なし」と決めずに投げる（次の日に読み直す。一部だけ読めて少なかったときも。PR #348 の ai-review の指摘）
  if (got.errors.length && lines.length < 5) throw new ReactionReadError(`反応を読めませんでした: ${got.errors.join(" / ").slice(0, 200)}`);
  const save = (rx: ViralReaction) => db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.reaction', json(?)) WHERE id = ?").run(JSON.stringify(rx), r.id);
  // 反応がほとんどないときは、AI を呼ばずに「なし」と残す（読めて少なかったと確かめた印を付け、読み直さない）
  if (lines.length < 5) {
    save({ at: new Date().toISOString(), n: lines.length, none: true, checked: true, media });
    await savePlayLook(r, a, got, deps);
    return;
  }
  let out: Record<string, unknown>;
  try {
    out = await (deps.call ?? callJson)<Record<string, unknown>>({
      purpose: "話題の投稿の反応のまとめ",
      // Sonnet でまとめる（鍵がなければ、見回りの側で読み取りを始めない）
      modelId: VIRAL_ANALYZE_MODEL,
      system: `Xで伸びた、個人が作ったもの（アプリ・ツール・遊びなど）への反応（返信・引用・遊んだ人のシェア）を読み、作ったもののどこが人を動かしたかをまとめます。
決まり: 反応に書かれていることだけで書く。件数は数えて書く（だいたいでよい）。例は反応の文を20文字以内に縮めて添える。作品への評価や推測を足さない。作品と関係のない反応は数えない。
形式: {"moments":[{"what":"語られ・シェアされている瞬間（例: 特殊演出が出た・大当たりが出た）","count":件数,"examples":["…"]}],"tips":[{"what":"語られているコツ・攻略","count":件数}],"wants":[{"what":"要望・不満・不具合","count":件数}],"share_form":"シェアの形（結果の画面・動画・数字の入った定型文など）の特徴を1文","takeaway":"ほかの作品を作るときに活かせることを2文以内"}`,
      user: `作ったもの: ${a.app || a.genre}\n反応（いいねの多い順・${lines.length}件。付いていた画像 ${media.image}件・動画 ${media.video}件）:\n${external(lines.join("\n"))}`,
      validate: (v): v is Record<string, unknown> => isObj(v),
    });
  } catch (e) {
    // 予算の上限・緊急停止などは投げる（読み直す）。AI の答えを読めなかったときは、「まとめ失敗」として読めた件数と一緒に残す
    //（「反応がなかった」とは別。毎日まとめ直しはしない。PR #348 の ai-review の指摘）
    if (e instanceof GuardError) throw e;
    save({ at: new Date().toISOString(), n: lines.length, none: true, checked: true, summaryFailed: true, media });
    logEvent(null, "system", "viral-error", `話題の投稿への反応（${lines.length}件）をまとめられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    await savePlayLook(r, a, got, deps);
    return;
  }
  save(parseReaction(out, lines.length, media));
  // 同じ読み取りで、付いていた画像・動画から、遊んでいる画面も読む（失敗しても、反応のまとめは残す。次の日に読み直す）
  await savePlayLook(r, a, got, deps);
}

// 反応の画像・動画から、遊んでいる画面の見せ方を読んで残す。予算の上限・緊急停止は、印を付けずに投げる（戻ったら読む）
// 読み直しは VIRAL_PLAY_TRIES 回まで。それでもだめなら「写っていない」と残す（毎日お金をかけて読み直さない）
export const VIRAL_PLAY_TRIES = 3;
async function savePlayLook(r: ViralPost, a: ViralAnalysis, got: { tweets: ReactionTweet[]; errors: string[] }, deps: PlayLookDeps): Promise<boolean> {
  // 画像・動画が1つもない投稿には、印も付けない（反応の記録の media が0なので、読む対象にならない）
  if (!got.tweets.some((t) => t.files?.length)) {
    // 前は画像・動画があったのに、読み直すとなくなっていた（投稿が消されたなど）ときは「写っていない」と残す（残さないと、見回りのたびにお金をかけて読み続ける）
    if (!got.errors.length) db().prepare(`UPDATE viral_posts SET analysis = json_remove(json_set(analysis, '$.play', json(?)), '$.playRetryAt', '$.playTries') WHERE id = ? AND json_type(analysis, '$.play') IS NULL
      AND COALESCE(json_extract(analysis, '$.reaction.media.image'), 0) + COALESCE(json_extract(analysis, '$.reaction.media.video'), 0) > 0`).run(JSON.stringify({ at: new Date().toISOString(), none: true }), r.id);
    return false;
  }
  try {
    const play = await readPlayLook(a.app || a.genre, got.tweets, VIRAL_ANALYZE_MODEL, { load: deps.load, look: deps.look }, got.errors.length > 0);
    db().prepare("UPDATE viral_posts SET analysis = json_remove(json_set(analysis, '$.play', json(?)), '$.playRetryAt', '$.playTries') WHERE id = ?").run(JSON.stringify(play ?? { at: new Date().toISOString(), none: true }), r.id);
    return !!play;
  } catch (e) {
    if (e instanceof GuardError) throw e;
    retryPlay(r.id, e);
    return false;
  }
}
function retryPlay(id: number, e: unknown) {
  const tries = ((db().prepare("SELECT json_extract(analysis, '$.playTries') AS n FROM viral_posts WHERE id = ?").get(id) as { n: number | null } | undefined)?.n ?? 0) + 1;
  const end = tries >= VIRAL_PLAY_TRIES;
  if (end) db().prepare("UPDATE viral_posts SET analysis = json_remove(json_set(analysis, '$.play', json(?)), '$.playRetryAt', '$.playTries') WHERE id = ?").run(JSON.stringify({ at: new Date().toISOString(), none: true }), id);
  else db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.playRetryAt', datetime('now', '+1 day'), '$.playTries', ?) WHERE id = ?").run(tries, id);
  logEvent(null, "system", "viral-error", `話題の作品の遊んでいる画面を読めませんでした（${end ? `${tries}回試したので、もう読みません` : "次の日に読み直します"}）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
}

// 反応はまとめたが、遊んでいる画面をまだ読んでいない投稿（12/8 より前にまとめたもの・前の日に失敗したもの）。画像・動画の付いた反応があったものだけ、いいねの多い順
// 画像・動画の置き場所は残していないので、反応を読み直す（1件 読み取り約3円・AI 約3円）。1日 VIRAL_PLAYS_PER_DAY 件まで
// 12/16 に、費用を削るため20件にした（運営者が決めた）
export const VIRAL_PLAYS_PER_DAY = 20;
export function playTargets(limit: number): ViralPost[] {
  return db().prepare(
    `SELECT * FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND (COALESCE(likes, 0) >= ? OR ${MANUAL_NO_SHOT}) AND at >= datetime('now', '-60 days')
       AND COALESCE(json_extract(analysis, '$.reaction.media.image'), 0) + COALESCE(json_extract(analysis, '$.reaction.media.video'), 0) > 0
       AND json_type(analysis, '$.play') IS NULL AND COALESCE(json_extract(analysis, '$.playRetryAt'), '') <= datetime('now')
     ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`,
  ).all(VIRAL_REACTION_MIN_LIKES, limit) as ViralPost[];
}
async function readPlayOnly(r: ViralPost, deps: ReactionDeps & PlayLookDeps): Promise<boolean> {
  const a = JSON.parse(r.analysis ?? "{}") as ViralAnalysis;
  const got = await fetchReactions(r.tweet_id, firstLinkOf(r.text ?? ""), r.author?.replace(/^@/, "") ?? null, deps);
  recordReactionCost(got);
  if (got.unavailable) throw new TwitterApiUnavailable(got.unavailable);
  // 読めなかった窓口が残っていて、画像・動画が1つもないときは、「なし」と決めずに次の日に読み直す
  if (got.errors.length && !got.tweets.some((t) => t.files?.length)) throw new ReactionReadError(`反応を読めませんでした: ${got.errors.join(" / ").slice(0, 200)}`);
  return savePlayLook(r, a, got, deps);
}
const playsToday = () => (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'viral-play' AND date(at, '+9 hours') = date('now', '+9 hours')").get() as { n: number }).n;

const pauseForPayment = (e: TwitterApiUnavailable) => {
  pauseTwitterApi();
  logEvent(null, "system", "viral-error", `${e.message.slice(0, 200)}。外の読み取りサービス（TwitterAPIs）を${TWITTERAPI_PAUSE_MS / 3_600_000}時間使いません（話題の投稿の検索は X の公式で読みます）`);
};
async function backfillPlay(r: ViralPost, deps: ReactionDeps & PlayLookDeps): Promise<number> {
  g.__aiLabViralReactions = true;
  try {
    // 先に印を残す（失敗しても、1日の上限に数える）
    logEvent(null, "system", "viral-play", `話題の作品（いいね${r.likes ?? "?"}）の遊んでいる画面を、反応の画像・動画から読みます`);
    return (await readPlayOnly(r, deps)) ? 1 : 0;
  } catch (e) {
    if (e instanceof GuardError) return 0;
    if (e instanceof TwitterApiUnavailable) {
      pauseForPayment(e);
      return 0;
    }
    retryPlay(r.id, e);
    return 0;
  } finally {
    g.__aiLabViralReactions = false;
  }
}

// 見回りから呼ぶ（裏で進める。重ならないよう止める）。鍵がない・緊急停止・予算の上限・1日の上限なら何もしない
export async function backfillViralReactions(deps: ReactionDeps & PlayLookDeps & { call?: typeof callJson } = {}): Promise<number> {
  // まとめる Sonnet が使えないときは、有料の読み取りを始めない（PR #347 の ai-review の指摘）
  // 鍵がない・支払いや鍵の問題で止めている間（検索と共有する）は読みに行かない
  if (!twitterApiUsable() || !hasKey("anthropic") || aiPaused() || g.__aiLabViralReactions) return 0;
  const [r] = reactionTargets(1);
  if (r && reactionsToday() >= VIRAL_REACTIONS_PER_DAY) return 0; // 新しい反応が残っている日は、前の投稿を先に読まない（PR #361 の ai-review の指摘）
  // まだ読んでいない反応がなければ、前にまとめた投稿の、遊んでいる画面を読む
  const [old] = !r && playsToday() < VIRAL_PLAYS_PER_DAY ? playTargets(1) : [];
  if (old) return backfillPlay(old, deps);
  if (!r) return 0;
  g.__aiLabViralReactions = true;
  try {
    // 先に印を残す（失敗しても、1日の上限に数えて、同じ日に何度も読まないように）
    logEvent(null, "system", "viral-reaction", `話題の投稿（いいね${r.likes ?? "?"}）への反応を読みます`);
    try {
      await readReaction(r, deps);
      return 1;
    } catch (e) {
      if (e instanceof GuardError) return 0;
      // 支払い・鍵の問題: 「なし」と決めず、しばらく読みに行かない（入金・鍵が直れば、次に読む）
      if (e instanceof TwitterApiUnavailable) {
        pauseForPayment(e);
        return 0;
      }
      // 読めなかった窓口が残っていて反応が少ない: 「なし」と決めず、次の日まで待ってから読み直す（同じ日に同じ投稿を読み直して、1日の上限を使い切らないように。PR #348 の ai-review の指摘）
      if (e instanceof ReactionReadError) {
        db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.reactionRetryAt', datetime('now', '+1 day')) WHERE id = ?").run(r.id);
        logEvent(null, "system", "viral-error", `話題の投稿への反応を読めませんでした（次の日に読み直します）: ${e.message.slice(0, 200)}`);
        return 0;
      }
      // AI の答えを読めなかったなど: 「なし」と残して先へ進む（同じ投稿を毎日読み直さない）
      db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.reaction', json(?)) WHERE id = ?").run(JSON.stringify({ at: new Date().toISOString(), n: 0, none: true, checked: true }), r.id);
      logEvent(null, "system", "viral-error", `話題の投稿への反応をまとめられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      return 0;
    }
  } finally {
    g.__aiLabViralReactions = false;
  }
}

// 運営者が貼った投稿のうち、いいねの数と関係なく先に渡す数（新しい順。いいねが少なくても面白そうな投稿も貼るので、渡す8件すべてを使ってよい。12/4 に運営者が決めた）
export const VIRAL_MANUAL_FIRST = 8;

// 直近60日に読めた投稿。運営者が貼った投稿を新しい順に先に入れ、残りをいいねの多い順で埋める
// （いいね順だけだと、運営者が参考になると貼った投稿も、自動の検索で拾った投稿に押し出されて渡らないことがあった。12/4 に運営者が決めた）
export function recentOk(limit: number): ViralAnalysis[] {
  const recent = "status = 'ok' AND at >= datetime('now', '-60 days')";
  const manual = db().prepare(`SELECT id, analysis FROM viral_posts WHERE ${recent} AND source = 'manual' ORDER BY id DESC LIMIT ?`)
    .all(Math.min(limit, VIRAL_MANUAL_FIRST)) as { id: number; analysis: string }[];
  const rest = db().prepare(`SELECT id, analysis FROM viral_posts WHERE ${recent} AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`)
    .all(JSON.stringify(manual.map((r) => r.id)), limit - manual.length) as { id: number; analysis: string }[];
  return [...manual, ...rest].map((r) => JSON.parse(r.analysis) as ViralAnalysis);
}

// アイデア出しに渡す数（ほかの参考は recentOk の8件）
export const VIRAL_IDEA_COUNT = 12;

// アイデア出しに渡す投稿（直近60日に読めたもののうち、実際の画面が分かっているものだけ。SEEN_SQL）。まだ渡していない投稿を先に入れ、足りなければ渡したことのある投稿で埋める
// 1. まだ渡していない、運営者が貼った投稿（新しい順） 2. まだ渡していない、自動の検索で拾った投稿（いいねの多い順）
// 3. 渡したことのある、運営者が貼った投稿（新しい順） 4. 渡したことのある、自動の検索で拾った投稿（いいねの多い順）
// ただし VIRAL_IDEA_FAST 件は、自動の検索で拾った、最近の、まだ渡していない投稿のうち、伸びの速いものに空けておく
// aims: その回に頼むねらい（空なら絞らない）。空けた枠には、そのねらいの参考になる投稿だけを入れる（遊びを考える回に、PC の設定の投稿などを入れない。「需要を確かめる」には、役に立つものの投稿を使う）
// （運営者が貼った投稿だけで毎回の12件が埋まり、12/5〜12/9 の4回・48件に、自動の検索の投稿が1件も入っていなかった。12/11 に運営者が決めた）
// 選んだ投稿には、渡した時刻の印を付ける（いいね順の上位だけが渡り続け、集めた投稿の多くがアイデア出しに届いていなかったため。12/4 に運営者が決めた）
// 1回のアイデア出しでは、始めに一度だけ選び、各社に同じ投稿を同じ順番で渡す（loop.ts の ideaMaterials。PR #312 の ai-review の指摘）
// mark: 渡した印を付けるか（見るだけのアイデア出しでは付けない）
// 遊んでいる画面の記録がない投稿のために、VIRAL_IDEA_PLAIN 件は空けておく（大きく伸びた作品ばかりにならないように。12/9）
export const VIRAL_IDEA_PLAIN = 3;
// 自動の検索で拾った、伸びの速い投稿のために空けておく件数（VIRAL_IDEA_COUNT 件のうち。渡す数が少ないときは、同じ割合にする）
export const VIRAL_IDEA_FAST = 3;
export type IdeaViral = ViralAnalysis & { id: number; manual: boolean; unseen?: boolean };
export function ideaViral(limit = VIRAL_IDEA_COUNT, mark = true, aims: readonly string[] = []): IdeaViral[] {
  const all = db().prepare(
    `SELECT id, source, analysis, page_shot, COALESCE(${HAS_PLAY_SQL}, 0) AS play, ${FRESH_SQL} AS fresh, (${FAST_SQL} AND idea_used_at IS NULL) AS fast, json_extract(analysis, '$.aim') AS aim,
       COALESCE(likes, 0) / MAX(1.0, COALESCE(julianday(at) - julianday(posted_at), 3.0)) AS speed FROM viral_posts WHERE status = 'ok' AND ${SEEN_SQL} AND at >= datetime('now', '-60 days')
     ORDER BY NOT ${FRESH_SQL}, idea_used_at IS NOT NULL, source != 'manual',
       CASE WHEN source = 'manual' THEN -id ELSE -COALESCE(likes, 0) END, id DESC`,
  ).all() as { id: number; source: string; analysis: string; page_shot: number | null; play: number; fresh: number; fast: number; aim: string | null; speed: number }[];
  // 伸びの速い投稿（投稿されてから取り込むまでの1日あたりのいいねが多い順）の枠を先に取る
  const fits = (aim: string | null) => !aims.length || (aim !== null && aims.some((a) => (a === "demand" ? "useful" : a) === aim));
  const fast = all.filter((r) => r.fast && fits(r.aim)).sort((a, b) => b.speed - a.speed || b.id - a.id).slice(0, Math.floor((limit * VIRAL_IDEA_FAST) / VIRAL_IDEA_COUNT));
  // 次に記録のない投稿の枠を取り（伸びの速い投稿の分も数える。まだ渡していないものが足りなければ、渡したことのあるものから）、残りに、まだ渡していない記録のある投稿を入れる
  // それでも足りなければ、残りを並び順で埋める。記録のある投稿は、どの段でも playMax 件まで（記録のない投稿が足りないときだけ増える）
  const fastPlay = fast.filter((r) => r.play);
  const plain = [...fast.filter((r) => !r.play), ...all.filter((r) => !r.play && !fast.includes(r))].slice(0, Math.min(VIRAL_IDEA_PLAIN, limit - fastPlay.length));
  const playMax = limit - plain.length;
  const picked = new Set([...plain, ...fastPlay, ...all.filter((r) => r.fresh && r.play && !fastPlay.includes(r)).slice(0, playMax - fastPlay.length)]);
  let plays = picked.size - plain.length;
  for (const r of all) {
    if (picked.size >= limit) break;
    if (picked.has(r) || (r.play && plays >= playMax)) continue;
    picked.add(r);
    if (r.play) plays++;
  }
  const rows = all.filter((r) => picked.has(r)); // 渡す順は、これまでどおり並び順
  if (mark && rows.length) db().prepare("UPDATE viral_posts SET idea_used_at = datetime('now') WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(rows.map((r) => r.id)));
  return rows.map((r) => ({ ...(JSON.parse(r.analysis) as ViralAnalysis), id: r.id, manual: r.source === "manual", ...(r.page_shot !== 1 && !r.play ? { unseen: true } : {}) }));
}

// 案が切り口を借りた投稿の番号（viral_used）のうち、読めた投稿の番号だけ（重なりを除いて、5件まで）
// presented: その回のアイデア出しで実際に渡した投稿の番号。渡していない番号（書き違い）は残さない（PR #312 の ai-review の指摘）
export function viralUsedOf(v: unknown, presented?: ReadonlySet<number>): number[] {
  if (!Array.isArray(v)) return [];
  const ids = [...new Set(v.filter((x): x is number => Number.isSafeInteger(x) && x > 0 && (!presented || presented.has(x))))].slice(0, 5);
  if (!ids.length) return [];
  const ok = new Set((db().prepare("SELECT id FROM viral_posts WHERE status = 'ok' AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as { id: number }[]).map((r) => r.id));
  return ids.filter((id) => ok.has(id));
}

// 案件を作るとき（設計書・ツール・紹介ページ）に渡す、アイデアを出したときに切り口を借りた投稿のまとめ（12/4 に運営者が決めた）
// どの投稿を参考にしたかが残らず、あとの段階が元の切り口や実際の画面のまとめを知らなかったため。題材をまねさせない決まりは同じ
export function viralRefIds(p: { viral_refs?: string | null }): number[] {
  let ids: unknown;
  try {
    ids = p.viral_refs ? JSON.parse(p.viral_refs) : [];
  } catch {
    ids = [];
  }
  return Array.isArray(ids) ? ids.filter((x): x is number => Number.isSafeInteger(x)) : [];
}
export function viralRefText(p: { viral_refs?: string | null }): string {
  const list = viralRefIds(p);
  if (!list.length) return "";
  const rows = db().prepare("SELECT id, analysis FROM viral_posts WHERE analysis IS NOT NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY id").all(JSON.stringify(list)) as { id: number; analysis: string }[];
  if (!rows.length) return "";
  return `\n\nアイデアを出したときに切り口を借りた、Xで伸びた投稿のまとめ（参考。伸びた理由・切り口・見せ方だけを活かし、題材・名前・見た目・機能の組み合わせはまねしない）:\n${external(rows.map((r) => {
    const a = JSON.parse(r.analysis) as ViralAnalysis;
    return `- ${a.app ? `${a.app}（${a.genre}）` : a.genre}: 伸びた理由: ${a.why} / 切り口: ${a.angle}${a.visual ? ` / 見せ方: ${a.visual}` : ""}${playText(a.play, false)}`;
  }).join("\n"))}`;
}

// 切り口を借りた話題作の画像（設計書を書く AI と、公開前の見た目の確かめに、仕上がりの水準の参考として見せる。12/12 に運営者が決めた）
// 文のまとめだけでは、質感や作り込みの細かさ（例: #86 に似た飴細工の、白く光る絹糸のような飴）が伝わらないため
// 画像は保存していないので、使うときに投稿を読み直す。読むのは X の画像の置き場（pbs.twimg.com）の画像だけ（動画は止まった1枚）
// 1つの投稿に偏らないよう、投稿ごとに1枚目から順に取り、全部で REF_IMAGES_MAX 枚まで。読めなければ、ないものとして進める
export const REF_IMAGES_MAX = 2;
const REF_POSTS_MAX = 3;
export type RefImage = { postId: number; app: string; type: "image/jpeg" | "image/png"; body: Buffer };
const isXImage = (u: unknown): u is string => typeof u === "string" && /^https:\/\/pbs\.twimg\.com\//.test(u);
// 転送（リダイレクト）は受けない（調べた先と違う所へ読みに行かないように。PR #407 の ai-review の指摘）
const fxGet = (u: string) => fetch(u, { headers: { "User-Agent": "ai-product-lab (viral reader)" }, redirect: "error", signal: AbortSignal.timeout(20_000) });
type RefRow = { id: number; tweet_id: string; analysis: string };
// 投稿を読み直し、投稿ごとに1枚目から順に、全部で max 枚まで画像を取る（読めない投稿・画像は飛ばす）
async function postImages(rows: RefRow[], max: number, get: (url: string) => Promise<Response>): Promise<RefImage[]> {
  const lists: { id: number; app: string; urls: string[] }[] = [];
  for (const r of rows.slice(0, REF_POSTS_MAX)) {
    try {
      const res = await get(`https://api.fxtwitter.com/status/${r.tweet_id}`);
      const t = ((await res.json().catch(() => ({}))) as { tweet?: FxTweet }).tweet;
      if (!res.ok || !t) continue;
      const photos = (t.media?.photos ?? []).map((ph) => (/name=\w+/.test(ph.url) ? ph.url.replace(/name=\w+/, "name=small") : ph.url));
      const thumbs = (t.media?.videos ?? []).map((v) => (v && typeof v === "object" ? (v as { thumbnail_url?: unknown }).thumbnail_url : null));
      const urls = [...photos, ...thumbs].filter(isXImage);
      const app = (() => { try { return String((JSON.parse(r.analysis) as ViralAnalysis).app ?? ""); } catch { return ""; } })();
      if (urls.length) lists.push({ id: r.id, app, urls });
    } catch {
      // 読めない投稿は飛ばす
    }
  }
  const out: RefImage[] = [];
  for (let i = 0; out.length < max && lists.some((l) => l.urls[i]); i++) {
    for (const l of lists) {
      if (out.length >= max) break;
      const u = l.urls[i];
      if (!u) continue;
      const img = await get(u).then((x) => readImage(x)).catch(() => null);
      if (img) out.push({ postId: l.id, app: l.app, type: img.type.includes("png") ? "image/png" : "image/jpeg", body: img.body });
    }
  }
  return out;
}
export async function viralRefImages(p: { viral_refs?: string | null }, get: (url: string) => Promise<Response> = fxGet): Promise<RefImage[]> {
  const ids = viralRefIds(p);
  if (!ids.length) return [];
  const rows = db().prepare("SELECT id, tweet_id, analysis FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY id").all(JSON.stringify(ids)) as RefRow[];
  return postImages(rows, REF_IMAGES_MAX, get);
}

// 切り口を借りた話題作がない「広がる」のツールには、同じ面白さの置き場で、見た目の作り込みが高い話題作の画像を1枚、水準の参考に渡す（12/12 に運営者が決めた）
// 作り込みが高い: 遊んでいる画面の質感が 3（本物らしい。reactionMedia.ts）か、作り込みの段階が「高」。いいねの多い順に、最近60日の投稿から
// 関係のない作品なので、題材・遊び・絵柄は参考にさせない（設計書と見た目の確かめの文で断る）
export const LEVEL_REF_MAX = 1;
export const LEVEL_REF_DAYS = 60;
// 試す投稿の数の上限（読めない投稿が続いても、設計書や確かめを長く待たせないように）
export const LEVEL_REF_TRY = 10;
export async function levelRefImages(p: { aim?: string | null; kind?: string | null; fun_place?: string | null }, get: (url: string) => Promise<Response> = fxGet): Promise<RefImage[]> {
  if (p.aim !== "spread" || p.kind !== "tool" || !p.fun_place) return [];
  const rows = db().prepare(`SELECT id, tweet_id, analysis FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL AND json_extract(analysis, '$.fun') = ?
      AND (json_extract(analysis, '$.play.scores.texture') >= 3 OR json_extract(analysis, '$.polish') = 'high') AND at >= datetime('now', ?)
    ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`).all(p.fun_place, `-${LEVEL_REF_DAYS} days`, LEVEL_REF_TRY) as RefRow[];
  // いいねの多い順に、投稿と画像を1件ずつ試し、取れたらそこでやめる（使わない投稿を読みに行かない。PR #407 の ai-review の指摘）
  for (const r of rows) {
    const got = await postImages([r], LEVEL_REF_MAX, get);
    if (got.length) return got;
  }
  return [];
}

// 案件に見せる参考の画像: 切り口を借りた話題作があればその画像、なければ水準の参考
// 借りた話題作があるのに画像を読めなかったときは、別の作品を探さず、画像なしで進む（PR #407 の ai-review の指摘）
export type RefSet = { kind: "borrowed" | "level"; images: RefImage[] };
export async function refImagesFor(p: { viral_refs?: string | null; aim?: string | null; kind?: string | null; fun_place?: string | null }, get: (url: string) => Promise<Response> = fxGet): Promise<RefSet> {
  if (viralRefIds(p).length) return { kind: "borrowed", images: await viralRefImages(p, get) };
  return { kind: "level", images: await levelRefImages(p, get) };
}
// AI に見せる形にする（どの話題作の画像かを、画像の前の1行で示す）
export function refImageContent(imgs: RefImage[]): ClaudeContent {
  return imgs.flatMap((x) => [
    { type: "text" as const, text: `話題作${x.postId}${x.app ? `（${external(x.app.slice(0, 100))}）` : ""}の投稿の画像:` },
    { type: "image" as const, source: { type: "base64" as const, media_type: x.type, data: x.body.toString("base64") } },
  ]);
}

// アイデア出しに渡す文（無理に参考にさせない: 参考にしてよい・合わなければ使わない。借りたときだけ番号を書く。12/4 に運営者が決めた）
// 反応のまとめを、アイデア出しに渡す短い文にする（語られた瞬間の上位3つ・シェアの形）
export function reactionText(rx: ViralReaction | undefined): string {
  if (!rx || "none" in rx) return "";
  const top = [...rx.moments].sort((x, y) => y.count - x.count).slice(0, 3).map((m) => `${m.what}（${m.count}件）`).join("・");
  return `${top ? ` / 反応で語られた瞬間: ${top}` : ""}${rx.share_form ? ` / シェアの形: ${rx.share_form}` : ""}`;
}

// 見せ方（最初の画面と投稿から読んだもの）と、活かせること。まとめには書いていたのに、アイデア出しの文に入っていなかった
// （12/8 に運営者が「渡し忘れてるものとかないよね」と聞き、実際に送る文を組み立てて見つけた）
// 遊んでいる画面の記録がある投稿では、見せ方はその記録に任せる（同じことを2度渡さない）
const ideaLookText = (a: ViralAnalysis & { unseen?: boolean }) => `${a.unseen ? "（実際の画面は見ていない。投稿の文と画像だけから書いたまとめ）" : ""}${a.visual && !playText(a.play) ? ` / 見せ方: ${a.visual}` : ""}${a.takeaway ? ` / 活かせること: ${a.takeaway}` : ""}`;

// アイデア出しに渡す1件の長さの上限（12/12 に運営者が、アイデア出しの文を減らすと決めた。12件で約9,300字あった）
export const VIRAL_IDEA_ITEM_CHARS = 360;
const clip = (t: string, n: number) => ([...t].length > n ? `${[...t].slice(0, n - 1).join("")}…` : t); // 省略の記号を含めて n 字まで

// 採点に渡す、アイデア出しに渡した伸びた投稿の短い一覧（元の作品と比べて上積みがあるかを見るため。12/12 に運営者が決めた。採点の社は伸びた投稿を見ていないので、作者の社しか焼き直しに気づけなかった）
// 比べられるよう、切り口に加えて、最初の見せ方（hook）も渡す。項目ごとに字数を割り当てて切る（まとめて切ると、作品名や切り口が長いときに見せ方が落ちる。PR #402 の ai-review の指摘）
export const VIRAL_SCORE_CHARS = { app: 40, angle: 60, hook: 50 } as const;
export function viralScoreText(ideaList: IdeaViral[]): string {
  if (!ideaList.length) return "";
  return `\n\nアイデア出しに渡した、Xで伸びた投稿（元の作品と比べるための一覧）:\n${external(ideaList.map((a) => `- ${clip(a.app ? `${a.app}（${a.genre}）` : a.genre, VIRAL_SCORE_CHARS.app)}: 切り口: ${clip(a.angle, VIRAL_SCORE_CHARS.angle)}${a.hook ? ` / 見せ方: ${clip(a.hook, VIRAL_SCORE_CHARS.hook)}` : ""}`).join("\n"))}`;
}

export function viralIdeaText(ideaList: IdeaViral[]): string {
  if (!ideaList.length) return "";
  return `\n\n最近Xでよく伸びた、個人が作ったもの（アプリ・ツール・遊びなど。参考にしてよいが、合わなければ使わない。何が受けたか・どんな気持ちに応えたか・使われる仕組みは、別の対象者や別の題材に応用してよい。ただし同じものを作らない。名前・見た目・機能の組み合わせをそのまま写さない。題材と遊び方が元の作品と同じになるときは、元にない上積み（新しい遊び方・比べる楽しみ・もう1回やる理由など）を入れ、元を知っている人もやりたくなるかを reason に書く（元より機能が少ないだけの作り直しにしない。12/12 に運営者が決めた）。［運営者が選んだ］は、運営者が面白いと思って選んだ投稿で、合うときは重く見てよいが、合わなければ使わない。切り口を実際に借りた案だけ、viral_used に投稿の番号を書く。何も借りない案があってよい）:\n${external(ideaList.map((a) => clip(`- 【投稿${a.id}】${a.manual ? "［運営者が選んだ］" : ""}${a.aim ? `［${VIRAL_AIMS[a.aim]}］` : ""}${a.app ? `${a.app}（${a.genre}）` : a.genre}: 伸びた理由: ${a.why} / 切り口: ${a.angle}${ideaLookText(a)}${reactionText(a.reaction)}${playText(a.play)}`, VIRAL_IDEA_ITEM_CHARS)).join("\n"))}`;
}

export function viralHints(kind: "idea" | "sns" | "page" | "tool"): string {
  const list = kind === "idea" ? ideaViral() : recentOk(8);
  if (!list.length) return "";
  if (kind === "tool") {
    const shares = list.filter((a) => a.type === "share");
    if (!shares.length) return "";
    return `\n\n最近Xでよく伸びた「使った人が結果をシェアした投稿」から分かる、シェアされやすい結果の作り（参考。題材や文言はまねしない）:\n${external(shares.slice(0, 4).map((a) => `- シェア文の型: ${a.hook} / 見せ方: ${a.visual} / ${a.takeaway}`).join("\n"))}`;
  }
  if (kind === "idea") return viralIdeaText(list as IdeaViral[]);
  if (kind === "sns") {
    return `\n\n最近Xでよく伸びた個人開発の投稿の書き方（言葉の型と見せ方だけを参考にし、文をそのまま使わない）:\n${external(list.slice(0, 5).map((a) => `- 型: ${a.hook} / 伸びた理由: ${a.why}`).join("\n"))}`;
  }
  return `\n\n最近Xでよく伸びた個人開発の見せ方（参考。そのまままねしない）:\n${external(list.slice(0, 5).map((a) => `- ${a.visual}。${a.takeaway}`).join("\n"))}`;
}
