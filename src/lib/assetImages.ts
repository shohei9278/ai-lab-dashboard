import OpenAI, { toFile } from "openai";
import { GuardError } from "./ai";
import { db, getSettings, monthSpendUsd } from "./db";
import { gemini } from "./gemini";
import { MODELS, pickModel, type ImageModel } from "./illustration";
import { getProject, logEvent } from "./loop";
import { publishingConfigured } from "./publish";
import { addToolAsset, toolAssetBody, toolAssets } from "./toolAssets";
import { wellFormed } from "./wellFormed";
import { TOOL_ASSET_KIND_LABEL, TOOL_ASSET_NOTE_MAX, TOOL_IMAGE_NAME, type ToolAssetKind } from "../../lp-site/src/lp/content";

// 作る側が要る画像を書き、ダッシュボードが画像AIで作る（段2。12/24 に運営者が決めた。docs/design-tool-assets-2.md）
// - 設計書（API の AI もルーティンも）が「要る画像」を書くと、開発待ちができたときに頼まれた画像として残る。ツールのルーティンには、作り終えてから頼む
// - ツールのルーティンも、作る途中で足りないと分かったら頼める（1つの開発待ちで WANT_ROUTINE_MAX 枚まで）
// - 運営者は、画像AIで作った画像を、ひとこと添えて作り直させられる（その画像を元にして作る）
// - 作った画像は、素材・見本としてそのまま入る（公開は、今までどおり公開の承認で決める）
// - 費用: 1枚 約0.17ドル（gpt-image-2）。設定の「1つの案件の上限」「1日の上限」と、月の予算・緊急停止で止まる

export const WANT_DESIGN_MAX = 12;
export const WANT_ROUTINE_MAX = 8;
const PROMPT_MAX = 1500;
const HINT_MAX = 200;
export type WantSize = "square" | "portrait" | "landscape";
const SIZES: Record<WantSize, { openai: "1024x1024" | "1024x1536" | "1536x1024"; gemini: string; label: string }> = {
  square: { openai: "1024x1024", gemini: "1:1", label: "正方形" },
  portrait: { openai: "1024x1536", gemini: "2:3", label: "縦長" },
  landscape: { openai: "1536x1024", gemini: "3:2", label: "横長" },
};
export type WantImage = { name: string; kind: ToolAssetKind; use: string | null; size: WantSize; transparent: boolean; prompt: string; base: string | null };

// 設計書に書かせる「要る画像」の決まり（devDesignPrompt の出力の形に足す。じっくり案件のツールだけ）
export const WANT_IMAGES_RULE = `
images（要る画像。なければ空の配列）: 写真のような質感・キャラクター・入れる物の絵など、コードで描くと見劣りするものに、画像AIで作る画像を頼める（${WANT_DESIGN_MAX}枚まで。1枚 約25円かかるので、売りの瞬間と画面の見た目に効くものだけ）。ダッシュボードが作ってからツールを作る側に渡す
- name: 英小文字で始まる英小文字・数字・_ の24文字まで（ツールでは window.labAssets.images.name で読む。下の「人が用意したもの」に同じ名前があれば、それを作り直す）
- kind: "asset"（ツールの中で使う素材。公開する）か "ref"（見た目の目標にする見本。公開しない・画面に貼らない）
- use: 使い道を1行（例: 背景にそのまま使う・おじいちゃんの手の驚いた形）
- size: "square" / "portrait"（縦長 2:3）/ "landscape"（横長 3:2）
- transparent: 背景を透明にするか（重ねて動かす部品・キャラクターは true）
- prompt: 画像AIへの指示（英語。1枚に1つの主役。構図・目線・光・質感・画風をはっきり書く。画像どうしで光と画風をそろえる）
- base: 元にする画像の name（表情違い・同じ物の別の状態など、そろえたいとき。同じ設計書で先に書いた画像か、人が用意した画像。なければ空の文字）
実在の人物・既存の作品のキャラクター・ロゴ・商品名は描かせない。画像の中に文字を入れさせない`;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");

// 「要る画像」を読む。形の合わないものは外す（設計書そのものは断らない）。名前の重なり・上限を超えた分も外す
export function parseWantImages(v: unknown, max = WANT_DESIGN_MAX): WantImage[] {
  if (!Array.isArray(v)) return [];
  const out: WantImage[] = [];
  for (const x of v) {
    if (out.length >= max) break;
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const name = str(o.name, 24);
    const prompt = str(o.prompt, PROMPT_MAX);
    if (!TOOL_IMAGE_NAME.test(name) || !prompt || out.some((w) => w.name === name)) continue;
    const base = str(o.base, 24);
    out.push({
      name,
      kind: o.kind === "ref" ? "ref" : "asset",
      use: str(o.use, TOOL_ASSET_NOTE_MAX) || null,
      size: o.size === "portrait" || o.size === "landscape" ? o.size : "square",
      transparent: o.transparent === true,
      prompt,
      base: TOOL_IMAGE_NAME.test(base) && base !== name ? base : null,
    });
  }
  return out;
}

// 頼まれた画像として残す（開発待ちと結び付ける。運営者の作り直しは null）
export function queueWants(projectId: number, approvalId: number | null, wants: WantImage[], source: "design" | "routine" | "redo"): number {
  const ins = db().prepare("INSERT INTO asset_wants (project_id, approval_id, source, name, kind, use, size, transparent, prompt, base) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const w of wants) ins.run(projectId, approvalId, source, w.name, w.kind, w.use, w.size, w.transparent ? 1 : 0, w.prompt, w.base);
  if (wants.length) logEvent(projectId, source === "redo" ? "human" : "ai", "asset-want", `画像AIで作る画像を頼みました（${source === "design" ? "設計書" : source === "routine" ? "ツールを作るルーティン" : "運営者の作り直し"}）: ${wants.map((w) => `${w.name}（${TOOL_ASSET_KIND_LABEL[w.kind]}）`).join("・")}`);
  return wants.length;
}

// ツールのルーティンが、作る途中で足りない画像を頼む（1つの開発待ちで WANT_ROUTINE_MAX 枚まで）。頼めた画像を返す。1枚も頼めなければ理由を投げる
export function routineWants(projectId: number, approvalId: number, raw: unknown): WantImage[] {
  const used = (db().prepare("SELECT COUNT(*) AS n FROM asset_wants WHERE approval_id = ? AND source = 'routine'").get(approvalId) as { n: number }).n;
  const left = WANT_ROUTINE_MAX - used;
  if (left <= 0) throw new Error(`この開発待ちで頼める画像は${WANT_ROUTINE_MAX}枚までです（もう頼み終えています）`);
  const wants = parseWantImages(raw, left);
  if (!wants.length) throw new Error("want_images は、name（英小文字で始まる24文字まで）と prompt のある画像の配列で送ってください");
  queueWants(projectId, approvalId, wants, "routine");
  return wants;
}

// 開発待ちの、頼んだ画像の様子（ルーティンが ?file=status で待つ）
export function approvalWants(approvalId: number): { name: string; status: string; error: string | null }[] {
  return db().prepare("SELECT name, status, error FROM asset_wants WHERE approval_id = ? ORDER BY id").all(approvalId) as { name: string; status: string; error: string | null }[];
}

// 作っている途中で止まった（30分たっても working のまま）ものは、作る前に戻す
const STALE_SQL = "(status = 'waiting' OR (status = 'working' AND claimed_at < datetime('now', '-30 minutes')))";
// その開発待ちに、まだ作り終わっていない画像があるか（ルーティンに頼むのを待つ）
export function wantsWaiting(approvalId: number): boolean {
  return !!db().prepare("SELECT 1 FROM asset_wants WHERE approval_id = ? AND status IN ('waiting', 'working') LIMIT 1").get(approvalId);
}

// 運営者の画面に出す、頼まれた画像の様子（新しい順に10件）
export type WantView = { id: number; name: string; kind: ToolAssetKind; status: string; error: string | null; at: string };
export function wantViews(projectId: number): WantView[] {
  return db().prepare("SELECT id, name, kind, status, error, at FROM asset_wants WHERE project_id = ? ORDER BY id DESC LIMIT 10").all(projectId) as WantView[];
}

// 運営者が、画像AIで作った画像を、ひとこと添えて作り直させる（その画像を元にして作る）
export function redoAsset(projectId: number, name: string, hint: unknown): number {
  const a = toolAssets(projectId).find((x) => x.name === name);
  if (!a) throw new Error(`画像「${name}」が見つかりません`);
  if (a.source !== "ai" || !a.prompt) throw new Error("作り直せるのは、画像AIで作った画像だけです");
  const h = str(hint, HINT_MAX);
  if (!h) throw new Error("どう直すかを、ひとこと書いてください");
  if (db().prepare(`SELECT 1 FROM asset_wants WHERE project_id = ? AND name = ? AND ${STALE_SQL}`).get(projectId, name)) throw new Error("この画像は、いま作っています");
  const size = (db().prepare("SELECT size, transparent FROM asset_wants WHERE project_id = ? AND name = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(projectId, name) as { size: WantSize; transparent: number } | undefined);
  return queueWants(projectId, null, [{ name, kind: a.kind, use: a.note, size: size?.size ?? "square", transparent: !!size?.transparent, prompt: `${a.prompt}\nRevision requested by the operator (keep everything else): ${h}`, base: name }], "redo");
}

// 画像AIに送る文（決まりを足す）
export function wantPrompt(w: Pick<WantImage, "prompt" | "transparent">, hasBase: boolean): string {
  return [
    w.prompt,
    hasBase ? "Use the attached image as the base: keep its subject identity, style, lighting and composition unless the instruction above says otherwise." : "",
    w.transparent ? "Isolated subject on a fully transparent background. No floor, no backdrop, no drop shadow box." : "",
    "Strictly no real people, no existing characters from games/anime/films, no logos, no brand names, no text, no letters, no numbers, no watermarks.",
  ].filter(Boolean).join("\n");
}

export type Draw = (o: { model: ImageModel; prompt: string; size: WantSize; transparent: boolean; base: { type: string; body: Buffer } | null }) => Promise<{ bytes: Buffer; type: string }>;

// 画像AIを呼ぶ（OpenAI は元の画像があれば images.edit、なければ images.generate。透明の背景は WebP で頼む）
const drawImage: Draw = async ({ model, prompt, size, transparent, base }) => {
  const text = wellFormed(prompt, { purpose: "ツールの画像" });
  if (MODELS[model].provider === "openai") {
    const common = { model, prompt: text, size: SIZES[size].openai, quality: "high" as const, n: 1, output_format: transparent ? ("webp" as const) : ("jpeg" as const), output_compression: 85, ...(transparent ? { background: "transparent" as const } : {}) };
    const r = base
      ? await new OpenAI().images.edit({ ...common, image: await toFile(base.body, `base.${base.type.split("/")[1] ?? "png"}`, { type: base.type }) })
      : await new OpenAI().images.generate(common);
    const b64 = r.data?.[0]?.b64_json;
    if (!b64) throw new Error("画像が返ってきませんでした");
    return { bytes: Buffer.from(b64, "base64"), type: transparent ? "image/webp" : "image/jpeg" };
  }
  const r = await gemini().models.generateContent({
    model,
    contents: base ? [{ role: "user", parts: [{ inlineData: { mimeType: base.type, data: base.body.toString("base64") } }, { text }] }] : text,
    config: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: SIZES[size].gemini } },
  });
  const part = r.candidates?.[0]?.content?.parts?.find((x) => x.inlineData?.data);
  if (!part?.inlineData?.data) throw new Error("画像が返ってきませんでした");
  return { bytes: Buffer.from(part.inlineData.data, "base64"), type: part.inlineData.mimeType ?? "image/png" };
};

type WantRow = { id: number; project_id: number; approval_id: number | null; source: string; name: string; kind: ToolAssetKind; use: string | null; size: WantSize; transparent: number; prompt: string; base: string | null };
const PURPOSE = "ツールの画像";
const finish = (id: number, status: "done" | "failed" | "skipped", error: string | null) =>
  db().prepare("UPDATE asset_wants SET status = ?, error = ?, done_at = datetime('now') WHERE id = ?").run(status, error, id);

// 頼まれた画像を、古い順に作る（見回りと、頼まれたすぐあとに呼ぶ）。作った数を返す
// - 設定でオフ・案件の上限・1日の上限・キーや置き場がない: 作らずに skipped にする（ルーティンを待たせ続けないように）
// - 緊急停止・月の予算の上限: そのまま待つ（止めたのを解けば作る）
export async function generateWantedAssets(o: { draw?: Draw; max?: number; only?: number } = {}): Promise<number> {
  const s = getSettings();
  if (s.killSwitch) return 0;
  const rows = db().prepare(`SELECT * FROM asset_wants WHERE ${STALE_SQL}${o.only ? " AND id = ?" : ""} ORDER BY id LIMIT ?`).all(...(o.only ? [o.only] : []), o.max ?? 6) as WantRow[];
  let made = 0;
  for (const w of rows) {
    // 先に「作っている」を記録できたものだけ作る（見回りと、頼まれたすぐあとの呼び出しが重なっても、2回作らない）
    if (!db().prepare(`UPDATE asset_wants SET status = 'working', claimed_at = datetime('now') WHERE id = ? AND ${STALE_SQL}`).run(w.id).changes) continue;
    const label = `${TOOL_ASSET_KIND_LABEL[w.kind]}「${w.name}」`;
    const skip = (why: string) => { finish(w.id, "skipped", why); logEvent(w.project_id, "system", "asset-want", `画像AIで${label}を作りませんでした: ${why}`); };
    const p = getProject(w.project_id);
    if (!p) { finish(w.id, "skipped", "案件がありません"); continue; }
    const model = pickModel();
    if (!getSettings().assetImagesAuto) { skip("設定の「要る画像を自動で作る」がオフです"); continue; }
    if (!model) { skip("画像を描けるAIのキーがありません"); continue; }
    if (w.kind === "asset" && !publishingConfigured()) { skip("素材を置く場所（Supabase）の設定がありません"); continue; }
    const perProject = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ? AND purpose = ?").get(w.project_id, PURPOSE) as { n: number }).n;
    if (perProject >= s.assetImagesPerProject) { skip(`1つの案件で作る上限（${s.assetImagesPerProject}枚）に達しました`); continue; }
    const perDay = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE purpose = ? AND at >= datetime('now', '-1 day')").get(PURPOSE) as { n: number }).n;
    if (perDay >= s.assetImagesPerDay) { skip(`1日に作る上限（${s.assetImagesPerDay}枚）に達しました`); continue; }
    if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) {
      db().prepare("UPDATE asset_wants SET status = 'waiting', claimed_at = NULL WHERE id = ?").run(w.id);
      throw new GuardError("今月のAI予算の上限に達しています");
    }
    const base = w.base ? await toolAssetBody(w.project_id, w.base).catch(() => null) : null;
    let error: string | null = null;
    try {
      const img = await (o.draw ?? drawImage)({ model, prompt: wantPrompt({ prompt: w.prompt, transparent: !!w.transparent }, !!base), size: w.size, transparent: !!w.transparent, base });
      await addToolAsset(w.project_id, w.name, img.bytes.toString("base64"), { kind: w.kind, note: w.use, source: "ai", prompt: w.prompt });
      finish(w.id, "done", null);
      made++;
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      finish(w.id, "failed", error);
      logEvent(w.project_id, "system", "asset-want", `画像AIで${label}を作れませんでした: ${error}`);
    } finally {
      // 失敗しても請求されることがあるので、目安の費用で記録する（数の上限も、この記録で数える）
      db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, 0, 0, ?, ?)")
        .run(w.project_id, PURPOSE, model, error ? 0 : MODELS[model].costUsd, error);
    }
  }
  return made;
}
