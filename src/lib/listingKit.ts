import { db, type ProjectRow } from "./db";
import { publicUrl, publishingConfigured, sb } from "./publish";
import type { Lp } from "./loop";

// ゲーム紹介・投稿サイトへの掲載の申込みに貼る一式（提案箱 #222）
// 公開中の版の LP の文を切り出すだけで、AI は呼ばない。外のサイトへは送らない（申込みは人が行う）
// 運営者だけに見せる（来訪者には出さない）

export type ListingItem = { key: string; label: string; text: string; note?: string };

export const LISTING_SHORT_MAX = 40;
export const LISTING_BODY_MAX = 200;
export const LISTING_SUPPORT = "スマホ・PC対応（ブラウザで遊べる）／無料／登録不要";

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

// max 文字に収める。収まらないときは、max 以内の最後の文の区切り（。！？）で切り、区切りがなければ … で切る
export function clipText(s: string, max: number): string {
  const t = flat(s);
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"));
  if (cut >= max / 3) return head.slice(0, cut + 1);
  return `${t.slice(0, max - 1)}…`;
}

const endSentence = (s: string) => (/[。！？!?]$/.test(s) ? s : `${s}。`);

// 一式を組み立てる（文はLPの文の切り出しだけ）
export function buildListingKit(input: { title: string; lp: Pick<Lp, "headline" | "subheadline" | "features" | "steps" | "tool">; url: string | null; imageUrl: string | null; videoUrl: string | null }): ListingItem[] {
  const { lp } = input;
  const share = flat(lp.tool?.shareText ?? "");
  // 一言紹介: 見出し（長ければシェアの文）を 40 字に
  const short = clipText(flat(lp.headline).length <= LISTING_SHORT_MAX || !share ? lp.headline : share, LISTING_SHORT_MAX);
  // 紹介文: 説明の一文と、特徴の見出しをつないで 200 字に
  const features = lp.features.map((f) => flat(f.title)).filter(Boolean);
  const body = clipText([endSentence(flat(lp.subheadline)), features.length ? `${features.join("・")}。` : ""].join(""), LISTING_BODY_MAX);
  // 遊び方: 手順（なければ特徴）の上から3つ。各手順の見出しと本文は切らない
  const how = (lp.steps?.length ? lp.steps : lp.features).slice(0, 3).map((s, i) => `${i + 1}. ${flat(s.title)}: ${flat(s.body)}`).join("\n");
  const items: ListingItem[] = [
    { key: "name", label: "名前", text: flat(input.title) },
    { key: "short", label: `一言紹介（${LISTING_SHORT_MAX}字まで）`, text: short },
    { key: "body", label: `紹介文（${LISTING_BODY_MAX}字まで）`, text: body },
    { key: "how", label: "遊び方（3行）", text: how },
    { key: "support", label: "対応", text: LISTING_SUPPORT },
  ];
  if (input.url) items.push({ key: "url", label: "URL", text: input.url });
  if (input.imageUrl) items.push({ key: "image", label: "画像のURL（遊んだ結果の画面）", text: input.imageUrl });
  if (input.videoUrl) items.push({ key: "video", label: "遊ぶ様子の動画", text: input.videoUrl, note: "運営者だけが開けるURLです。保存して、申込みのフォームに添付してください" });
  return items;
}

const isItem = (x: unknown) => !!x && typeof x === "object" && typeof (x as { title?: unknown }).title === "string" && typeof (x as { body?: unknown }).body === "string";

// 掲載の一式の組み立てに使う項目がそろっているか（壊れた LP で案件の画面ごと落ちないように）
export function isListingLp(lp: unknown): lp is Lp {
  if (!lp || typeof lp !== "object") return false;
  const l = lp as Record<string, unknown>;
  if (typeof l.headline !== "string" || typeof l.subheadline !== "string") return false;
  if (!Array.isArray(l.features) || !l.features.every(isItem)) return false;
  if (l.steps != null && !(Array.isArray(l.steps) && l.steps.every(isItem))) return false;
  if (l.tool != null) {
    if (typeof l.tool !== "object") return false;
    const share = (l.tool as { shareText?: unknown }).shareText;
    if (share != null && typeof share !== "string") return false;
  }
  return true;
}

// 公開中の版の LP（今の LP が公開中の版ならそれ、そうでなければ公開した版の記録）
function publishedLp(p: ProjectRow): Lp | null {
  if (p.public_version === null) return null;
  const raw = p.lp_version === p.public_version && p.lp
    ? p.lp
    : (db().prepare("SELECT lp FROM lp_versions WHERE project_id = ? AND version = ? ORDER BY id DESC LIMIT 1").get(p.id, p.public_version) as { lp: string } | undefined)?.lp;
  if (!raw) return null;
  try {
    const lp: unknown = JSON.parse(raw);
    return isListingLp(lp) ? lp : null;
  } catch {
    return null;
  }
}

// 公開中のページに入っている遊んだ結果の画面（なければツールの画面）の URL。読めなければ null
async function publishedImage(slug: string): Promise<string | null> {
  if (!publishingConfigured()) return null;
  const { data, error } = await sb().from("lps").select("play:content->play, shot:content->shot").eq("slug", slug).maybeSingle();
  if (error || !data) return null;
  const d = data as { play?: { card?: { url?: unknown } } | null; shot?: { url?: unknown } | null };
  const url = d.play?.card?.url ?? d.shot?.url;
  return typeof url === "string" && /^https:\/\//.test(url) ? url : null;
}

// 公開中の版の、確かめを通ったいちばん新しい遊ぶ様子の動画（ダッシュボードの中の URL）
function latestVideo(projectId: number, version: number): string | null {
  const row = db().prepare("SELECT file FROM play_videos WHERE project_id = ? AND version = ? AND ok = 1 ORDER BY id DESC LIMIT 1").get(projectId, version) as { file: string } | undefined;
  return row ? `/api/videos/${encodeURIComponent(row.file)}` : null;
}

// 案件の画面に出す一式。公開中の動くツール（デモでない）だけ
export async function listingKit(p: ProjectRow): Promise<ListingItem[] | null> {
  if (p.kind !== "tool" || p.demo || !p.public_slug || p.public_version === null) return null;
  const lp = publishedLp(p);
  if (!lp) return null;
  const imageUrl = await publishedImage(p.public_slug).catch(() => null);
  return buildListingKit({ title: p.title, lp, url: publicUrl(p.id), imageUrl, videoUrl: latestVideo(p.id, p.public_version) });
}
