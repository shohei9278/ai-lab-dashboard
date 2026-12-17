import { composePost } from "./postCompose";
import crypto from "node:crypto";
import { projectType, type ProjectType } from "./aims";
import { db, getSettings, type ProjectRow } from "./db";
import { logEvent } from "./loop";
import { promoStoppedFor } from "./promoStop";
import { seriesTookOver } from "./hitSeries";
import { X_PLAIN_POST_COST_USD, X_POST_COST_USD, postToX, xConfigured } from "./xPost";
import { bufferConfigured, postX } from "./bufferPost";

// AIが自動で投稿できる場所（X・Threads・Bluesky）。キーは .env.local（サーバーでは環境変数）に入れる。手順は docs/SETUP-SNS.md
// どこも、運営のアカウントとして自分の投稿をするだけ。返信・フォロー・いいねなど、他人への働きかけはしない

export type AutoPlatform = "x" | "threads" | "bluesky";

export type Posted = { url: string | null; costUsd?: number; note?: string; bufferId?: string };

type Def = {
  label: string;
  costUsd: number; // 1件あたり（リンク付き）
  configured: () => boolean;
  fits: (text: string, link: string) => boolean; // 本文＋リンクが文字数の上限に収まるか
  bodyHint: string; // 下書きを書くAIに伝える長さの目安
  tagMax: number; // 宣伝の投稿に付けてよいハッシュタグの数（hashtags.ts）
  // mediaIds: 先に上げた画像・動画（今は X だけ。公開したときの宣伝に、遊ぶ様子の録画の本物の画面・動画を付ける）
  // 戻り値: url は投稿のURL（Buffer 経由で時間切れのときは null）。costUsd は実際にかかった費用（なければ上の costUsd）。note は記録に残すこと
  post: (text: string, link: string, mediaIds?: string[]) => Promise<Posted>;
  // リンクのない普通の投稿（宣伝ではない投稿）
  plainCostUsd: number;
  plainFits: (text: string) => boolean;
  plainHint: string;
  plainTagMax: number; // 普通の投稿に付けてよいハッシュタグの数（宣伝ではないので、話題のタグを少しだけ）
  postPlain: (text: string) => Promise<Posted>;
};

// X の文字数の数え方: 日本語などは1文字を2と数え、URLは長さに関係なく23と数える。上限は280
export function xWeightedLength(text: string, withUrl = true): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const light = c <= 0x10ff || (c >= 0x2000 && c <= 0x200d) || (c >= 0x2010 && c <= 0x201f) || (c >= 0x2032 && c <= 0x2037);
    n += light ? 1 : 2;
  }
  return n + (withUrl ? 1 + 23 : 0);
}

const graphemes = (s: string) => [...new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(s)].length;

// リンク付きの投稿の、X での長さ（本文・空行・リンク・空行・ハッシュタグに組んだ形で数える。リンクは長さに関係なく23。postCompose.ts）
export const xComposedLength = (text: string) => xWeightedLength(composePost(text, "").full, false) + 23;

// ---- Threads（Meta の公式API。無料） ----
// THREADS_ACCESS_TOKEN … 長期のアクセストークン（60日で切れるので、こちらで定期的に延長して保存する）

const THREADS_TOKEN_KEY = "threadsTokenRefreshed"; // 延長したトークンと、延長した日時（settings の表に保存）

// 延長したトークンは、元になった .env のトークンが変わっていなければ使う（.env に新しいトークンを入れたら、そちらを使う）
const envTokenId = () => crypto.createHash("sha256").update(process.env.THREADS_ACCESS_TOKEN ?? "").digest("hex").slice(0, 16);

function savedThreads(): { token: string; at: number } | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(THREADS_TOKEN_KEY) as { value: string } | undefined;
  if (!row) return null;
  const v = JSON.parse(row.value) as { token: string; at: number; from?: string };
  return v.from === envTokenId() ? v : null;
}

export function threadsToken(): string {
  return savedThreads()?.token ?? process.env.THREADS_ACCESS_TOKEN ?? "";
}

const gTok = globalThis as unknown as { __aiLabThreadsRefreshErrAt?: number };

// Threads を読みに行く（URL にトークンが入る）。通信そのものの失敗（つながらない・時間切れ）は、例外の文に URL（トークン入り）が入ることがあるので、
// 元の文を使わずに決まった文にして投げる。Threads を読みに行く所は、すべてここを通す（コメント・反応の取り込み。PR #148 の ai-review の指摘）
export async function threadsFetch(url: string, what: string): Promise<Response> {
  try {
    return await fetch(url);
  } catch {
    throw new Error(`Threads の${what}を読めません（通信の失敗）`);
  }
}

// 前に延長してから20日以上たっていたら、トークンを延長する（期限が切れる前に）
async function refreshThreadsToken() {
  const at = savedThreads()?.at ?? 0;
  if (Date.now() - at < 20 * 86_400_000) return;
  // 延長できなくても、今のトークンが有効なら投稿はできる。ただ、切れる前に気づけるように、1日1回まで記録を残す
  const failed = (why: string, detail = "") => {
    if (gTok.__aiLabThreadsRefreshErrAt && Date.now() - gTok.__aiLabThreadsRefreshErrAt < 86_400_000) return;
    gTok.__aiLabThreadsRefreshErrAt = Date.now();
    logEvent(null, "system", "threads-token-error", `Threads のアクセストークンを延長できません（${why}）${detail ? `: ${detail}` : ""}。切れると投稿できなくなるので、THREADS_ACCESS_TOKEN を確かめてください`);
  };
  let res: Response;
  try {
    res = await fetch(`https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(threadsToken())}`);
  } catch {
    // 通信そのものの失敗（つながらない・時間切れ）も、記録して投稿は続ける。例外の文にはトークン入りの URL が入ることがあるので、そのまま書かない（PR #148 の ai-review の指摘）
    failed("通信の失敗");
    return;
  }
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: { message?: string } };
  if (!res.ok || !data.access_token) {
    failed(String(res.status), (data.error?.message ?? "").slice(0, 200));
    return;
  }
  db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(THREADS_TOKEN_KEY, JSON.stringify({ token: data.access_token, at: Date.now(), from: envTokenId() }));
}

export async function threadsCall(path: string, params: Record<string, string>): Promise<Record<string, string>> {
  const body = new URLSearchParams({ ...params, access_token: threadsToken() });
  const res = await fetch(`https://graph.threads.net/v1.0/${path}`, { method: "POST", body });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || !data.id) throw new Error(`Threads への投稿に失敗（${res.status}）: ${JSON.stringify(data.error ?? data).slice(0, 200)}`);
  return data as Record<string, string>;
}

// Threads の投稿は「下書き（コンテナ）を作る → 公開する」の2段階。下書きの準備ができる前に公開すると
// 「The requested resource does not exist」になるので、準備ができたのを確かめてから公開する（返信も同じ）
export async function threadsPost(params: Record<string, string>): Promise<{ url: string }> {
  await refreshThreadsToken();
  const made = await threadsCall("me/threads", { media_type: "TEXT", ...params });
  const token = encodeURIComponent(threadsToken());
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, i === 0 ? 3000 : 5000));
    const st = (await fetch(`https://graph.threads.net/v1.0/${made.id}?fields=status,error_message&access_token=${token}`).then((r) => r.json()).catch(() => ({}))) as { status?: string; error_message?: string };
    if (st.status === "FINISHED") break;
    if (st.status === "ERROR" || st.status === "EXPIRED") throw new Error(`Threads の下書きの準備に失敗: ${st.error_message ?? st.status}`);
  }
  const pub = await threadsCall("me/threads_publish", { creation_id: made.id });
  const info = (await fetch(`https://graph.threads.net/v1.0/${pub.id}?fields=permalink&access_token=${token}`).then((r) => r.json()).catch(() => ({}))) as { permalink?: string };
  return { url: info.permalink ?? "https://www.threads.net/" };
}

async function postToThreads(text: string, link: string): Promise<{ url: string }> {
  return threadsPost({ text: composePost(text, link).full });
}

// ---- Bluesky（AT Protocol。無料） ----
// BLUESKY_HANDLE … 例: hitoride.bsky.social / BLUESKY_APP_PASSWORD … 設定 → アプリパスワード で発行したもの

export async function blueskySession(): Promise<{ accessJwt: string; did: string; handle: string }> {
  const session = await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: process.env.BLUESKY_HANDLE, password: process.env.BLUESKY_APP_PASSWORD }),
  });
  const s = (await session.json().catch(() => ({}))) as { accessJwt?: string; did?: string; handle?: string; message?: string };
  if (!session.ok || !s.accessJwt || !s.did) throw new Error(`Bluesky にログインできません（${session.status}）: ${s.message ?? ""}`.slice(0, 200));
  return { accessJwt: s.accessJwt, did: s.did, handle: s.handle ?? "" };
}

async function blueskyRecord(record: Record<string, unknown>): Promise<{ url: string }> {
  const s = await blueskySession();
  const res = await fetch("https://bsky.social/xrpc/com.atproto.repo.createRecord", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.accessJwt}` },
    body: JSON.stringify({ repo: s.did, collection: "app.bsky.feed.post", record }),
  });
  const data = (await res.json().catch(() => ({}))) as { uri?: string; message?: string };
  if (!res.ok || !data.uri) throw new Error(`Bluesky への投稿に失敗（${res.status}）: ${data.message ?? ""}`.slice(0, 200));
  return { url: `https://bsky.app/profile/${s.did}/post/${data.uri.split("/").pop()}` };
}

async function postToBluesky(text: string, link: string): Promise<{ url: string }> {
  const { full, linkStart } = composePost(text, link);
  // リンクを押せるようにする（位置はバイト数で指定する）
  const start = Buffer.byteLength(full.slice(0, linkStart));
  const record = {
    $type: "app.bsky.feed.post",
    text: full,
    createdAt: new Date().toISOString(),
    langs: ["ja"],
    facets: [{ index: { byteStart: start, byteEnd: start + Buffer.byteLength(link) }, features: [{ $type: "app.bsky.richtext.facet#link", uri: link }] }],
  };
  return blueskyRecord(record);
}

export const AUTO_PLATFORMS: Record<AutoPlatform, Def> = {
  x: {
    // costUsd は X の API で出したときの値（予算の見積もりと、X の宣伝を止める設定の判断に使う。Buffer で出せた分は、記録では 0 にする）
    label: "X", costUsd: X_POST_COST_USD, configured: () => xConfigured() || bufferConfigured(),
    fits: (text) => xComposedLength(text) <= 280,
    bodyHint: "日本語で110文字以内", tagMax: 2,
    // 画像・動画を付けるときは X の API で出す。文だけの投稿は、Buffer のキーがあれば Buffer で出す（費用がかからない。bufferPost.ts。12/6 に運営者が決めた）
    post: (text, link, mediaIds) => { const { full } = composePost(text, link); return mediaIds?.length ? postToX(full, mediaIds) : postX(full); },
    plainCostUsd: X_PLAIN_POST_COST_USD, plainFits: (text) => xWeightedLength(text, false) <= 280, plainHint: "日本語で130文字以内", plainTagMax: 1,
    postPlain: async (text) => {
      const r = await postX(text);
      // X の API で出したときは、リンクのない投稿の費用（Buffer で出し直したときも同じ）
      return { ...r, costUsd: r.via === "x-api" ? X_PLAIN_POST_COST_USD : 0 };
    },
  },
  threads: {
    label: "Threads", costUsd: 0, configured: () => !!process.env.THREADS_ACCESS_TOKEN,
    fits: (text, link) => [...composePost(text, link).full].length <= 500,
    // Threads は、1投稿にトピック（ハッシュタグ）を1つだけ付けられる
    bodyHint: "日本語で250文字以内（会話のような、問いかけや体験談の書き方が向く）", tagMax: 1,
    post: postToThreads,
    plainCostUsd: 0, plainFits: (text) => [...text].length <= 500, plainHint: "日本語で250文字以内（会話のような書き方が向く）", plainTagMax: 1,
    postPlain: (text) => threadsPost({ text }),
  },
  bluesky: {
    label: "Bluesky", costUsd: 0, configured: () => !!(process.env.BLUESKY_HANDLE && process.env.BLUESKY_APP_PASSWORD),
    fits: (text, link) => graphemes(composePost(text, link).full) <= 300,
    bodyHint: "日本語で140文字以内", tagMax: 3,
    post: postToBluesky,
    plainCostUsd: 0, plainFits: (text) => graphemes(text) <= 300, plainHint: "日本語で140文字以内", plainTagMax: 2,
    postPlain: (text) => blueskyRecord({ $type: "app.bsky.feed.post", text, createdAt: new Date().toISOString(), langs: ["ja"] }),
  },
};

// 設定で、場所ごとに宣伝の投稿・普通の投稿を止められる（例: X は宣伝の投稿が高いので止める）
// X の宣伝を止めていても、設定の xPlayPromo がオンなら、遊ぶツールの案件に限って直近7日で X_PLAY_PROMO_PER_WEEK 件まで宣伝してよい（提案箱 #92）
// 案件（projectId）を渡さないときは、その例外は使わない（計画のない日の決まった間隔の自動投稿は、止めたまま）
// 案件を渡したときは、利用0が続いて自動の宣伝を止めている場所×案件の型（観測の1件も使ったもの）も止める（提案箱 #228。promoStop.ts）
export function postAllowed(platform: string, kind: "promo" | "plain", projectId?: number | null): boolean {
  if (kind === "promo" && platform === "x" && projectId && xWaitsForHand(projectId)) return false;
  if (kind === "promo" && projectId && promoStoppedFor(platform, projectId)) return false;
  // 当たりのシリーズが公開されたら、元の当たりの自動の宣伝は止め、人を呼ぶ役をシリーズに渡す（12/15 に運営者が決めた。hitSeries.ts の seriesTookOver。ページは公開したまま）
  if (kind === "promo" && projectId && seriesTookOver(projectId) !== null) return false;
  const s = getSettings();
  if (!(kind === "promo" ? s.promoOff : s.plainOff).split(",").map((x) => x.trim()).includes(platform)) return true;
  return kind === "promo" && platform === "x" && !!projectId && isPlayProject(projectId) && xPlayPromoLeft() > 0;
}

// 「画像・動画は使わず」「動画なし」のような、付けないと書いた所を取り除く（付けるかを見分ける前に使う）
// 言葉があるかだけで見ていて、朝会が「画像・動画は使わず」と書いた #90 の文字だけの宣伝に、動画を作って付けた（12/8 に運営者が見つけた）
// 使う・付けるなどの打ち消しだけを見る（「答えは画像に書かず」は画像を付ける）。「動画を使わないと伝わらない」「動画なしでは伝わらない」は付けるほう、「動画は使わないと決めた」「使わないこととする」は付けないほう
const MEDIA_WORD = "(?:遊ぶ様子の|実画面の|実際の画面の)?(?:実画面)?(?:動画|ムービー|映像|録画|実画面|実際の画面|画像|写真|スクショ|スクリーンショット|GIF)";
const DENIED_MEDIA = new RegExp(`${MEDIA_WORD}(?:(?:・|、|や|と|も|か|または|／|/)${MEDIA_WORD})*(?:など)?(?:の添付)?(?:(?:は|を|も)?(?:しない|せず)|(?:は|を|も|に)?(?:、)?(?:一切|今回は)?(?:(?:使わ|使用し|付け|つけ|添え|添付し|載せ|入れ|見せ|頼ら)(?:ない|ず)|使用せず|添付せず|不要)|(?:は|も)?(?:なし|無し)|のない|では?なく)(?!と(?!決|する|した|して|判断|い[うっ])|で?は|わけ)`, "gi");
export const withoutDeniedMedia = (text: string) => text.replace(DENIED_MEDIA, "");

// 最初の届け方の文から、投稿に付けるもの（動画・画像）を読む。どちらも書いていなければ null（文とリンクだけ）
// 付ける物そのものの言葉だけで見る（「結果画面へのリンク」「完成見本を見せる」のような、付けない書き方で手の投稿を頼まないように。PR #312 の ai-review の指摘）
export function firstChannelMedia(text: string | null | undefined): "video" | "image" | null {
  if (!text) return null;
  const t = withoutDeniedMedia(text);
  if (/動画|ムービー|録画|GIF|gif/.test(t)) return "video";
  if (/画像|写真|スクショ|スクリーンショット/.test(t)) return "image";
  return null;
}

// 公開したときの最初の届け方のお願いに、画像・動画を付けて X に手で出すよう頼んだ印（この文が入ったお願いだけが、X の自動の宣伝を止める）
export const X_HAND_NOTE = "X には、画像・動画を付けて手で投稿してください。済み・見送りにするまで、この案件の X の自動の宣伝は止めています";

// 公開したときに、X へ遊ぶ様子・使う様子の動画を付けて自動で出せるか（遊ぶツール・役に立つツールで、Buffer があるとき。sns.ts の launchWithVideo）
const LAUNCH_VIDEO_TYPES: ReadonlySet<ProjectType> = new Set(["play", "useful"]);
export const launchVideoOn = (p: Pick<ProjectRow, "kind" | "aim">) => p.kind === "tool" && bufferConfigured() && LAUNCH_VIDEO_TYPES.has(projectType(p));

// 最初の届け方が頼んだ画像・動画を、運営者の手を借りずに自動で付けられるか（12/17 に運営者が決めた）
// 動画を頼んだ届け方で、動画付きで自動で出せる作品（launchVideoOn）は、運営者に回さない。
// 12/4 に「画像・動画は運営者が手で付けて X に出す」と決めたときは、X に動画付きで自動で出す仕組みがなかった。12/6 から Buffer で動画付きで出せ、
// 12/15 から遊ぶツールの X の宣伝は動画付きが当たり前になったのに、#102 は公開したときに運営者の手を待って、X に何も出なかった（元の #101 の宣伝もシリーズに引き継いで止まっていた）
// 画像だけを頼む届け方・動画を自動で出せない作品（事前登録のページなど）は、今までどおり運営者に回す
export const firstChannelAuto = (p: Pick<ProjectRow, "kind" | "aim">, firstChannel: string | null | undefined) => firstChannelMedia(firstChannel) === "video" && launchVideoOn(p);

// 運営者に、画像・動画を付けて手で X に出すよう頼み、その返事を待っているか（提案箱のお願いが返事待ち）
// その間は、X の自動の宣伝をしない（公開時・ふだんの自動投稿・毎日の計画のどれも。12/4 に運営者が決めた）。済み・見送りにしたら、自動の宣伝を始める
// 前からある最初の届け方のお願い（X に手で出すとは頼んでいないもの）では止めない（PR #312 の ai-review の指摘）
// 動画付きで自動で出せる作品は、手で出すよう頼んだお願いが残っていても待たない（firstChannelAuto。12/17 より前に入れたお願いのため）
export function xWaitsForHand(projectId: number): boolean {
  // 返事待ちの手のお願いを全部見て、動画付きの自動の宣伝で代わりにならないお願いが1件でもあれば待つ（PR #473 の ai-review の指摘）
  const rows = db().prepare("SELECT how FROM plan_requests WHERE project_id = ? AND target = 'human' AND status = 'open' AND instr(COALESCE(how, ''), ?) > 0").all(projectId, X_HAND_NOTE) as { how: string }[];
  if (!rows.length) return false;
  const p = db().prepare("SELECT kind, aim FROM projects WHERE id = ?").get(projectId) as Pick<ProjectRow, "kind" | "aim"> | undefined;
  return rows.some((r) => !(p && firstChannelAuto(p, r.how.replace(X_HAND_NOTE, ""))));
}

export const X_PLAY_PROMO_PER_WEEK = 3;

// X の宣伝を止めているが、遊ぶツールに限って再開してよいとき（設定の xPlayPromo）
export function xPlayPromoOn(): boolean {
  const s = getSettings();
  return s.xPlayPromo && s.promoOff.split(",").map((x) => x.trim()).includes("x");
}

// 遊ぶツールの X の宣伝を、あと何件してよいか（直近7日の X の宣伝の投稿を数える）。例外が使えないときは 0
export function xPlayPromoLeft(): number {
  if (!xPlayPromoOn()) return 0;
  const used = (db().prepare("SELECT COUNT(*) AS n FROM sns_posts WHERE platform = 'x' AND status = 'posted' AND posted_at >= datetime('now', '-7 days')").get() as { n: number }).n;
  return Math.max(0, X_PLAY_PROMO_PER_WEEK - used);
}

export function isPlayProject(projectId: number): boolean {
  const p = db().prepare("SELECT kind, aim FROM projects WHERE id = ?").get(projectId) as { kind: string; aim: string | null } | undefined;
  return !!p && projectType(p) === "play";
}

export const autoPlatforms = () => (Object.keys(AUTO_PLATFORMS) as AutoPlatform[]).filter((k) => AUTO_PLATFORMS[k].configured());
