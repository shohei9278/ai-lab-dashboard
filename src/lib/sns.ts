import { viralHints } from "./viralPosts";
import { composePost } from "./postCompose";
import { dropMakerTags, limitTags, tagHints, tagRule } from "./hashtags";
import { badPostsText, type PostMedia } from "./postStats";
import crypto from "node:crypto";
import { callJson, isObj, isStr, lightModelId } from "./ai";
import { db, getSettings, monthSpendUsd, type ProjectRow } from "./db";
import { designDiffers } from "./redesign";
import { AUTO_PLATFORMS, autoPlatforms, firstChannelMedia, launchVideoOn, postAllowed, withoutDeniedMedia, xWaitsForHand, xWeightedLength, type AutoPlatform, type Posted } from "./snsApi";
import { CONV, KIND_LABEL, getProject, logEvent, type Lp } from "./loop";
import { publicUrl } from "./publish";
import { promoStoppedFor, reserveObserve, settleObserve } from "./promoStop";
import { unsupportedNumbers } from "./numberCheck";
import { bufferConfigured, postX, type BufferDeps, type XPostResult } from "./bufferPost";
import { signedVideoUrl } from "./videoUrl";
import { playVideoPath } from "./playVideo";
import { promoNews } from "./promoNews";
import fs from "node:fs";

// SNSへの投稿。画面からXの投稿画面を開いて、あなたが投稿することもできる。
// 設定で「自動で投稿」をオンにし、X・Threads・Bluesky のキーを入れると、AIが下書きして自動で投稿する（毎日の計画、または計画がない日は maybeAutoPost）。
// 投稿ごとに専用のリンクを付けるので、どの投稿から何人来て、何人が登録・利用したかが分かる

// status の link は、以前の「集客の作戦」で場所ごとに作った専用リンク（投稿ではない）
// status の deleted は、出したあとに SNS で消した投稿（運営者が画面で印を付ける。12/14 に運営者が決めた）。
// 画面の一覧からも、status = 'posted' で絞っている数字の集計（投稿ごとの訪問・効いた手・場所ごとの成果など）からも外れる。行は残す
export type SnsPost = {
  id: number; created_at: string; project_id: number; platform: string; code: string; angle: string | null; text: string;
  author: "ai" | "human"; status: "draft" | "posted" | "link" | "deleted"; posted_at: string | null; post_url: string | null;
  impressions: number | null; visits: number; conversions: number;
};

export { xWeightedLength };
export const X_LIMIT = 280;

export function postLink(projectId: number, code: string): string | null {
  const base = publicUrl(projectId);
  return base ? `${base}?s=${code}` : null;
}

export function listPosts(projectId: number): SnsPost[] {
  return db().prepare("SELECT * FROM sns_posts WHERE project_id = ? AND status NOT IN ('link', 'deleted') ORDER BY status = 'posted', id DESC").all(projectId) as SnsPost[];
}

const newCode = () => crypto.randomBytes(4).toString("hex").slice(0, 6);

// media: 投稿に付けるもの（video = 遊ぶ様子の動画 / image = 静止画 / none = 文字だけ）。分からなければ null（効いた手の集計の添付の型。提案箱 #175）
export function addPost(projectId: number, text: string, author: "ai" | "human", angle: string | null = null, platform = "x", media: PostMedia | null = null): number {
  return Number(
    db().prepare("INSERT INTO sns_posts (project_id, code, angle, text, author, platform, media) VALUES (?, ?, ?, ?, ?, ?, ?)").run(projectId, newCode(), angle, text, author, platform, media).lastInsertRowid,
  );
}

// AIに、切り口の違う投稿の下書きをいくつか作らせる
// この案件の集客の方針を、下書きを書くAIに渡す（どの手が効いたかは、毎日の計画が切り口として指示する）
function planContext(projectId: number): string {
  // 案件ごとの方針: 集客の見直しで決めたもの（あれば最優先）と、企画のときに決めた最初の届け方
  const p = getProject(projectId);
  const own = p?.growth_focus
    ? `\n\nこの案件の今の集客の方針（最優先で従う）: ${p.growth_focus}`
    : p?.first_channel ? `\n\nこの案件の最初の届け方（企画のときに決めたもの）: ${p.first_channel}` : "";
  return own;
}

// 投稿の数字を照らすときの「本物の材料」: 案件とページに書かれていること、これまでの投稿とその本物の反応（numberCheck.ts）
// 計画の希望・ほかの人の伸びた投稿（viralHints）は入れない（そこにある数字を、自分の実績のように書かせない）
function postFacts(p: ProjectRow, lp: Lp): { facts: string; past: string } {
  const past = listPosts(p.id).filter((x) => x.status === "posted").map((x) => `- ${x.text}（訪問 ${x.visits}人・${CONV[p.kind].noun} ${x.conversions}人）`).join("\n") || "（まだなし）";
  const facts = `${KIND_LABEL[p.kind]}: ${p.title}\n対象: ${p.target}\n困りごと・動機: ${p.problem}\n中身: ${p.solution}\nページの見出し: ${lp.headline}\nページの補足: ${lp.subheadline}\nページに書かれている特徴: ${lp.features.map((f) => `${f.title}（${f.body}）`).join(" / ")}`;
  return { facts: `${facts}\n${past}`, past };
}

export async function draftPosts(projectId: number, count: number, hint?: string, platform: AutoPlatform = "x"): Promise<number[]> {
  const p = getProject(projectId);
  if (!p?.lp) throw new Error("まだLPやツールがありません");
  const lp = JSON.parse(p.lp) as Lp;
  const { facts, past } = postFacts(p, lp);
  const isTool = p.kind === "tool";
  const user = `${KIND_LABEL[p.kind]}: ${p.title}\n対象: ${p.target}\n困りごと・動機: ${p.problem}\n中身: ${p.solution}\nページの見出し: ${lp.headline}\nページの補足: ${lp.subheadline}\nページに書かれている特徴: ${lp.features.map((f) => `${f.title}（${f.body}）`).join(" / ")}\n件数: ${count}${hint ? `\n今回の希望: ${hint}` : ""}\n\nこれまでの投稿と反応:\n${past}${planContext(projectId)}${viralHints("sns")}${badPostsText("promo")}${tagHints()}`;
  const out = await callJson<{ posts: { angle: string; text: string }[] }>({
    purpose: "SNS投稿の下書き",
    projectId,
    system: `あなたは${AUTO_PLATFORMS[platform].label}で、個人が作った小さな${isTool ? "Webツール" : "サービス"}を紹介する投稿を書く担当です。
投稿にはリンクが自動で付くので、本文にURLは書かない。自動の投稿は文だけで、画像・動画は付かないので、「動画」「実際の画面です」など、画像・動画が付いているように書かない。
守ること:
- 1件あたり${AUTO_PLATFORMS[platform].bodyHint}（リンクを付けても上限に収まるように）
- ${isTool ? "無料・登録不要でその場で使えることが伝わるようにする" : "まだ作ると決まっていないサービスで、使ってみたい人を募っていることを正直に書く（すでに使える・開発中・近日公開とは書かない）"}
- 架空の利用者数・実績・お客様の声、効果の断言、誇大表現、他人になりすました書き方はしない
- 運営者の体験談・感想（「自分は〜にした」「〜してみたら」など）を作らない。実際にあったか分からないことは書かない。文例を紹介するときは「たとえば」「こんな一言も」のように例として示す
- ページに書かれている機能・特徴だけを書く（書かれていないことを、できるかのように書かない）
- ${tagRule(AUTO_PLATFORMS[platform].tagMax)}。絵文字は控えめに
- 押し付けがましい宣伝ではなく、対象の人が「自分のことだ」と思う書き出しにする
- 投稿ごとに切り口を変える（例: 困りごとへの共感 / 使い方の具体例 / 作った理由 / 問いかけ / そのまま使える文例・チェックリストを投稿の中で見せ、続きはリンク先で）
これまでの投稿と反応がある場合は、反応が良かった切り口を参考にし、同じ文は避ける。それだけで読む価値がある内容（文例・使い方の具体例など）を入れ、宣伝だけの投稿にしない。
形式: {"posts":[{"angle":"切り口を短く","text":"本文"}]}`,
    user,
    validate: (v): v is { posts: { angle: string; text: string }[] } =>
      isObj(v) && Array.isArray(v.posts) && v.posts.length > 0 && v.posts.every((x) => isObj(x) && isStr(x.text)),
  });
  // 材料にない、実績に見える数字（○人・○件・○% など）が入った下書きは残さない（numberCheck.ts。ハルシネーション対策）
  const posts = out.posts.slice(0, count).filter((x) => {
    const bad = unsupportedNumbers(x.text, facts);
    if (bad.length) logEvent(projectId, "system", "sns-number-skip", `材料にない数字（${bad.join("・")}）が入ったため、SNS投稿の下書きを捨てました: ${x.text.slice(0, 40)}…`);
    return !bad.length;
  });
  // 作る人向けのタグを外したら中身が残らない下書き（タグだけの文）は残さない（PR #446 の ai-review の指摘）
  const texts = posts.map((x) => ({ x, text: limitTags(dropMakerTags(x.text.trim()), AUTO_PLATFORMS[platform].tagMax).slice(0, 500).trim() })).filter((t) => t.text);
  const ids = texts.map(({ x, text }) => addPost(projectId, text, "ai", typeof x.angle === "string" ? x.angle.slice(0, 40) : null, platform));
  logEvent(projectId, "ai", "sns-draft", `SNS投稿の下書きを${ids.length}件作成`);
  return ids;
}

function getPost(id: number): SnsPost {
  const r = db().prepare("SELECT * FROM sns_posts WHERE id = ?").get(id) as SnsPost | undefined;
  if (!r) throw new Error("投稿が見つかりません");
  return r;
}

export function updatePostText(id: number, text: string) {
  const t = text.trim().slice(0, 1000);
  if (!t) throw new Error("本文が空です");
  if (getPost(id).status !== "draft") throw new Error("投稿済みの文は変えられません");
  db().prepare("UPDATE sns_posts SET text = ? WHERE id = ?").run(t, id);
}

export function markPosted(id: number, text?: string) {
  const p = getPost(id);
  if (p.status === "posted") return;
  if (p.status !== "draft") throw new Error("下書きでない投稿は、投稿済みにできません");
  if (text?.trim()) db().prepare("UPDATE sns_posts SET text = ? WHERE id = ?").run(text.trim().slice(0, 1000), id);
  db().prepare("UPDATE sns_posts SET status = 'posted', posted_at = datetime('now') WHERE id = ?").run(id);
  logEvent(p.project_id, "human", "sns-post", `${p.platform === "x" ? "X" : p.platform}に投稿: ${(text ?? p.text).slice(0, 60)}…`);
}

export function setPostStats(id: number, v: { postUrl?: string; impressions?: number | null }) {
  const post = getPost(id);
  if (v.postUrl !== undefined) {
    const url = v.postUrl.trim();
    const ok = post.platform === "x" ? /^https:\/\/(x|twitter)\.com\/[^\s]+$/.test(url) : /^https:\/\/[^\s]+$/.test(url);
    if (url && !ok) throw new Error(post.platform === "x" ? "X の投稿のURL（https://x.com/…）を入れてください" : "投稿のURL（https://…）を入れてください");
    db().prepare("UPDATE sns_posts SET post_url = ? WHERE id = ?").run(url || null, id);
  }
  if (v.impressions !== undefined) {
    const n = v.impressions === null ? null : Math.max(0, Math.round(Number(v.impressions)));
    // 手で入れた数は、自動の読み取りで上書きしない（postReactions.ts）
    // 空にしたら、自動で読んだいちばん新しい数（sns_post_reads）に戻す。まだ読んでいなければ空にして、このあとの読み取りに任せる（PR #431 の ai-review の指摘）
    const value = Number.isFinite(n) ? n : null;
    if (value === null) {
      const last = db().prepare("SELECT impressions FROM sns_post_reads WHERE post_id = ? AND impressions IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as { impressions: number } | undefined;
      db().prepare("UPDATE sns_posts SET impressions = ?, impressions_by_hand = 0 WHERE id = ?").run(last?.impressions ?? null, id);
    } else {
      db().prepare("UPDATE sns_posts SET impressions = ?, impressions_by_hand = 1 WHERE id = ?").run(value, id);
    }
  }
}

// 下書きを消す（投稿済み・SNSで消した投稿の行は消さない。訪問の記録と結び付いているため）
export function deletePost(id: number) {
  if (getPost(id).status !== "draft") throw new Error("下書きだけを消せます");
  db().prepare("DELETE FROM sns_posts WHERE id = ?").run(id);
}

// 出したあとに SNS で消した投稿に印を付け、画面の一覧と数字の集計から外す（行と、来た人の記録は残す。12/14 に運営者が決めた）
// #101 の、直す前の版で出してすぐ消した投稿が、訪問0人のまま一覧と集計に残っていた
export function markPostDeleted(id: number) {
  const p = getPost(id);
  if (p.status !== "posted") throw new Error("投稿済みの投稿だけに付けられます");
  db().prepare("UPDATE sns_posts SET status = 'deleted' WHERE id = ? AND status = 'posted'").run(id);
  const label = PLATFORM_LABEL[p.platform] ?? p.platform;
  logEvent(p.project_id, "human", "sns-deleted", `${label}で消した投稿を、画面と数字の集計から外しました（訪問 ${p.visits}人）: ${p.text.replace(/\s+/g, " ").slice(0, 60)}`);
}
const PLATFORM_LABEL: Record<string, string> = { x: "X", threads: "Threads", bluesky: "Bluesky", instagram: "Instagram", note: "note", facebook: "Facebook", line: "LINE" };

// 取り込んだ訪問と成果から、投稿ごとの数字を入れ直す（publish.ts の取り込みから呼ぶ）
// 訪問: そのリンクから来た人（ブラウザ単位）。成果: その人がそのあと登録・利用した数
// アプリの中のブラウザ（提案箱 #108）: 見分けられた人（inapp が記録された訪問がある人）・そのうちアプリの中で開いた人（1回でもアプリの中なら数える）と、それぞれの成果
// 成果の日: その投稿から来て登録・利用した人の、いちばん新しい登録・利用の日（日本時間。宣伝を止めた組を戻す判定に使う。提案箱 #228）
// 日ごとの訪問・利用（day_counts）: その日にそのリンクから来た人の数と、その投稿から来た人のうちその日に登録・利用した人の数（試しを数える日の中だけで数えるため。提案箱 #221）
export function postDayCounts(mine: { visitor_id: string; day?: string | null }[], visitors: Set<string>, conv: { visitor_id?: string | null; day?: string | null }[]): Record<string, [number, number]> {
  const v = new Map<string, Set<string>>();
  // その人が、このリンクから初めて来た日（それより前の利用は、この投稿の成果に入れない。PR #474 の ai-review の指摘）
  const first = new Map<string, string>();
  for (const x of mine) {
    if (!x.day) continue;
    v.set(x.day, (v.get(x.day) ?? new Set()).add(x.visitor_id));
    if (!first.has(x.visitor_id) || x.day < first.get(x.visitor_id)!) first.set(x.visitor_id, x.day);
  }
  const c = new Map<string, Set<string>>();
  for (const x of conv) if (x.day && x.visitor_id && visitors.has(x.visitor_id) && first.has(x.visitor_id) && x.day >= first.get(x.visitor_id)!) c.set(x.day, (c.get(x.day) ?? new Set()).add(x.visitor_id));
  const out: Record<string, [number, number]> = {};
  for (const d of [...new Set([...v.keys(), ...c.keys()])].sort()) out[d] = [v.get(d)?.size ?? 0, c.get(d)?.size ?? 0];
  return out;
}
export function attributePosts(projectId: number, views: { visitor_id: string; source?: string | null; inapp?: string | null; day?: string | null }[], conv: { visitor_id?: string | null; day?: string | null }[]) {
  const posts = db().prepare("SELECT id, code FROM sns_posts WHERE project_id = ?").all(projectId) as { id: number; code: string }[];
  if (!posts.length) return;
  const converted = new Set(conv.map((c) => c.visitor_id).filter(Boolean));
  const convDay = new Map<string, string>();
  for (const c of conv) if (c.visitor_id && c.day && c.day > (convDay.get(c.visitor_id) ?? "")) convDay.set(c.visitor_id, c.day);
  const upd = db().prepare("UPDATE sns_posts SET visits = ?, conversions = ?, inapp_known = ?, known_conversions = ?, inapp_visits = ?, inapp_conversions = ?, last_conversion_day = ?, day_counts = ? WHERE id = ?");
  for (const p of posts) {
    const mine = views.filter((v) => v.source === p.code);
    const visitors = new Set(mine.map((v) => v.visitor_id));
    const known = new Set(mine.filter((v) => typeof v.inapp === "string").map((v) => v.visitor_id));
    const inApp = new Set(mine.filter((v) => v.inapp).map((v) => v.visitor_id));
    const convOf = (s: Set<string>) => [...s].filter((v) => converted.has(v)).length;
    const lastDay = [...visitors].reduce<string | null>((d, v) => { const x = convDay.get(v); return x && (!d || x > d) ? x : d; }, null);
    upd.run(visitors.size, convOf(visitors), known.size, convOf(known), inApp.size, convOf(inApp), lastDay, JSON.stringify(postDayCounts(mine, visitors, conv)), p.id);
  }
}

// ---- 自動投稿 ----

// 日本時間の何時か（サーバーが海外の時刻でも、日本の昼間にだけ投稿する）
function jstHour(): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", hourCycle: "h23" }).format(new Date()));
}

// 集客中の案件を1つ選んで、AIが書いた投稿を X・Threads・Bluesky に自動で投稿する（返信・フォロー・いいねなど、他人への働きかけはしない）
// - 日本時間の8〜22時だけ。場所ごとに、直近24時間の投稿数は設定の上限まで、1つの案件は20時間に1回まで
// - まだその場所に投稿していない案件（公開したばかりの案件）を先に選ぶ
// - 投稿の費用は、AIの費用と同じ月の予算に数える
export async function maybeAutoPost(): Promise<string[]> {
  const s = getSettings();
  if (!s.autoPost || s.killSwitch) return [];
  // 今日の計画があれば、投稿の回数・時刻・切り口は計画に任せる（計画を作れなかった日だけ、決まった間隔で投稿する）
  if (plannedToday()) return [];
  const h = jstHour();
  if (h < 8 || h >= 22) return [];
  const done: string[] = [];
  for (const platform of autoPlatforms().filter((p) => postAllowed(p, "promo"))) {
    if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) break;
    try {
      const url = await autoPostTo(platform, s.autoPostPerDay);
      if (url) done.push(url);
    } catch (e) {
      logEvent(null, "system", "sns-auto-error", `${AUTO_PLATFORMS[platform].label}への自動投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  }
  return done;
}

async function autoPostTo(platform: AutoPlatform, perDay: number): Promise<string | null> {
  const apiId = `${platform}-api`;
  // 失敗した直後は、2時間あけてから試す（クレジット切れなどで、5分ごとに失敗し続けないように）
  if (db().prepare("SELECT 1 FROM ai_calls WHERE model_id = ? AND error IS NOT NULL AND at >= datetime('now', '-2 hours') AND id = (SELECT MAX(id) FROM ai_calls WHERE model_id = ?)").get(apiId, apiId)) return null;
  const recent = recentAutoPosts(platform);
  if (recent.n >= perDay) return null;
  // 1日の投稿を間隔をあけて出す（例: 1日3件なら、前の投稿から5時間ほどあける）
  if (recent.last && Date.now() - Date.parse(recent.last.replace(" ", "T") + "Z") < (14 / Math.max(1, perDay)) * 3_600_000) return null;

  const candidates = db().prepare(
    `SELECT p.*, (SELECT MAX(posted_at) FROM sns_posts x WHERE x.project_id = p.id AND x.platform = ? AND x.status = 'posted') AS last_post
     FROM projects p WHERE p.stage = 'live' AND p.demo = 0 AND p.public_slug IS NOT NULL AND COALESCE(p.human_review, '') != 'bad' AND p.sns_paused = 0
     ORDER BY last_post IS NOT NULL, last_post, p.id DESC`,
  ).all(platform) as (ProjectRow & { last_post: string | null })[];
  // X は、運営者が画像・動画を付けて手で投稿するのを待っている案件を飛ばす（xWaitsForHand）
  // 利用0が続いて自動の宣伝を止めている場所×案件の型の案件も、観測の1件を使ったあとは飛ばす（提案箱 #228）
  // 新しい話のない案件は選ばない（宣伝は、新作を公開した日と、大きめの更新・人が急に増えたときだけ。promoNews.ts）
  const p = candidates.find((c) => (!c.last_post || Date.now() - Date.parse(c.last_post.replace(" ", "T") + "Z") > 20 * 3_600_000) && !(platform === "x" && xWaitsForHand(c.id)) && !promoStoppedFor(platform, c.id) && promoNews(c.id));
  if (!p || !publicUrl(p.id)) return null;
  return (await postProject(p, platform))?.url ?? null;
}

// 公開した直後に、無料の場所（Threads・Bluesky）へ、1日の上限を待たずに1件投稿する。X（有料）にも1件出す（postXOnPublish。12/4 に運営者が決めた）
// 自動投稿がオンのときだけ。失敗したら、ふだんの自動投稿の順番（まだ投稿していない案件が先）で、あとから投稿される
// 夜中に公開したときも、その場で出す（12/20 に運営者が決めた。前は8〜22時の外なら翌朝に回していたが、AI が公開する時刻は18〜22時に決めたので、
// 時間の外に公開するのは運営者が夜に承認したときだけで、翌朝まで宣伝もお知らせも出ないほうが困った。#102 の大きめの更新）
export async function postOnPublish(projectId: number): Promise<void> {
  const s = getSettings();
  if (!s.autoPost || s.killSwitch) return;
  const p = getProject(projectId);
  if (!p?.public_slug || !publicUrl(p.id) || p.human_review === "bad" || p.sns_paused) return;
  for (const platform of autoPlatforms()) {
    // 利用0が続いて止めている場所×案件の型には、観測の1件が残っているときだけ出す（提案箱 #228）
    if (AUTO_PLATFORMS[platform].costUsd > 0 || !postAllowed(platform, "promo", p.id)) continue;
    if (db().prepare("SELECT 1 FROM sns_posts WHERE project_id = ? AND platform = ? AND status = 'posted'").get(p.id, platform)) continue;
    try {
      await postProject(p, platform);
    } catch (e) {
      logEvent(p.id, "system", "sns-auto-error", `${AUTO_PLATFORMS[platform].label}への公開時の投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  }
  await postXOnPublish(p);
}

// 公開したときの X の宣伝（有料。リンク付きは1件 $0.20。12/4 に運営者が決めた）
// 企画で決めた最初の届け方に画像・動画とある案件は、自動では出さず、運営者が画像・動画を付けて手で投稿するのを待つ（提案箱の最初の届け方のお願い）
// （#88 で、遊ぶ様子の録画が確かめに通らず、画像も付かないまま文とリンクだけで出た。録画は失敗しやすく、費用もかかるため。12/4 に運営者が決めた）
// 遊ぶツールと役に立つツールは、文だけで出さずに、使う様子の動画を付けて出す（launchWithVideo。裏で作るので、公開の流れは待たせない）
export async function postXOnPublish(p: ProjectRow, deps: LaunchVideoDeps = {}): Promise<void> {
  if (xWaitsForHand(p.id)) {
    logEvent(p.id, "system", "sns-auto", "最初の届け方に画像・動画があるので、X の宣伝は、運営者が画像・動画を付けて手で投稿するのを待ちます（提案箱で「済み」か「見送り」にすると、X の自動の宣伝を始めます）");
    return;
  }
  if (xSendBlocked(p.id)) return;
  if (launchVideoOn(p)) {
    void launchWithVideo(p, deps).catch((e) => logEvent(p.id, "system", "sns-auto-error", `Xへの公開時の動画付きの投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`));
    return;
  }
  try {
    // 下書きを書いている間に、宣伝の停止・予算・1日の上限・ほかの投稿が変わることがあるので、送る直前に確かめ直す
    await postProject(p, "x", undefined, () => {
      const why = xSendBlocked(p.id);
      if (why) logEvent(p.id, "system", "sns-auto", `公開時の X の宣伝は送りませんでした（${why}）`);
      return !why;
    });
  } catch (e) {
    logEvent(p.id, "system", "sns-auto-error", `Xへの公開時の投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
  }
}

// 公開したときの X の宣伝を、遊ぶ様子の動画を付けて出す（12/9 に運営者が決めた）
// 人が来たのは、新しいツールを初めて見せる動画の投稿だけだった（直近3週間で、動画の投稿は1件 4.6人・文だけの自動の投稿は 0.8人。#78 は22人・#86 は14人）。
// 前は公開のときの X の宣伝が文だけで、その最初の1回を使ってしまっていた
// - 対象: 遊ぶツール（広がる・また来てもらう）と役に立つツールで、Buffer がつながっているとき（動画付きは Buffer でだけ出す）
// - 使える動画がなければ作る（1本 約20円）。予算の自動運転が「節約」でも、公開の1本だけは作る（いちばん効く1回のため）
// - 作れなかった・確かめで問題が残った・Buffer で出せなかったときは、これまでどおり文とリンクだけで出す（公開の宣伝を出さないままにしない）
// - 作っている間に宣伝を止めた・予算を超えたなどで送れなくなったら、送らない（次の自動投稿に任せる）
export type LaunchVideoDeps = { make?: (projectId: number) => Promise<unknown>; post?: typeof postVideoPromo; text?: () => Promise<unknown> };
// 役に立つツールも対象にする（提案箱 #198。12/9 の朝の計画で、次に優先するねらいを「役に立つ」にした。事前登録のLPは対象外のまま）
// 公開したときに X へ動画付きで出せるか（snsApi.ts に移した。X を運営者の手に回すかの判定でも使うため。12/17）
export { launchVideoOn } from "./snsApi";
const launching = new Set<number>();
export async function launchWithVideo(p: ProjectRow, deps: LaunchVideoDeps = {}): Promise<void> {
  if (launching.has(p.id)) return; // 同じ案件で2回は出さない
  launching.add(p.id);
  try {
    if (!promoVideo(p.id)) {
      logEvent(p.id, "system", "play-video-publish", "公開したので、遊ぶ様子の動画を作ります（約20円。確かめを通ったら、X に動画付きで出します）");
      try {
        await (deps.make ?? (async (id: number) => (await import("./playVideo")).makePlayVideo(id)))(p.id);
      } catch (e) {
        logEvent(p.id, "system", "play-video-error", `公開のときの遊ぶ様子の動画を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    }
    const why = xSendBlocked(p.id);
    if (why) {
      logEvent(p.id, "system", "sns-auto", `公開時の X の宣伝は送りませんでした（${why}）`);
      return;
    }
    if (promoVideo(p.id) && (await (deps.post ?? postVideoPromo)(p.id))) return;
    logEvent(p.id, "system", "sns-auto", "動画付きで出せなかったので、公開時の X の宣伝は、文とリンクだけで出します");
    await (deps.text ?? (() => postProject(p, "x", undefined, () => {
      const late = xSendBlocked(p.id);
      if (late) logEvent(p.id, "system", "sns-auto", `公開時の X の宣伝は送りませんでした（${late}）`);
      return !late;
    })))();
  } finally {
    launching.delete(p.id);
  }
}

// 公開時の X の宣伝を、今送ってよいか（よければ null、だめなら理由）。今回の投稿の費用を足しても、月の予算を超えないこと（PR #310 の ai-review の指摘）
// again: 出し直し（relaunch.ts）のように、前に X に出した作品でも、もう一度出してよいとき
function xSendBlocked(projectId: number, again = false): string | null {
  const s = getSettings();
  if (s.killSwitch || !s.autoPost) return "自動投稿がオフ・緊急停止";
  if (!autoPlatforms().includes("x") || !postAllowed("x", "promo", projectId)) return "X の宣伝を止めている";
  if (!again && db().prepare("SELECT 1 FROM sns_posts WHERE project_id = ? AND platform = 'x' AND status = 'posted'").get(projectId)) return "もう X に出している";
  if ((monthSpendUsd() + AUTO_PLATFORMS.x.costUsd) * s.usdJpy >= s.monthlyBudgetJpy) return "月の予算の上限";
  const q = safetyQuota("x");
  if (q.used >= q.cap) return "1日の投稿の安全装置";
  return null;
}

// 前からの読み込み先（tests など）のため、ここからも出す
export { firstChannelMedia };

// 出し直し（relaunch.ts。12/27 に運営者が決めた）の投稿: 新作を公開したときと同じく、費用のかからない場所に1件ずつと、X に動画付きで1件出す
// 前に投稿した作品でも出す（足した遊び方を知らせる）。宣伝を「公開したときだけ」にしていても出す（出し直しは新作と同じ扱い）
// X は、使える動画（公開中の版のもの）がなければ作り（約20円）、動画で出せなければ文とリンクで出す。出した場所の名前を返す
export type RelaunchPostDeps = { make?: (projectId: number) => Promise<unknown>; video?: typeof postVideoPromo; text?: (p: ProjectRow, platform: AutoPlatform, hint: string) => Promise<unknown> };
export async function postRelaunch(projectId: number, announce: string, deps: RelaunchPostDeps = {}): Promise<string[]> {
  const s = getSettings();
  if (!s.autoPost || s.killSwitch) return [];
  const p = getProject(projectId);
  if (!p?.public_slug || !publicUrl(p.id) || p.human_review === "bad" || p.sns_paused) return [];
  const hint = `出し直しのお知らせ: 新しく「${announce}」を足した。書き出しで、足したことを知らせる（前からあったようには書かない。まだ遊んだことのない人にも、どんな遊びで、何を足したかが分かるように）`;
  const text = deps.text ?? ((q: ProjectRow, platform: AutoPlatform, h: string) => postProject(q, platform, h, platform === "x" ? () => !xSendBlocked(q.id, true) : undefined));
  const posted: string[] = [];
  for (const platform of autoPlatforms()) {
    if (platform === "x" || AUTO_PLATFORMS[platform].costUsd > 0 || !postAllowed(platform, "promo", p.id)) continue;
    try {
      if (await text(p, platform, hint)) posted.push(AUTO_PLATFORMS[platform].label);
    } catch (e) {
      logEvent(p.id, "system", "sns-auto-error", `${AUTO_PLATFORMS[platform].label}への出し直しの投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  }
  const why = xSendBlocked(p.id, true);
  if (why) {
    logEvent(p.id, "system", "sns-auto", `出し直しの X の投稿は送りませんでした（${why}）`);
    return posted;
  }
  try {
    if (launchVideoOn(p) && !promoVideo(p.id)) {
      try {
        await (deps.make ?? (async (id: number) => (await import("./playVideo")).makePlayVideo(id)))(p.id);
      } catch (e) {
        logEvent(p.id, "system", "play-video-error", `出し直しの遊ぶ様子の動画を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    }
    // 動画の投稿が失敗しても（アップロードの失敗など）、文とリンクで出す
    let video: unknown = null;
    if (launchVideoOn(p) && promoVideo(p.id) && !xSendBlocked(p.id, true)) {
      try {
        video = await (deps.video ?? postVideoPromo)(p.id, { angle: hint });
      } catch (e) {
        logEvent(p.id, "system", "sns-auto-error", `出し直しの X の動画付きの投稿でエラー（文とリンクで出します）: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      }
    }
    if (video) {
      posted.push("X（動画付き）");
      return posted;
    }
    if (!xSendBlocked(p.id, true) && (await text(p, "x", hint))) posted.push("X");
  } catch (e) {
    logEvent(p.id, "system", "sns-auto-error", `Xへの出し直しの投稿でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
  }
  return posted;
}

// 毎日の計画から呼ぶ: 決めた切り口で1件書いて投稿する。投稿のURLを返す（見送ったときは null）
// 画像・動画を見せたい宣伝か（朝会の予定の切り口）・画像・動画が付いているように書いた文か（12/6 に運営者が決めた。自動の投稿は文だけで、画像・動画は付けられない）
// GIF は英単語の一部（Gift など）では拾わない。写真を投稿に使う切り口も拾う（PR #329 の ai-review の指摘）
export const wantsMedia = (angle: string) => /動画|映像|実画面|実際の画面|録画|画像|写真|スクショ|スクリーンショット|(?<![A-Za-z])GIF(?![A-Za-z])/i.test(withoutDeniedMedia(angle));
// 「画像」だけは、画像を扱うツールの説明にも出てくるので見ない（「添付」「実画面」で拾う。PR #329 の ai-review の指摘）
// 投稿の中の画像を指す言い方（「こちらの画像」「下の写真」など）も拾う（PR #329 の ai-review の指摘）
// 見せたいのが動画か（画像・写真・スクショだけなら false）。お願いの手順を、動画と画像で分けるのに使う
// 「実画面」「実際の画面」は画像のこともあるので数えない（「実画面のスクショ」で動画を作らせない。PR #332 の ai-review の指摘）。迷うものは安い画像の手順に回す
export const wantsVideo = (angle: string) => /動画|映像|録画|(?<![A-Za-z])GIF(?![A-Za-z])/i.test(withoutDeniedMedia(angle));
export const claimsMedia = (text: string) => /動画|映像|実際の画面|実画面|添付|録画|スクショ|スクリーンショット|(?<![A-Za-z])GIF(?![A-Za-z])|(?:この|こちらの|下の|上の|以下の)(?:画像|写真)/i.test(text);

export async function postPromo(projectId: number, platform: AutoPlatform, hint: string): Promise<{ id: number; url: string } | null> {
  const p = getProject(projectId);
  if (!p?.public_slug || !publicUrl(p.id)) throw new Error("公開中の案件ではありません");
  if (p.human_review === "bad" || p.sns_paused) throw new Error("この案件は投稿を止めています");
  return postProject(p, platform, hint);
}

// 宣伝に使える動画（確かめを通ったいちばん新しい動画で、投稿文の案があり、ファイルが残っているもの）。なければ null
// 動画のファイルが消えていたら、Buffer が取りに来ても動画がないので使わない（PR #337 の ai-review の指摘）
// 新しい順に見て、使える最初の1本を返す（いちばん新しい動画のファイルが消えていても、1つ前が使えればそれを使う。PR #338 の ai-review の指摘）
// 公開中の版と設計書が違う版の動画は使わない（作り直す前の動画で宣伝しない。平面の #90 の動画が、3D に作り直したあとも使われるところだった。12/8）
export function promoVideo(projectId: number): { file: string; caption: string; hook?: string; script?: string } | null {
  const live = getProject(projectId)?.public_version ?? null;
  // ルーティンが撮って編集した動画（source = 'routine'）は、公開中の版のものだけを、サーバーの自動の動画より先に使う（docs/design-routine-video.md）
  // ほかの版のルーティンの動画は使わない（設計書が同じでも HTML は変わるため。設計書が同じ別の版の動画を使う決まりは、サーバーの自動の動画だけ。PR #532 の ai-review の指摘）
  const rows = db().prepare("SELECT file, caption, hook, script, version, source FROM play_videos WHERE project_id = ? AND ok = 1 ORDER BY (COALESCE(source, '') = 'routine' AND version = ?) DESC, id DESC").all(projectId, live) as { file: string; caption: string; hook: string; script: string; version: number; source: string | null }[];
  for (const { source, ...v } of rows) {
    if (source === "routine" && v.version !== live) continue;
    if (!v.caption?.trim() || (live !== null && designDiffers(projectId, v.version, live))) continue;
    const file = playVideoPath(v.file);
    if (file && fs.existsSync(file)) return v;
  }
  return null;
}

// 動画付きの投稿の文を、そのたびに書き直す（12/20 に運営者が決めた。前は動画を作ったときの投稿文の案を毎回そのまま使っていて、
// #86 は同じ文で5回出し、訪問は6〜761人とばらついた。文を変えないと、どの文が効くのかを比べられなかった）
// 材料: 朝の計画が決めた切り口（angle）・動画の中身（上の一言・手順）・投稿文の案・その作品でこれまでに出した文（同じ書き出し・言い回しを避ける）
// 軽い AI で1件だけ書く。書けない・材料にない数字が入ったときは null（呼ぶ側が投稿文の案に戻す）
export type VideoTextWriter = (p: ProjectRow, video: { caption: string; hook?: string; script?: string }, angle: string | undefined, past: string[]) => Promise<{ text: string; angle: string } | null>;
export const writeVideoPostText: VideoTextWriter = async (p, video, angle, past) => {
  if (!p.lp) return null;
  const lp = JSON.parse(p.lp) as Lp;
  const { facts } = postFacts(p, lp);
  let steps = "";
  try {
    const s = video.script ? (JSON.parse(video.script) as { steps?: { say?: string; caption?: string }[] }) : null;
    steps = (s?.steps ?? []).map((x) => x.say ?? x.caption ?? "").filter(Boolean).slice(0, 6).join(" / ");
  } catch {
    steps = "";
  }
  const out = await callJson<{ angle: string; text: string }>({
    purpose: "動画付きの投稿の文",
    projectId: p.id,
    modelId: lightModelId(),
    system: `あなたは X で、個人が作った小さな${p.kind === "tool" ? "Webゲーム・Webツール" : "サービス"}を、遊ぶ様子の動画を付けて紹介する投稿を書く担当です。
投稿には動画と、リンクが自動で付くので、本文にURLは書かない。
守ること:
- ${AUTO_PLATFORMS.x.bodyHint}
- 今回の切り口があれば、その切り口で書く
- これまでに出した文と、書き出し・言い回し・構成を変える（同じ文の言い換えにしない）。比べられるように、違う型を試す（例: 数字で始める / 問いかけ / あるある / 結果を見せる / 挑戦状）
- 動画に映っていること・ページに書かれていることだけを書く。架空の利用者数・実績・感想、効果の断言、誇大表現は書かない
- ${tagRule(AUTO_PLATFORMS.x.tagMax)}。絵文字は控えめに
形式: {"angle":"切り口を短く","text":"本文"}`,
    user: `${KIND_LABEL[p.kind]}: ${p.title}
対象: ${p.target}
中身: ${p.solution}
ページの見出し: ${lp.headline}
動画の上の一言: ${video.hook ?? "（なし）"}
動画の手順: ${steps || "（なし）"}
動画を作ったときの投稿文の案: ${video.caption}
今回の切り口: ${angle?.trim() || "（なし。これまでと違う型を選ぶ）"}

これまでに出した文（新しい順）:
${past.map((t) => `- ${t.replace(/\s+/g, " ").slice(0, 120)}`).join("\n") || "（なし）"}`,
    validate: (v): v is { angle: string; text: string } => isObj(v) && isStr(v.text) && !!v.text.trim(),
  });
  const text = limitTags(dropMakerTags(out.text.trim()), AUTO_PLATFORMS.x.tagMax).slice(0, 500).trim();
  if (!text) return null;
  const bad = unsupportedNumbers(text, facts);
  if (bad.length) {
    logEvent(p.id, "system", "sns-number-skip", `動画付きの投稿の文に材料にない数字（${bad.join("・")}）が入ったので、動画を作ったときの投稿文の案に戻します`);
    return null;
  }
  return { text, angle: typeof out.angle === "string" && out.angle.trim() ? out.angle.trim().slice(0, 40) : "遊ぶ様子の動画" };
};

// 動画付きの宣伝を、Buffer で X に自動で出す（12/6 に運営者が決めた。今までは運営者に手で頼んでいた）
// 使うのは、確かめを通った（ok）いちばん新しい遊ぶ様子の動画と、その動画に合わせて書いた投稿文の案（caption）。本文の後ろに専用リンクを付ける
// 出せないとき（動画がない・Buffer のキーがない・長すぎる・材料にない数字・Buffer が断った・送る前に失敗した）は null（呼ぶ側が運営者に頼む）
// Buffer に送ったあとに出たかが分からないときは、出したものとして扱う（X の API では出し直さない。bufferPost.ts）
// angle: 朝の計画が決めた切り口。切り口があるとき・投稿文の案をもう出したことがあるときは、文を書き直す（writeVideoPostText。12/20 に運営者が決めた）
// 初めて出すときで切り口もなければ、動画を作ったときの投稿文の案をそのまま使う（AI を呼ばない）
export async function postVideoPromo(projectId: number, opts: Omit<BufferDeps, "videoUrl"> & { angle?: string; write?: VideoTextWriter } = {}): Promise<{ id: number; url: string; text: string } | null> {
  const { angle, write, ...deps } = opts;
  const p = getProject(projectId);
  if (!p?.public_slug || !publicUrl(p.id) || p.human_review === "bad" || p.sns_paused || !p.lp) return null;
  if (!bufferConfigured()) return null;
  const v = promoVideo(p.id);
  if (!v) return null;
  const videoUrl = signedVideoUrl(v.file);
  if (!videoUrl) return null;
  const caption = v.caption.trim();
  // AI に渡すのは直近8件。投稿文の案を出したことがあるかは、その作品の X の投稿の全部で見る（8件より前に出していても、もう出したとみなす。PR #503 の ai-review の指摘）
  const past = db().prepare("SELECT text FROM sns_posts WHERE project_id = ? AND platform = 'x' AND status = 'posted' ORDER BY id DESC LIMIT 8").pluck().all(p.id) as string[];
  const captionPosted = (db().prepare("SELECT text FROM sns_posts WHERE project_id = ? AND platform = 'x' AND status = 'posted'").pluck().all(p.id) as string[]).some((t) => t.trim() === caption);
  // 出す文の候補。書き直した文を先に、投稿文の案を後に置き、確かめを通った最初の1件を出す（書き直した文が長すぎる・材料にない数字が入ったときは、案に戻す。PR #503 の ai-review の指摘）
  const original = { text: caption, angle: "遊ぶ様子の動画" };
  const candidates: { text: string; angle: string }[] = [original];
  if (angle?.trim() || captionPosted) {
    try {
      const r = await (write ?? writeVideoPostText)(p, v, angle, past);
      if (r) candidates.unshift(r);
    } catch (e) {
      logEvent(p.id, "system", "sns-auto", `動画付きの投稿の文を書き直せなかったので、動画を作ったときの投稿文の案を使います: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  }
  const def = AUTO_PLATFORMS.x;
  // 投稿文の確かめ（材料にない数字）は、行を作る前に済ませる（途中で失敗して、行が下書きのまま残らないように。PR #337 の ai-review の指摘）
  let facts: string;
  try {
    facts = postFacts(p, JSON.parse(p.lp) as Lp).facts;
  } catch {
    return null;
  }
  const skip = (why: string) => {
    logEvent(p.id, "system", "sns-auto-skip", `動画付きの宣伝を自動で出せませんでした（運営者に頼みます）: ${why}`.slice(0, 300));
    return null;
  };
  const numberOk = candidates.filter((c) => unsupportedNumbers(c.text, facts).length === 0);
  if (!numberOk.length) return skip(`材料にない数字（${unsupportedNumbers(caption, facts).join("・")}）が入っている`);
  // 行を作ってから専用リンクを決め、長さを確かめ、送る前に「出した」にするまでを、1つのまとまりで行う（途中で失敗したら行は残らない）
  // 「出した」にしておくのは、送っている間に、ふだんの自動投稿がこの行を下書きとして拾って文だけで出さないため（出せなければ消す）
  const made = db().transaction((): { id: number; link: string; text: string } | null => {
    for (const c of numberOk) {
      const rowId = addPost(p.id, c.text, "ai", c.angle, "x", "video");
      const link = postLink(p.id, getPost(rowId).code);
      if (link && def.fits(c.text, link)) {
        db().prepare("UPDATE sns_posts SET status = 'posted', posted_at = datetime('now') WHERE id = ?").run(rowId);
        return { id: rowId, link, text: c.text };
      }
      db().prepare("DELETE FROM sns_posts WHERE id = ?").run(rowId);
      if (c !== original) logEvent(p.id, "system", "sns-auto", "書き直した動画付きの投稿の文が長すぎたので、動画を作ったときの投稿文の案に戻します");
    }
    return null;
  })();
  if (!made) return skip("投稿文の案が長すぎる");
  const { text } = made;
  const { id, link } = made;
  // 予約した観測の1件の識別子（予約したときだけ。予約していない呼び出しは、確定も取り消しもしない。PR #425 のレビューの指摘）
  let holdToken: string | null = null;
  // unsure: 送信の途中で失敗した（相手が受け取ったあとに通信が切れたこともある）。予約は外さず、送れたかもしれないとして7日数える（PR #425 の協議の指摘）
  const drop = (why: string, unsure = false) => {
    if (holdToken) settleObserve(holdToken, unsure, null);
    db().prepare("DELETE FROM sns_posts WHERE id = ?").run(id);
    return skip(why);
  };
  // 利用0が続いて止めている場所×案件の型なら、観測の1件を予約する（ふだんの経路と同じ。PR #425 のレビューの指摘）
  const hold = reserveObserve("x", p.id, id);
  holdToken = hold.token;
  if (hold.state === "full") return drop("利用0が続いて自動の宣伝を止めている組で、観測の1件（直近7日で1件）をもう使った（提案箱 #228）");
  const record = (cost: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, 'x-api', 0, 0, ?, ?)").run(p.id, `${def.label}への自動投稿（動画付き）`, cost, error);
  let posted: XPostResult;
  try {
    posted = await postX(composePost(text, link).full, { ...deps, videoUrl });
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    record(0, msg);
    return drop(msg, true);
  }
  // 投稿の行の書き込みと、観測の1件の予約の確定は、1つのまとまりで行う（書き込みに失敗しても、送れた投稿のぶんの枠は空けない。PR #425 のレビューの指摘）
  // 投稿の時刻は、送れた時刻にする（送る前に「出した」にした時刻のままだと、観測の1件が実際の投稿から7日たつ前に空く。PR #425 の協議の指摘）
  savePosted(holdToken, () => db().prepare("UPDATE sns_posts SET post_url = ?, buffer_post_id = ?, posted_at = datetime('now') WHERE id = ?").run(posted.url, posted.bufferId ?? null, id).changes, posted.url ?? null);
  record(posted.costUsd, null);
  if (posted.note) logEvent(p.id, "system", "sns-auto", posted.note.slice(0, 300));
  logEvent(p.id, "ai", "sns-post", `${def.label}に動画付きで自動で投稿: ${text.slice(0, 60)}…${posted.url ? ` ${posted.url}` : ""}`);
  return { id, url: posted.url ?? link, text };
}

// 日本時間の YYYY-MM-DD
export function jstDay(d = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(d);
}

// 場所ごとの、直近24時間のAIの投稿の数（宣伝と普通の投稿の合計。毎日の計画の安全装置に使う）
export function aiPostsLast24h(platform: string): number {
  const a = (db().prepare("SELECT COUNT(*) AS n FROM sns_posts WHERE platform = ? AND status = 'posted' AND author = 'ai' AND posted_at >= datetime('now', '-24 hours')").get(platform) as { n: number }).n;
  const b = (db().prepare("SELECT COUNT(*) AS n FROM plan_tasks WHERE platform = ? AND kind = 'plain' AND status = 'done' AND done_at >= datetime('now', '-24 hours')").get(platform) as { n: number }).n;
  return a + b;
}

// 今日の計画があるか（あれば投稿の回数と時刻は計画に任せる。作れなかった日は決まった間隔で投稿する）
export const plannedToday = () => getSettings().dailyPlan && !!db().prepare("SELECT 1 FROM daily_plans WHERE day = ?").get(jstDay());

// 毎日の計画の安全装置: 直近24時間の投稿数と上限
export const safetyQuota = (platform: string) => ({ used: aiPostsLast24h(platform), cap: getSettings().postSafetyPerDay });

// 計画がない日の、決まった間隔の投稿の数と最後の時刻
// Buffer で出して URL が返らなかった投稿（buffer_post_id がある）も数える（提案箱 #172）。運営者が手で出したことにした下書き（URL も Buffer の番号もない）は数えない
export const recentAutoPosts = (platform: string) => db().prepare("SELECT COUNT(*) AS n, MAX(posted_at) AS last FROM sns_posts WHERE platform = ? AND status = 'posted' AND author = 'ai' AND (post_url IS NOT NULL OR buffer_post_id IS NOT NULL) AND posted_at >= datetime('now', '-24 hours')").get(platform) as { n: number; last: string | null };

// 今いちばん効いている投稿の上限（画面の表示と判定をそろえる）
export function postQuota(platform: string): { used: number; cap: number; planned: boolean } {
  if (plannedToday()) return { ...safetyQuota(platform), planned: true };
  return { used: recentAutoPosts(platform).n, cap: getSettings().autoPostPerDay, planned: false };
}

// beforeSend: 投稿を送る直前に確かめる条件（公開したときの X の宣伝は、下書きを書いている間に宣伝の停止・予算などが変わったら送らない）。
// false なら送らずに null（下書きは残し、ふだんの自動投稿が使う）
// 戻り値: 出した投稿の行の番号と URL（呼ぶ側が URL で行を探さないように。URL が分からなかったときは専用リンクになるため。提案箱 #172）
async function postProject(p: ProjectRow, platform: AutoPlatform, hint?: string, beforeSend?: () => boolean): Promise<{ id: number; url: string } | null> {
  const def = AUTO_PLATFORMS[platform];
  const apiId = `${platform}-api`;
  // 切り口の指定があれば新しく書かせる。なければ、まだ投稿していないAIの下書きを使い、なければ1件書かせる
  let draft = hint ? undefined : db().prepare("SELECT * FROM sns_posts WHERE project_id = ? AND status = 'draft' AND author = 'ai' AND platform = ? ORDER BY id LIMIT 1").get(p.id, platform) as SnsPost | undefined;
  if (!draft) {
    const [id] = await draftPosts(p.id, 1, hint, platform);
    // 材料にない数字が入って下書きを捨てたときは、投稿しない（draftPosts が記録を残す）
    if (id === undefined) return null;
    draft = getPost(id);
  }
  // 画像・動画が付いているように書いた下書きは出さない（自動の投稿は文だけ。12/5 に「（実際の画面です）」と書いた投稿が動画なしで出ていた。12/6 に運営者が決めた）
  if (claimsMedia(draft.text)) {
    logEvent(p.id, "system", "sns-media-skip", `画像・動画が付いているように書いた下書きのため、${def.label}への投稿を見送り、下書きを消しました（自動の投稿は文だけ）: ${draft.text.slice(0, 40)}…`);
    db().prepare("DELETE FROM sns_posts WHERE id = ?").run(draft.id);
    return null;
  }
  // 前に作った下書きも、投稿の前にもう一度数字を照らす（numberCheck.ts）
  const bad = p.lp ? unsupportedNumbers(draft.text, postFacts(p, JSON.parse(p.lp) as Lp).facts) : [];
  if (bad.length) {
    logEvent(p.id, "system", "sns-number-skip", `材料にない数字（${bad.join("・")}）が入っていたため、${def.label}への投稿を見送り、下書きを消しました: ${draft.text.slice(0, 40)}…`);
    db().prepare("DELETE FROM sns_posts WHERE id = ?").run(draft.id);
    return null;
  }
  const link = postLink(p.id, draft.code)!;
  if (!def.fits(draft.text, link)) {
    logEvent(p.id, "system", "sns-auto-skip", `下書きが長すぎるため、${def.label}への自動投稿を見送りました: ${draft.text.slice(0, 40)}…`);
    db().prepare("DELETE FROM sns_posts WHERE id = ?").run(draft.id);
    return null;
  }
  const record = (cost: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, 0, 0, ?, ?)").run(p.id, `${def.label}への自動投稿`, apiId, cost, error);
  if (beforeSend && !beforeSend()) {
    // 見送った理由は beforeSend が残す（公開時の X の宣伝が、宣伝の停止・予算などを見る）
    return null;
  }
  // X は費用がかかるので、同じ案件を同時に2回送らない（公開時の宣伝が下書きを書いている間に、ふだんの自動投稿が同じ案件を出すなど。PR #310 の ai-review の指摘）
  if (platform === "x") {
    if (xSending.has(p.id)) return null;
    xSending.add(p.id);
  }
  // 送っているかを外側の try で囲み、観測の1件の予約・確定が例外になっても、X の送信中の印を必ず外す（PR #425 のレビューの指摘）
  let sent = false;
  let unsure = false;
  // 予約した観測の1件の識別子（予約したときだけ。予約できなかった呼び出しは、ほかの呼び出しの予約を消さない。PR #425 のレビューの指摘）
  let holdToken: string | null = null;
  try {
    // 利用0が続いて止めている場所×案件の型なら、観測の1件を送る直前に予約する（空きの確かめと予約を一度に。公開時の宣伝と計画の予定が重なっても、2件出さない。PR #425 のレビューの指摘）
    const hold = reserveObserve(platform, p.id, draft.id);
    holdToken = hold.token;
    if (hold.state === "full") {
      logEvent(p.id, "system", "sns-auto-skip", `利用0が続いて自動の宣伝を止めている組で、観測の1件（直近7日で1件）をもう使ったため、${def.label}への宣伝を送りませんでした（提案箱 #228）`);
      return null;
    }
    let posted: Posted;
    try {
      posted = await def.post(draft.text, link);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      // 送信の途中で失敗した（相手が受け取ったあとに通信が切れたこともある）ので、観測の1件の予約は外さず、送れたかもしれないとして7日数える（PR #425 の協議の指摘）
      unsure = true;
      record(0, msg);
      logEvent(p.id, "system", "sns-auto-error", msg);
      if (hint) throw new Error(msg);
      return null;
    }
    // 送れたことを、データベースに書く前に覚える（書くのに失敗しても、観測の1件の予約を外さない。PR #425 のレビューの指摘）
    sent = true;
    // 自動の投稿は画像・動画を付けないので、添付は文字だけ（効いた手の集計の添付の型。提案箱 #175）
    // 投稿の行の書き込みと、観測の1件の予約の確定は、1つのまとまりで行う
    savePosted(holdToken, () =>
      db().prepare("UPDATE sns_posts SET status = 'posted', posted_at = datetime('now'), post_url = ?, buffer_post_id = ?, media = COALESCE(media, 'none') WHERE id = ?").run(posted.url, posted.bufferId ?? null, draft.id).changes,
      posted.url ?? null);
    // 実際にかかった費用で記録する（Buffer 経由の X は 0。bufferPost.ts）
    record(posted.costUsd ?? def.costUsd, null);
    if (posted.note) logEvent(p.id, "system", "sns-auto", posted.note.slice(0, 300));
    logEvent(p.id, "ai", "sns-post", `${def.label}に自動で投稿: ${draft.text.slice(0, 60)}…${posted.url ? ` ${posted.url}` : ""}`);
    // 投稿のURLが分からなかったとき（Buffer の時間切れ）は、出したことが分かるよう、専用リンクを返す（null は「出さなかった」の意味なので返さない）
    return { id: draft.id, url: posted.url ?? link };
  } finally {
    try {
      // 送らなかったときだけ予約を外す（送れたあとは、savePosted が確定する）
      if (!sent && holdToken) settleObserve(holdToken, unsure, null);
    } finally {
      if (platform === "x") xSending.delete(p.id);
    }
  }
}

// 送れた投稿の行の書き込みと、観測の1件の予約の確定を、1つのまとまりで行う（PR #425 のレビューの指摘）
// 書き込みに失敗したら、行には URL が入らないので、予約を「送れたが URL が分からない」として確定し、7日の間、観測の1件に数える（送れた投稿のぶん、枠を空けない）
// その確定にも失敗したときは、予約を消さずに残す（結果を確定できていない予約も、7日の間、観測の1件に数える）
// 予約していない呼び出し（止めていない組）は、行だけを書く
// write は書いた行の数を返す。送っている間に行が消えていた（0件）ときは、投稿は数えられないので、URL があっても予約を「URL の分からない送れた投稿」として残す（PR #425 の協議の指摘）
function savePosted(holdToken: string | null, write: () => number, url: string | null) {
  try {
    db().transaction(() => {
      const changed = write();
      if (holdToken) settleObserve(holdToken, true, changed > 0 ? url : null);
    })();
  } catch (e) {
    try {
      if (holdToken) settleObserve(holdToken, true, null);
    } catch { /* 予約は残っている（7日の間、枠に数える） */ }
    throw e;
  }
}
const xSending = ((globalThis as { __aiLabXSending?: Set<number> }).__aiLabXSending ??= new Set<number>());
