// Poly Haven（CC0・無料）から、本物の景色（HDR）と、壁・床・地面などの写真の質感を取る（12/25。docs/design-graphics-assets.md の道B）
// - 作る側（設計書・ツールのルーティン）が「要る画像」に stock: "polyhaven" で頼み、ダッシュボードが公開の API から取って素材に入れる
// - 画像AIは呼ばないので費用はかからない。入手先と権利は「Poly Haven・CC0（素材の名前）」と自動で書く
// - 取るのは一番小さい 1k（HDR は約1.6MB・質感の写真は数百KB）。素材の大きさの上限（1つ6MB・写真は2MB・合計16MB）に収めるため
// - 3Dモデルは、Poly Haven では1つのファイル（.glb）でなく、何枚にも分かれた形（glTF）なので、まだ取らない

import { TOOL_FILE_BYTES_MAX, TOOL_IMAGE_BYTES_MAX } from "../../lp-site/src/lp/content";
import { sniffAsset } from "./toolAssets";

export type StockType = "hdri" | "texture";
// 質感の写真の、地図の種類（作る側に書かせる名前 → Poly Haven のファイルの名前）
export const STOCK_MAPS = { diff: "Diffuse", nor_gl: "nor_gl", rough: "Rough", ao: "AO", arm: "arm", disp: "Displacement" } as const;
export type StockMap = keyof typeof STOCK_MAPS;
export type StockWant = { type: StockType; query: string; map: StockMap | null };

const QUERY_MAX = 80;
const API = "https://api.polyhaven.com";
// ファイルを取るのは Poly Haven の置き場だけ（API の返事に別の場所が入っていても取りに行かない）
const FILE_HOST = "https://dl.polyhaven.org/";
const TIMEOUT_MS = 30_000;
// 公開の API は、使う側の名前（User-Agent）を付けるよう求めている
const HEADERS = { "User-Agent": "ai-lab-dashboard" };
// 転送（リダイレクト）には付いていかない（決めた場所の外から取らないように。PR #545 の ai-review の指摘）
const REQ = { headers: HEADERS, redirect: "error" as const };

const isMap = (v: unknown): v is StockMap => typeof v === "string" && Object.prototype.hasOwnProperty.call(STOCK_MAPS, v);

// 「要る画像」の1件から、Poly Haven に頼む中身を読む。形が合わなければ null
export function parseStock(o: Record<string, unknown>): StockWant | null {
  if (o.stock !== "polyhaven") return null;
  const type = o.type === "hdri" || o.type === "texture" ? o.type : null;
  const query = typeof o.query === "string" ? o.query.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, QUERY_MAX) : "";
  if (!type || !query) return null;
  // 質感の写真は、どの地図かを必ず書く（色の写真のつもりで凹凸の地図を貼らないように）。景色に地図は要らない
  if (type === "texture" && !isMap(o.map)) return null;
  return { type, query, map: type === "texture" ? (o.map as StockMap) : null };
}

// 頼まれた画像の一覧に残す形（asset_wants.stock）と、その読み戻し
export const stockText = (s: StockWant): string => JSON.stringify(s);
export function stockOf(v: string | null): StockWant | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    return parseStock({ ...o, stock: "polyhaven" });
  } catch {
    return null;
  }
}
// 運営者の画面・経過に出す1行
export const stockLabel = (s: StockWant): string => `Poly Haven の${s.type === "hdri" ? "景色（HDR）" : `質感の写真（${s.map}）`}「${s.query}」`;

type AssetInfo = { name?: unknown; tags?: unknown; categories?: unknown; download_count?: unknown };
export type StockCache = Map<StockType, Record<string, AssetInfo>>;

// API の返事を読む量の上限（12/25 に測った: 一覧は 0.9〜1.1MB、1つのファイル情報は 13〜30KB。PR #545 の「あとで直す」）
const LIST_MAX = 8 * 1024 * 1024;
const FILES_MAX = 1024 * 1024;
async function getJson(url: string, fetchImpl: typeof fetch, max: number): Promise<unknown> {
  const r = await fetchImpl(url, { ...REQ, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`Poly Haven が ${r.status} を返しました`);
  const body = await readCapped(r, max);
  try { return JSON.parse(body.toString("utf8")); } catch { throw new Error("Poly Haven の返事を JSON として読めませんでした"); }
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// 素材の名前か、探す言葉から、1つ選ぶ。名前がそのまま合えばそれ。違えば、言葉の半分以上が名前・タグ・分類に入っているもののうち、
// 合う言葉が多いもの（同じ数なら、よく使われているもの）を選ぶ。よく使われていることより、頼んだ中身に近いことを先に見る（「city river at night」で、川のない夜の街を選ばないように）
export function pickStock(list: Record<string, AssetInfo>, query: string): string | null {
  const id = query.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (Object.prototype.hasOwnProperty.call(list, id)) return id;
  const want = words(query);
  if (!want.length) return null;
  const need = Math.ceil(want.length / 2);
  let best: { id: string; score: number; count: number } | null = null;
  for (const [k, a] of Object.entries(list)) {
    const hay = [k, a.name, ...(Array.isArray(a.tags) ? a.tags : []), ...(Array.isArray(a.categories) ? a.categories : [])].filter((x) => typeof x === "string").join(" ").toLowerCase();
    const have = new Set(words(hay));
    const score = want.filter((w) => have.has(w) || have.has(`${w}s`) || (w.endsWith("s") && have.has(w.slice(0, -1)))).length;
    if (score < need) continue;
    const count = typeof a.download_count === "number" ? a.download_count : 0;
    if (!best || score > best.score || (score === best.score && count > best.count)) best = { id: k, score, count };
  }
  return best?.id ?? null;
}

// 1つ取る。見つからない・形が違う・取れないときは、理由を投げる
export async function fetchStock(s: StockWant, o: { fetchImpl?: typeof fetch; cache?: StockCache } = {}): Promise<{ id: string; bytes: Buffer }> {
  const f = o.fetchImpl ?? fetch;
  let list = o.cache?.get(s.type);
  if (!list) {
    const got = await getJson(`${API}/assets?type=${s.type === "hdri" ? "hdris" : "textures"}`, f, LIST_MAX);
    if (!got || typeof got !== "object" || Array.isArray(got)) throw new Error("Poly Haven の一覧を読めませんでした");
    list = got as Record<string, AssetInfo>;
    o.cache?.set(s.type, list);
  }
  const id = pickStock(list, s.query);
  if (!id) throw new Error(`Poly Haven で「${s.query}」に合う${s.type === "hdri" ? "景色" : "質感"}が見つかりませんでした`);
  const files = (await getJson(`${API}/files/${encodeURIComponent(id)}`, f, FILES_MAX)) as Record<string, Record<string, Record<string, { url?: unknown }>>> | null;
  const url = s.type === "hdri" ? files?.hdri?.["1k"]?.hdr?.url : files?.[STOCK_MAPS[s.map ?? "diff"]]?.["1k"]?.jpg?.url;
  if (typeof url !== "string" || !url.startsWith(FILE_HOST)) throw new Error(`Poly Haven の「${id}」に 1k の${s.type === "hdri" ? " HDR が" : ` ${s.map} の写真が`}ありません`);
  const r = await f(url, { ...REQ, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`Poly Haven のファイルが ${r.status} を返しました`);
  // 素材の大きさの上限を、取る途中でも効かせる（上限を超えたら、読み切る前にやめる。PR #545 の ai-review の指摘）
  const max = s.type === "hdri" ? TOOL_FILE_BYTES_MAX : TOOL_IMAGE_BYTES_MAX;
  const bytes = await readCapped(r, max);
  // 頼んだ形か（HDR は Radiance、質感の写真は JPEG）を、入れる前に見る（別の形を、HDR として読ませないように。PR #545 の「あとで直す」）
  const want = s.type === "hdri" ? "image/vnd.radiance" : "image/jpeg";
  if (sniffAsset(bytes) !== want) throw new Error(`Poly Haven のファイルが、頼んだ形（${s.type === "hdri" ? "HDR" : "JPEG"}）ではありませんでした`);
  return { id, bytes };
}

export async function readCapped(r: Response, max: number, what = "Poly Haven のファイル"): Promise<Buffer> {
  const big = () => new Error(`${what}が大きすぎます（${max / 1024 / 1024}MB まで）`);
  if (Number(r.headers.get("content-length") ?? 0) > max) { await r.body?.cancel().catch(() => {}); throw big(); }
  if (!r.body) return Buffer.alloc(0);
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel().catch(() => {}); throw big(); }
    parts.push(value);
  }
  return Buffer.concat(parts);
}
