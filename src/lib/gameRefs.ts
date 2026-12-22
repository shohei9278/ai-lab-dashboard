import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GuardError, aiPaused, callJsonWithImages, canSendImages, isObj, isStr, type ClaudeContent } from "./ai";
import { dataDir, db } from "./db";
import { FUN_PLACES, parseFunPlace, type FunPlace } from "./funTraits";
import { logEvent } from "./loop";
import { LOOK_SCORES } from "./lookScores";
import { imageKindOf, microlinkShot } from "./microlinkShot";
import { PLAY_BANDS, ffmpeg, latestPlayMedia } from "./playVideo";
import { VIRAL_ANALYZE_MODEL, readImage } from "./viralPosts";

// ゲームの見本の棚（設計: ゲームの見本の棚。docs/design-game-refs.md）
// ゲーム（ねらいが「広がる」）の、目指す見た目の見本の画像をためて、AI がタグ・まねしたい良い点・見た目の物差しの点を付ける
// 段1は、棚に入れるところまで（設計書・ツールづくり・公開前の見た目の確かめで見せるのは、段2・段3）
// 入れるもの:
// - manual: 運営者が送った X の投稿の URL・ゲームの URL・画像
// - viral: 集めている話題の投稿のうち、ゲームの公開の投稿（type が launch で、ねらいが「広がる」）すべて（自動。1回の見回りで GAME_REF_VIRAL_PER_SWEEP 件まで）
//   前は作り込み「高」だけにしていたが、作り込みの段階はリンク先の画面を撮れた投稿にしか付かず、303件中30件しか入らなかった。
//   見本の良し悪しは、入れるときの条件で絞らず、AI が付けた見た目の点で選ぶ（段2）ことにした
// - own: 自分たちの当たり（当たりの印か「続ける」の、公開中の版の遊ぶ様子の動画のコマ）
// 画像は AI に見せるだけで、公開サイトには載せない。来た人には、他人の作品の画像を出さない（proxy.ts）
// ゲームのページは、本番の中のブラウザでは開かず、外の画面撮影サービス（microlinkShot.ts）で撮る（社内のネットワークに届かないように。PR #515 の ai-review の指摘）
// 消した見本は、行を消さずに status = 'deleted' の印にして、画像と中身だけを消す（自動の取り込みが、同じ投稿・同じ版を入れ直さないように。PR #515 の ai-review の指摘）

export type GameRefSource = "manual" | "viral" | "own";
export type GameRef = {
  id: number; at: string; source: GameRefSource; url: string | null; viral_post_id: number | null; project_id: number | null; version: number | null;
  title: string | null; status: "queued" | "ok" | "error" | "deleted"; error: string | null; shots: string | null; tags: string | null; note: string | null; scores: string | null; used: number;
};
export type GameRefTags = { fun: FunPlace | null; subject: string; camera: string; light: string; color: string; text: string; effect: string };
export type GameRefScores = Partial<Record<keyof typeof LOOK_SCORES, number>>;

// 1つの見本に置く画像の数（最初の画面・遊んでいる途中・山場・結果）
export const GAME_REF_SHOTS_MAX = 4;
// 1回の見回りで、伸びた投稿から棚に入れる数（AI のタグ付けの費用が一度にかからないように）
export const GAME_REF_VIRAL_PER_SWEEP = 2;
// 送れる画像の大きさ（1枚）
export const GAME_REF_IMAGE_BYTES_MAX = 5_000_000;

const g = globalThis as unknown as { __aiLabGameRefQueue?: boolean };
const DIR = () => dataDir("game-refs");

export function listGameRefs(): GameRef[] {
  return db().prepare("SELECT * FROM game_refs WHERE status != 'deleted' ORDER BY id DESC").all() as GameRef[];
}
// 外の撮影サービスの1日の上限に届いた（見本は待ちのまま残し、次の日に撮る）
export class GameRefLater extends Error {}
export const gameRefShots = (r: Pick<GameRef, "shots">): string[] => {
  try {
    const v = r.shots ? (JSON.parse(r.shots) as unknown) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
export function gameRefShotPath(file: string): string | null {
  if (!/^g-\d+-\d\.(jpg|png)$/.test(file)) return null;
  const p = path.join(DIR(), file);
  return fs.existsSync(p) ? p : null;
}
// 画面に出してよい画像か（消していない見本に結び付いている画像だけ。PR #515 の ai-review の指摘）
export function gameRefShotServable(file: string): string | null {
  const p = gameRefShotPath(file);
  if (!p) return null;
  return db().prepare("SELECT 1 FROM game_refs r, json_each(r.shots) j WHERE r.status != 'deleted' AND j.value = ? LIMIT 1").get(file) ? p : null;
}

// X の投稿の URL なら、投稿の番号（x.com・twitter.com・mobile.twitter.com の /<名前>/status/<番号>）
export function tweetIdOf(url: string): string | null {
  const m = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/]+\/status(?:es)?\/(\d{5,25})(?:[/?#]|$)/i.exec(url.trim());
  return m ? m[1] : null;
}
// 同じ投稿を2回入れないよう、X の投稿は形をそろえる
export const normalizeGameRefUrl = (url: string): string => {
  const id = tweetIdOf(url);
  return id ? `https://x.com/i/status/${id}` : url.trim();
};

// 運営者が送った URL を受け付ける（重複は無視）。取り込みは後ろで1件ずつ行う
export function queueGameRefUrls(urls: string[]): number {
  let n = 0;
  for (const raw of urls) {
    const url = raw.trim();
    if (!/^https:\/\/[^\s]+$/.test(url) || url.length > 500) continue;
    // 運営者が前に消した URL を送り直したときは、待ちに戻して取り込み直す（自動で入った見本を消した印は、そのまま残す）
    n += db().prepare("INSERT INTO game_refs (source, url) VALUES ('manual', ?) ON CONFLICT(url) DO UPDATE SET status = 'queued', error = NULL WHERE game_refs.status = 'deleted' AND game_refs.source = 'manual'").run(normalizeGameRefUrl(url)).changes;
  }
  if (n) void processGameRefQueue();
  return n;
}

// 運営者が送った画像（JPEG・PNG。GAME_REF_SHOTS_MAX 枚まで）を受け付ける。タグ付けは後ろで行う
// 形式は、送った側が付けた種類ではなく、中身の先頭で見る（JPEG・PNG でない中身は、1枚でもあれば断る。PR #515 の ai-review の指摘）
export function addGameRefImages(images: { type: string; body: Buffer }[], title?: string): number {
  const checked = images.slice(0, GAME_REF_SHOTS_MAX).map((x) => ({ type: imageKindOf(x.body), body: x.body }));
  if (!checked.length || checked.some((x) => !x.type || x.body.length > GAME_REF_IMAGE_BYTES_MAX)) throw new Error(`JPEG か PNG の画像（1枚 ${GAME_REF_IMAGE_BYTES_MAX / 1_000_000}MB まで）を送ってください`);
  const ok = checked as { type: string; body: Buffer }[];
  const id = Number(db().prepare("INSERT INTO game_refs (source, title) VALUES ('manual', ?)").run(title?.trim().slice(0, 120) || null).lastInsertRowid);
  const files = ok.map((x, i) => saveShot(id, i, x.type, x.body));
  db().prepare("UPDATE game_refs SET shots = ? WHERE id = ?").run(JSON.stringify(files), id);
  void processGameRefQueue();
  return id;
}

export function deleteGameRef(id: number) {
  const r = db().prepare("SELECT * FROM game_refs WHERE id = ?").get(id) as GameRef | undefined;
  if (!r) return;
  db().prepare("UPDATE game_refs SET status = 'deleted', error = NULL, title = NULL, shots = NULL, tags = NULL, note = NULL, scores = NULL WHERE id = ?").run(id);
  for (const f of gameRefShots(r)) {
    const p = gameRefShotPath(f);
    if (p) fs.rmSync(p, { force: true });
  }
}

function saveShot(id: number, i: number, type: string, body: Buffer): string {
  const file = `g-${id}-${i}.${type.includes("png") ? "png" : "jpg"}`;
  fs.writeFileSync(path.join(DIR(), file), body);
  return file;
}

// 見回りで、話題の投稿のうちゲームの公開の投稿と、自分たちの当たりを棚に入れる（設計の「決めたこと」）
// 伸びた投稿は、待ちが残っていない回だけ、GAME_REF_VIRAL_PER_SWEEP 件ずつ（タグ付けの費用を一度にかけないように）
export function sweepGameRefs(): number {
  let n = 0;
  const waiting = db().prepare("SELECT 1 FROM game_refs WHERE status = 'queued' LIMIT 1").get();
  if (!waiting) {
    const posts = db().prepare(`SELECT id, tweet_id FROM viral_posts WHERE status = 'ok' AND analysis IS NOT NULL
        AND json_extract(analysis, '$.type') = 'launch' AND json_extract(analysis, '$.aim') = 'spread' AND id NOT IN (SELECT viral_post_id FROM game_refs WHERE viral_post_id IS NOT NULL)
        AND ('https://x.com/i/status/' || tweet_id) NOT IN (SELECT url FROM game_refs WHERE url IS NOT NULL)
      ORDER BY COALESCE(likes, 0) DESC, id DESC LIMIT ?`).all(GAME_REF_VIRAL_PER_SWEEP) as { id: number; tweet_id: string }[];
    for (const p of posts) n += db().prepare("INSERT OR IGNORE INTO game_refs (source, url, viral_post_id) VALUES ('viral', ?, ?)").run(`https://x.com/i/status/${p.tweet_id}`, p.id).changes;
  }
  // 自分たちの当たり: 当たりの印か「続ける」の作品。同じ作品の同じ版は1回だけ
  // 公開中の版の遊ぶ様子の動画があればそれを、なければ前の版のいちばん新しい動画を使う（直したあとの版の動画がまだない当たりが、5件中4件だった。
  // どれも当たったときの見た目なので、見本にはなる）。あとで公開中の版の動画ができたら、その版も入る
  const hits = db().prepare(`SELECT id, title, public_version AS v FROM projects WHERE demo = 0 AND aim = 'spread' AND public_version IS NOT NULL
      AND (spread_hit = 1 OR stage = 'continued') AND stage NOT IN ('killed', 'rejected')
      AND NOT EXISTS (SELECT 1 FROM game_refs r WHERE r.project_id = projects.id AND r.version = projects.public_version)`).all() as { id: number; title: string; v: number }[];
  for (const h of hits) {
    const versions = db().prepare("SELECT DISTINCT version FROM play_videos WHERE project_id = ? AND ok = 1 AND version <= ? ORDER BY version DESC").pluck().all(h.id, h.v) as number[];
    const v = versions.find((x) => latestPlayMedia(h.id, x));
    if (v === undefined) continue;
    n += db().prepare("INSERT OR IGNORE INTO game_refs (source, project_id, version, title) VALUES ('own', ?, ?, ?)").run(h.id, v, h.title.slice(0, 120)).changes;
  }
  if (n || db().prepare("SELECT 1 FROM game_refs WHERE status = 'queued' LIMIT 1").get()) void processGameRefQueue();
  return n;
}

export async function processGameRefQueue(deps: Partial<CaptureDeps> = {}) {
  if (g.__aiLabGameRefQueue) return;
  g.__aiLabGameRefQueue = true;
  try {
    for (;;) {
      // 緊急停止・予算の上限の間は始めない（待ちのまま残し、解けたあとの見回りで続ける）
      if (aiPaused()) break;
      const r = db().prepare("SELECT * FROM game_refs WHERE status = 'queued' ORDER BY id LIMIT 1").get() as GameRef | undefined;
      if (!r) break;
      try {
        await captureGameRef(r, deps);
      } catch (e) {
        if (e instanceof GuardError && aiPaused()) break;
        // 外の撮影サービスの1日の上限: 待ちのまま残し、次の日の見回りで続ける
        if (e instanceof GameRefLater) break;
        db().prepare("UPDATE game_refs SET status = 'error', error = ? WHERE id = ?").run((e instanceof Error ? e.message : String(e)).slice(0, 300), r.id);
      }
    }
  } finally {
    g.__aiLabGameRefQueue = false;
  }
}

// テストで、外へ読みに行く所と AI を差し替える
export type CaptureDeps = { get: (url: string) => Promise<Response>; tag: typeof tagGameRef; page: typeof pageShots };
// 取り込みの途中で消されていないか（消されていたら、画像を書かずにやめる。PR #515 の ai-review の指摘）
const stillQueued = (id: number) => !!db().prepare("SELECT 1 FROM game_refs WHERE id = ? AND status = 'queued'").get(id);
const fxGet = (u: string) => fetch(u, { headers: { "User-Agent": "ai-product-lab (game refs)" }, redirect: "error", signal: AbortSignal.timeout(20_000) });

export async function captureGameRef(r: GameRef, deps: Partial<CaptureDeps> = {}) {
  const { get, tag, page } = { get: fxGet, tag: tagGameRef, page: pageShots, ...deps };
  let files = gameRefShots(r);
  let title = r.title;
  if (!files.length) {
    const got = r.source === "own" ? await ownShots(r) : r.url && tweetIdOf(r.url) ? await tweetShots(tweetIdOf(r.url)!, get) : r.url ? await page(r.url) : { title: null, images: [] };
    if (!got.images.length) throw new Error(r.source === "own" ? "遊ぶ様子の動画からコマを取り出せませんでした" : "画像を取れませんでした（読めない投稿・ページ）");
    if (!stillQueued(r.id)) return;
    files = got.images.slice(0, GAME_REF_SHOTS_MAX).map((x, i) => saveShot(r.id, i, x.type, x.body));
    title = title ?? got.title;
    db().prepare("UPDATE game_refs SET shots = ?, title = ? WHERE id = ?").run(JSON.stringify(files), title, r.id);
  }
  const images = files.flatMap((f) => {
    const p = gameRefShotPath(f);
    return p ? [{ type: f.endsWith(".png") ? ("image/png" as const) : ("image/jpeg" as const), body: fs.readFileSync(p) }] : [];
  });
  const t = await tag({ ...r, title }, images);
  if (!stillQueued(r.id)) return;
  if (t.useless) {
    db().prepare("UPDATE game_refs SET status = 'error', error = ?, title = COALESCE(title, ?) WHERE id = ?").run("見本にならない（ゲームの画面が映っていない）", t.title || null, r.id);
    return;
  }
  db().prepare("UPDATE game_refs SET status = 'ok', error = NULL, title = COALESCE(title, ?), tags = ?, note = ?, scores = ? WHERE id = ?")
    .run(t.title || null, JSON.stringify(t.tags), t.note, JSON.stringify(t.scores), r.id);
  logEvent(null, "system", "game-ref", `ゲームの見本を棚に入れました: ${title || t.title || r.url || `#${r.id}`}`);
}

type Shots = { title: string | null; images: { type: string; body: Buffer }[] };

// X の投稿: 添付の画像と、動画のサムネイル（読み取りは fxtwitter。転送は受けない）
async function tweetShots(id: string, get: (url: string) => Promise<Response>): Promise<Shots> {
  const res = await get(`https://api.fxtwitter.com/status/${id}`);
  const t = ((await res.json().catch(() => ({}))) as { tweet?: { text?: string; media?: { photos?: { url: string }[]; videos?: { thumbnail_url?: unknown }[] } } }).tweet;
  if (!res.ok || !t) return { title: null, images: [] };
  const urls = [...(t.media?.photos ?? []).map((p) => p.url), ...(t.media?.videos ?? []).map((v) => (isObj(v) ? v.thumbnail_url : null))]
    .filter((u): u is string => typeof u === "string" && /^https:\/\/pbs\.twimg\.com\//.test(u));
  const images: Shots["images"] = [];
  for (const u of urls.slice(0, GAME_REF_SHOTS_MAX)) {
    const img = await get(u).then((x) => readImage(x)).catch(() => null);
    const kind = img ? imageKindOf(img.body) : null;
    if (img && kind) images.push({ type: kind, body: img.body });
  }
  return { title: (t.text ?? "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || null, images };
}

// ゲームのページ: 外の画面撮影サービスで、スマホの幅の最初の画面を撮る（本番の中のブラウザでは開かない。社内・手元のアドレスは送らない）
async function pageShots(url: string): Promise<Shots> {
  const r = await microlinkShot(url);
  if (r.kind === "limit") throw new GameRefLater("外の画面撮影サービスの今日の上限に届いたので、明日撮ります");
  if (r.kind === "fail") throw new Error(`ページを撮れませんでした（${r.why}）`);
  return { title: null, images: [{ type: r.type, body: r.image }] };
}

// 自分たちの当たり: 公開中の版の遊ぶ様子の動画から、20%・45%・70%・95% の所のコマを、上下の帯を除いて取り出す
async function ownShots(r: GameRef): Promise<Shots> {
  if (!r.project_id || !r.version) return { title: null, images: [] };
  const media = latestPlayMedia(r.project_id, r.version);
  if (!media) return { title: null, images: [] };
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", media.video], { encoding: "utf8" });
  const sec = Number(probe.stdout);
  if (!(sec > 0)) return { title: null, images: [] };
  const images: Shots["images"] = [];
  const tmp = path.join(DIR(), `tmp-${r.id}.jpg`);
  try {
    for (const at of [0.2, 0.45, 0.7, 0.95]) {
      await ffmpeg(["-y", "-loglevel", "error", "-ss", (sec * at).toFixed(2), "-i", media.video, "-frames:v", "1", "-vf", `crop=${PLAY_BANDS.width}:${PLAY_BANDS.height - PLAY_BANDS.top - PLAY_BANDS.bottom}:0:${PLAY_BANDS.top},scale=540:-2`, "-q:v", "3", tmp], 30_000).catch(() => undefined);
      if (fs.existsSync(tmp)) images.push({ type: "image/jpeg", body: fs.readFileSync(tmp) });
      fs.rmSync(tmp, { force: true });
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { title: null, images };
}

// AI にタグ・まねしたい良い点・見た目の点を付けさせる（画像を見るので、画像を見られる AI のキーが要る）
export type GameRefTagging = { useless: boolean; title: string; tags: GameRefTags; note: string; scores: GameRefScores };
export function parseGameRefTagging(v: unknown): GameRefTagging | null {
  if (!isObj(v)) return null;
  if (v.useless === true) return { useless: true, title: isStr(v.title) ? v.title.slice(0, 120) : "", tags: emptyTags(), note: "", scores: {} };
  if (!isStr(v.note) || !v.note.trim()) return null;
  const s = (x: unknown, n = 80) => (isStr(x) ? x.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const scores: GameRefScores = {};
  // 点は 0〜3 の整数（数か、"0"〜"3" の文字）だけを残す。null・空・真偽は、付けていないものとして扱う（PR #515 の ai-review の指摘）
  if (isObj(v.scores)) for (const k of Object.keys(LOOK_SCORES) as (keyof typeof LOOK_SCORES)[]) {
    const raw = (v.scores as Record<string, unknown>)[k];
    const x = typeof raw === "number" ? raw : typeof raw === "string" && /^[0-3]$/.test(raw) ? Number(raw) : NaN;
    if (Number.isInteger(x) && x >= 0 && x <= 3) scores[k] = x;
  }
  return {
    useless: false,
    title: s(v.title, 120),
    tags: { fun: parseFunPlace(v.fun), subject: s(v.subject), camera: s(v.camera), light: s(v.light), color: s(v.color), text: s(v.text), effect: s(v.effect) },
    note: s(v.note, 300),
    scores,
  };
}
const emptyTags = (): GameRefTags => ({ fun: null, subject: "", camera: "", light: "", color: "", text: "", effect: "" });

export async function tagGameRef(r: Pick<GameRef, "id" | "source" | "url" | "title">, images: { type: "image/png" | "image/jpeg"; body: Buffer }[]): Promise<GameRefTagging> {
  if (!images.length) throw new Error("見る画像がありません");
  if (!canSendImages(VIRAL_ANALYZE_MODEL)) throw new Error("画像を見られる AI（Claude）のキーがないため、タグを付けられません");
  const content: ClaudeContent = images.map((x) => ({ type: "image" as const, source: { type: "base64" as const, media_type: x.type, data: x.body.toString("base64") } }));
  return callJsonWithImages<GameRefTagging>({
    purpose: "ゲームの見本のタグ付け",
    modelId: VIRAL_ANALYZE_MODEL,
    system: `あなたはゲームのアートディレクターです。スマホで遊ぶ小さなゲームの画面を見て、ほかのゲームの見た目を作り込むときの「見本」として使えるように、短いタグと良い点と点数を付けます。
- title: 何のゲームか（20文字くらい）
- fun: 面白さの置き場。次のどれか1つ: ${Object.entries(FUN_PLACES).map(([k, d]) => `${k}（${d}）`).join(" / ")}
- subject: 題材の種類（例: 料理・スポーツ・動物・日用品・ホラー）
- camera: 画面の構図（カメラの位置・主役の大きさと置き場所。例: 正面の低い目線・主役が画面の6割）
- light: 光と質感（例: 夕方の斜めの光・強い影・写真のような質感）
- color: 色（例: 黒地に暖色・パステル）
- text: 文字の出し方（例: 太い大きな数字を上に・字幕のような一言）
- effect: 演出（例: 当たった瞬間の暗転とスロー・紙吹雪）
- note: この画面の、まねしたい良い点を1〜2文（具体的に。光・質感・構図・演出のどこが良いか。題材や遊びの中身ではなく、見た目の作り込み）
- scores: 見た目の物差し（0〜3の整数）。${Object.entries(LOOK_SCORES).map(([k, d]) => `${k}: ${d}`).join(" / ")}
ゲームの画面が映っていない（文字だけの告知・人物の写真だけ・読み込めていない画面など）ときは {"useless": true, "title": ""} だけを返す。
出力はJSONのみ: {"title":"","fun":"look","subject":"","camera":"","light":"","color":"","text":"","effect":"","note":"","scores":{"texture":0,"response":0,"scenes":0,"climax":0,"world":0,"full":0,"quiet":0}}`,
    user: `見本の候補（${r.source === "own" ? "自分たちの当たりの作品の、遊ぶ様子の動画のコマ" : r.source === "viral" ? "Xで伸びた投稿の画像" : "運営者が送った見本"}${r.title ? `。題名: ${r.title}` : ""}）の画像:`,
    images: content,
    validate: (x): x is GameRefTagging => parseGameRefTagging(x) !== null,
  }).then((x) => parseGameRefTagging(x)!);
}
