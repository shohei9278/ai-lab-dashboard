// 物の3Dモデル（.glb）を、Tripo（有料の API）で作る（12/26 に運営者が決めた。docs/design-tool-assets-model3d.md）
// - 作る側（設計書・ツールのルーティン）が「要る画像」に model3d: true で頼み、ダッシュボードが Tripo の「文から3D」で作って素材に入れる
// - 作ったあと、いつも変換（GLTF・テクスチャ 1024・JPEG）を通す。生成のままだと 5〜6MB で、素材の上限（1つ6MB）ぎりぎりのため（12/26 の試しで 5.67MB → 1.30MB）
// - 1体 約0.5ドル（生成 0.40 + 変換 0.10）。失敗・取り消しは Tripo 側で引かれない
// - Tripo で作り終わるまで 1〜2分かかる。1回の見回りでは少し待ち、終わらなければ頼んだ番号を残して、次の見回りで続きを見る（作り直して二重に払わないように）
// - 人（骨と動き）は、12/26 に「必要になるまで待つ」と決め、12/30 に #130（一人称で剣士と戦う）で要るとなって足した。rig: true の人型だけ、
//   生成のあと Tripo の自動の骨入れ（二足）を通してから変換する（12/30 の試しで、変換のあとも骨が残り 5.4MB → 1.7MB）
//   骨の名前は Mixamo と同じ形（mixamorig:Hips など65本。spec: "mixamo"）にする。人の動きを録った動き（Mixamo など）を、そのまま当てられるように
//   （12/30。scripts/fbx-to-glb.mts で動きの GLB にして素材に入れる。docs/design-tool-assets-motion-sound.md）
//   1体 約0.75ドル（生成 0.40 + 骨入れ 0.25 + 変換 0.10）。動物（四足など）は、今はまだ頼まない

import { TOOL_FILE_BYTES_MAX } from "../../lp-site/src/lp/content";
import { db, getSettings, monthSpendUsd } from "./db";
import { getProject, logEvent } from "./loop";
import { publishingConfigured } from "./publish";
import { readCapped } from "./stockAssets";
import { AssetGuardError, addToolAsset, assetVersionId, sniffAsset } from "./toolAssets";
import { putOnShelf } from "./assetShelf";

const API = "https://openapi.tripo3d.ai/v3";
// GLB を取るのは Tripo の置き場だけ（返事に別の場所が入っていても取りに行かない）
const FILE_HOST = "openapi-dl.data.tripo3d.com";
// Tripo の文書の、動きを当てた結果の例は cdn.tripo3d.ai を指している（1/2 に読んだ。本番でどちらが返るかは、まだ確かめていない）。どちらも Tripo の置き場なので取ってよい
const FILE_HOSTS = new Set([FILE_HOST, "cdn.tripo3d.ai"]);
export const MODEL3D_MODEL = "v3.5-20261108";
// ai_calls に残す名前（費用の一覧に「Tripo（3Dモデル）」と出す。models.ts の modelInfo）
export const MODEL3D_CALL_ID = "tripo-3d";
export const MODEL3D_GEN_USD = 0.4;
export const MODEL3D_CONV_USD = 0.1;
export const MODEL3D_USD = MODEL3D_GEN_USD + MODEL3D_CONV_USD;
// 骨入れ（人型。Tripo の自動の骨入れ。人型に勧められている版）
export const MODEL3D_RIG_USD = 0.25;
export const MODEL3D_RIG_MODEL = "v3.0-20260909";
// 頼んだときに数える額（骨入れを頼む人型は、骨入れの分も足す。途中で止めたら、実際に頼んだ分に直す）
export const model3dUsd = (j: Pick<Model3dJob, "rig" | "motion">): number => (j.motion ? MOTION_USD : MODEL3D_USD + (j.rig ? MODEL3D_RIG_USD : 0));
// 人の動き（Tripo の用意された動きを、骨入れした体に当てる。1本 0.10ドル。1/2。docs/design-asset-shelf.md）
// 数の上限と費用の記録は、物の3Dモデルと分ける（人型1体に動きを何本も当てるので、3Dモデルの上限を食わないように）
export const MOTION_USD = 0.1;
export const MOTION_PURPOSE = "ツールの動き";
export const MOTION_PER_PROJECT = 10;
export const motionCredit = (preset: string) => `Tripo AI の用意された動き（${preset}）`;
export const MODEL3D_PURPOSE = "ツールの3Dモデル";
// Tripo の文は 1024 文字まで。決まりの文を後ろに足すので、頼む側の文は短めに切る
export const MODEL3D_PROMPT_MAX = 800;
const TIMEOUT_MS = 30_000;
// 1回の見回りで、1つの3Dモデルを待つ長さ（終わらなければ次の見回りで続きを見る）
export const MODEL3D_WAIT_MS = 4 * 60_000;
const POLL_MS = 5_000;
// 頼んでからこの時間たっても終わらなければ、できなかったとする（ルーティンを待たせ続けないように）
export const MODEL3D_GIVE_UP_MS = 30 * 60_000;
// 1回の見回りで扱う3Dモデルの数（待つ間、ほかの画像を作るのが後ろにずれるため）
export const MODEL3D_PER_RUN = 3;
export const MODEL3D_CREDIT = "Tripo AI で作成した3Dモデル";
// 混み合いで頼めなかったとき、頼み直す回数の上限（見回りは5分ごとなので、30分ほど）
export const MODEL3D_CREATE_TRIES = 6;
const SIZE_CM_MAX = 1000;

// 頼まれた3Dモデルの、今の様子（asset_wants.model3d に JSON で残す）
// gen: 生成を頼んだ番号 / conv: 変換を頼んだ番号 / call: 費用の記録（ai_calls）の番号 / at: 生成を頼んだ日時
// tries: 混み合い（429・5xx）で頼めなかった回数（次の見回りで頼み直す。MODEL3D_CREATE_TRIES 回で諦める）
// convAt: 変換を頼んだ日時（30分を過ぎてから変換を頼んだときも、変換を待てるように、打ち切りは最後に頼んだときから数える）
// rig: 人型で、骨入れを通す / rigTask: 骨入れを頼んだ番号 / rigAt: 骨入れを頼んだ日時（打ち切りは、これも最後に頼んだときとして数える）
// motion: 人の動き（preset: Tripo の用意された動きの名前 / rigTask: 当てる体の骨入れの番号）。gen に、動きを当てる作業の番号が入る。骨入れ・変換はしない
export type Model3dJob = { sizeCm: number | null; gen?: string; conv?: string; call?: number; at?: string; convAt?: string; tries?: number; rig?: true; rigTask?: string; rigAt?: string; motion?: { preset: string; rigTask: string } };

// 「要る画像」の1件から、3Dモデルの頼みを読む。model3d: true でなければ null
export function parseModel3d(o: Record<string, unknown>): Model3dJob | null {
  if (o.model3d !== true) return null;
  const n = o.size_cm;
  const sizeCm = typeof n === "number" && Number.isFinite(n) && n > 0 && n <= SIZE_CM_MAX ? Math.round(n * 10) / 10 : null;
  return o.rig === true ? { sizeCm, rig: true } : { sizeCm };
}

export const model3dText = (j: Model3dJob): string => JSON.stringify(j);
const optStr = (v: unknown) => (typeof v === "string" && v ? v : undefined);
export function model3dOf(v: string | null): Model3dJob | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    if (!o || typeof o !== "object") return null;
    const sizeCm = typeof o.sizeCm === "number" && Number.isFinite(o.sizeCm) ? o.sizeCm : null;
    const call = typeof o.call === "number" && Number.isInteger(o.call) ? o.call : undefined;
    const tries = typeof o.tries === "number" && Number.isInteger(o.tries) && o.tries > 0 ? o.tries : undefined;
    return { sizeCm, gen: optStr(o.gen), conv: optStr(o.conv), call, at: optStr(o.at), ...(optStr(o.convAt) ? { convAt: optStr(o.convAt) } : {}), ...(tries ? { tries } : {}),
      ...(o.rig === true ? { rig: true as const } : {}), ...(optStr(o.rigTask) ? { rigTask: optStr(o.rigTask) } : {}), ...(optStr(o.rigAt) ? { rigAt: optStr(o.rigAt) } : {}), ...motionOfJob(o.motion) };
  } catch {
    return null;
  }
}

function motionOfJob(v: unknown): { motion?: { preset: string; rigTask: string } } {
  if (!v || typeof v !== "object") return {};
  const m = v as Record<string, unknown>;
  return typeof m.preset === "string" && /^preset:[a-z_]+$/.test(m.preset) && typeof m.rigTask === "string" && m.rigTask ? { motion: { preset: m.preset, rigTask: m.rigTask } } : {};
}

export const tripoConfigured = (): boolean => !!process.env.TRIPO_API_KEY;

// Tripo に送る文（決まりを足す）。1つの物だけ・地面や背景なし・文字なし
// 人型（骨入れを通す）は、骨を入れやすい T ポーズの全身1人・手に何も持たない（武器や小物はツールの中で手の骨に付ける）
// Tripo の文の上限（1024 文字）から決まりの文の長さを引いた分まで、頼む側の文を切る（人型の決まりの文は長いので、800 文字では上限を超える。PR の手元のレビューの指摘）
const TRIPO_PROMPT_LIMIT = 1024;
const OBJECT_RULE = ". A single standalone object, complete and closed shape, no ground plane, no background scenery, no text, no letters, no logos, no brand names.";
const RIG_RULE = ". A single full-body humanoid character standing in a T-pose with both arms stretched straight out to the sides and legs slightly apart, holding nothing in the hands, no ground plane, no background scenery, no text, no letters, no logos.";
export function model3dPrompt(p: string, rig = false): string {
  const rule = rig ? RIG_RULE : OBJECT_RULE;
  return `${p.slice(0, Math.min(MODEL3D_PROMPT_MAX, TRIPO_PROMPT_LIMIT - rule.length))}${rule}`;
}
const NEGATIVE = "multiple objects, ground plane, floor, background, text, letters, logo, watermark, broken mesh, low quality";
const NEGATIVE_RIG = "multiple characters, weapon, sword, held object, ground plane, floor, background, text, letters, logo, watermark, broken mesh, low quality";

// 一時的なつまずき（つながらない・Tripo 側の 5xx・混み合い）。次の見回りで、同じ番号の様子を見直す
// unsure: 返事を受け取れなかった（頼んだときなら、Tripo が受け付けたかが分からない）。429・5xx は受け付けていないと分かる
export class TripoTransient extends Error {
  constructor(message: string, readonly unsure = false) { super(message); }
}

// 本文を読んでいる途中で切れた・時間切れのときも、一時的なつまずきにする（大きすぎるのは、つまずきでなく断る）
async function readBody(r: Response, max: number, what: string, unsure: boolean): Promise<Buffer> {
  try {
    return await readCapped(r, max, what);
  } catch (e) {
    if (e instanceof Error && /大きすぎます/.test(e.message)) throw e;
    throw new TripoTransient(`${what}を読んでいる途中で切れました（${e instanceof Error ? e.message : String(e)}）`.slice(0, 200), unsure);
  }
}

async function tripoCall(f: typeof fetch, path: string, body?: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<Record<string, unknown>> {
  const key = process.env.TRIPO_API_KEY;
  if (!key) throw new Error("Tripo のキー（TRIPO_API_KEY）がありません");
  let r: Response;
  try {
    r = await f(`${API}${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new TripoTransient(`Tripo につながりませんでした（${e instanceof Error ? e.message : String(e)}）`.slice(0, 200), true);
  }
  // 429 は受け付けていないと分かる。頼んだときの 5xx は、Tripo が受け付けたあとに途中で返ったこともありうるので、受け付けたかが分からないとする（頼み直して二重に払わない。PR #560 の ai-review の指摘）
  if (r.status >= 500 || r.status === 429) { await r.body?.cancel().catch(() => {}); throw new TripoTransient(`Tripo が ${r.status} を返しました`, !!body && r.status !== 429); }
  const text = (await readBody(r, 1024 * 1024, "Tripo の返事", !!body)).toString("utf8");
  type Reply = { code?: unknown; message?: unknown; data?: unknown };
  const j = ((): Reply | null => { try { const v: unknown = JSON.parse(text); return v && typeof v === "object" ? (v as Reply) : null; } catch { return null; } })();
  // 成功（200）の返事なのに、Tripo の返事の形（数の code）になっていない（読めない・{}・[] など）ときは、状態が分からないので一時的なつまずきにする
  // 様子の問い合わせ（GET）なら、番号を残して聞き直す。頼んだとき（POST）は、受け付けたかが分からないので頼み直さない（unsure）。Tripo がはっきり断った返事（code が 0 以外の数）とは分ける（PR #560 の「あとで直す」と PR #563 の ai-review の指摘）
  if (r.ok && (!j || Array.isArray(j) || typeof j.code !== "number")) throw new TripoTransient(`Tripo の返事の形が分かりませんでした（${r.status}）`, !!body);
  if (!r.ok || !j || j.code !== 0) {
    const msg = j && typeof j.message === "string" ? `: ${j.message.slice(0, 120)}` : "";
    throw new Error(`Tripo が断りました（${r.status}${j && j.code !== undefined ? `・${String(j.code)}` : ""}${msg}）`);
  }
  return j.data && typeof j.data === "object" ? (j.data as Record<string, unknown>) : {};
}

const taskIdOf = (d: Record<string, unknown>) => {
  if (typeof d.task_id !== "string" || !d.task_id) throw new Error("Tripo から頼んだ番号が返ってきませんでした");
  return d.task_id;
};

// 文から3Dを頼む（H3.5・PBR・面の数はスマホで軽く回せる3万まで。圧縮（meshopt）は付けない: 枠の中で読めないため）
export async function tripoGenerate(f: typeof fetch, prompt: string, rig = false): Promise<string> {
  return taskIdOf(await tripoCall(f, "/generation/text-to-model", {
    prompt: model3dPrompt(prompt, rig), negative_prompt: rig ? NEGATIVE_RIG : NEGATIVE, model: MODEL3D_MODEL, texture: true, pbr: true, texture_quality: "standard", face_limit: 30000,
  }));
}

// 人型の骨入れを頼む（二足。骨の名前は Mixamo と同じ形。出力は骨の入った GLB。変換に、この番号を渡す）
export async function tripoRig(f: typeof fetch, genTaskId: string): Promise<string> {
  return taskIdOf(await tripoCall(f, "/animations/rig", { input: genTaskId, model: MODEL3D_RIG_MODEL, rig_type: "biped", spec: "mixamo", out_format: "glb" }));
}

// 用意された動きを、骨入れした体に当てる（骨入れの作業の番号だけを入力にとる。形なしの動きだけの GLB で受け取る。その場で動く形にはしない）
export async function tripoRetarget(f: typeof fetch, rigTaskId: string, preset: string): Promise<string> {
  return taskIdOf(await tripoCall(f, "/animations/retarget", { input: rigTaskId, animation: preset, out_format: "glb", export_with_geometry: false }));
}

// 小さくする変換（1つの .glb・テクスチャ 1024 の JPEG を中に埋め込む・拡張なし）。人型は、骨入れの番号を渡す（骨は残る）
export async function tripoConvert(f: typeof fetch, taskId: string): Promise<string> {
  return taskIdOf(await tripoCall(f, "/models/convert", { input: taskId, format: "GLTF", texture_size: 1024, texture_format: "JPEG" }));
}

// 終わった様子のうち、Tripo 側で引かれないもの（公式の文書: 失敗・取り消しは引かれない）。それ以外の終わり（banned・expired）は、引かれたものとして額を残す
export const TRIPO_FREE_END = new Set(["failed", "cancelled"]);
export const TRIPO_RUNNING = new Set(["queued", "running"]);
export const TRIPO_PAID_END = new Set(["banned", "expired"]);
export async function tripoTask(f: typeof fetch, id: string, timeoutMs = TIMEOUT_MS): Promise<{ status: string; modelUrl: string | null }> {
  const d = await tripoCall(f, `/tasks/${encodeURIComponent(id)}`, undefined, timeoutMs);
  const out = d.output && typeof d.output === "object" ? (d.output as Record<string, unknown>) : {};
  return { status: typeof d.status === "string" ? d.status : "unknown", modelUrl: typeof out.model_url === "string" ? out.model_url : null };
}

// GLB を取る（Tripo の置き場からだけ。転送には付いていかない・上限を超えたら読み切る前にやめる）
export async function tripoDownload(f: typeof fetch, url: string, timeoutMs = 60_000): Promise<Buffer> {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error("Tripo の返した GLB の場所を読めませんでした"); }
  if (u.protocol !== "https:" || !FILE_HOSTS.has(u.hostname)) throw new Error(`Tripo の返した GLB が、決めた置き場（${[...FILE_HOSTS].join("・")}）にありません`);
  let r: Response;
  try {
    r = await f(u.toString(), { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new TripoTransient(`Tripo の置き場につながりませんでした（${e instanceof Error ? e.message : String(e)}）`.slice(0, 200));
  }
  // 期限付きの場所なので、取れないときは次の見回りで、もう一度様子を見て新しい場所から取る
  if (!r.ok) { await r.body?.cancel().catch(() => {}); throw new TripoTransient(`Tripo の置き場が ${r.status} を返しました`); }
  const bytes = await readBody(r, TOOL_FILE_BYTES_MAX, "Tripo の3Dモデル", false);
  if (sniffAsset(bytes) !== "model/gltf-binary") throw new Error("Tripo から取ったファイルが、GLB ではありませんでした");
  return bytes;
}

type Row = { id: number; project_id: number; approval_id: number | null; name: string; use: string | null; prompt: string; model3d: string | null };
// until: 1回の見回りで3Dモデルを待つ締め切り（見回りで1つ決めて、全部の3Dモデルで分け合う。PR #560 の ai-review の指摘）
// take: Tripo を呼ぶ前に、見回りの枠（MODEL3D_PER_RUN 体）を1つ取る。取れた枠の番号（1から）か、空きがなければ 0 を返す
// （予算待ち・終わった開発待ちなど、Tripo を呼ばずに済むものは枠を使わない。先頭の予算待ちが、後ろの頼みをふさがないように。PR #560 の ai-review の指摘）
// taken: その見回りで、もう取った枠の数（締め切りを、枠を取る前に見るため）
export type Model3dOpts = { open: () => boolean; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; waitMs?: number; until?: number; take?: () => number; taken?: () => number; now?: () => number };
export type Model3dStep = "done" | "wait" | "end";

// 1つの3Dモデルを進める（頼む・様子を見る・変換を頼む・取って素材に入れる）。
// done = 素材に入れた / wait = まだ途中（作る前に戻した。次の見回りで続きを見る）/ end = 作らなかった・作れなかった（記録はここで残す）
export async function stepModel3d(w: Row, c: Model3dOpts): Promise<Model3dStep> {
  const f = c.fetchImpl ?? fetch;
  const now = c.now ?? Date.now;
  const sleep = c.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const label = `${w.model3d && model3dOf(w.model3d)?.motion ? "動き" : "3Dモデル"}「${w.name}」`;
  const finish = (status: "done" | "failed" | "skipped", error: string | null) =>
    db().prepare("UPDATE asset_wants SET status = ?, error = ?, done_at = datetime('now'), model3d = ? WHERE id = ?").run(status, error, job ? model3dText(job) : w.model3d, w.id);
  const fail = (status: "skipped" | "failed", why: string): Model3dStep => {
    finish(status, why);
    logEvent(w.project_id, "system", "asset-want", `Tripo で${label}を${status === "skipped" ? "作りませんでした" : "作れませんでした"}: ${why}`);
    return "end";
  };
  const job = model3dOf(w.model3d);
  if (!job) return fail("failed", "頼んだ中身（model3d）を読めませんでした");
  const purpose = job.motion ? MOTION_PURPOSE : MODEL3D_PURPOSE;
  const save = () => db().prepare("UPDATE asset_wants SET model3d = ? WHERE id = ?").run(model3dText(job), w.id);
  const back = (): Model3dStep => { db().prepare("UPDATE asset_wants SET status = 'waiting', claimed_at = NULL, model3d = ? WHERE id = ?").run(model3dText(job), w.id); return "wait"; };
  // 実際にかかった額に直す（生成が失敗した・変換の前で止めた）
  // 足し引きの端数（0.65000000000000002 など）を残さない
  const setCost = (usd: number) => { if (job.call) db().prepare("UPDATE ai_calls SET cost_usd = ? WHERE id = ?").run(Math.round(usd * 100) / 100, job.call); };
  // ここまでに頼んだ分（生成・骨入れ・変換）の額。最後の段が引かれない終わり方なら、その段を除く
  // 動きは1段だけ（当てる作業）
  const spent = (): number => (job.motion ? MOTION_USD : MODEL3D_GEN_USD + (job.rigTask ? MODEL3D_RIG_USD : 0) + (job.conv ? MODEL3D_CONV_USD : 0));
  const lastStageUsd = (): number => (job.motion ? MOTION_USD : job.conv ? MODEL3D_CONV_USD : job.rigTask ? MODEL3D_RIG_USD : MODEL3D_GEN_USD);
  const stageName = (): string => (job.motion ? "動き" : job.conv ? "変換" : job.rigTask ? "骨入れ" : "生成");
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

  const deadline = c.until ?? now() + (c.waitMs ?? MODEL3D_WAIT_MS);
  let slot = 0;
  if (!job.gen) {
    // まだ頼んでいない: 設定・キー・置き場・上限・予算を見てから頼む
    const s = getSettings();
    if (!s.assetImagesAuto) return fail("skipped", "設定の「要る画像を自動で作る」がオフです");
    if (!tripoConfigured()) return fail("skipped", "Tripo のキー（TRIPO_API_KEY）がありません");
    if (!publishingConfigured()) return fail("skipped", "素材を置く場所（Supabase）の設定がありません");
    if (!getProject(w.project_id)) return fail("skipped", "案件がありません");
    // 数は、引かれた分だけ数える（Tripo で失敗・取り消しになったものは、引かれないので数えない）
    const perProject = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ? AND purpose = ? AND cost_usd > 0").get(w.project_id, purpose) as { n: number }).n;
    const projectMax = job.motion ? MOTION_PER_PROJECT : s.model3dPerProject;
    if (perProject >= projectMax) return fail("skipped", `1つの案件で作る${job.motion ? "動き" : "3Dモデル"}の上限（${projectMax}${job.motion ? "本" : "体"}）に達しました`);
    const perDay = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE purpose = ? AND cost_usd > 0 AND at >= datetime('now', '-1 day')").get(purpose) as { n: number }).n;
    if (perDay >= s.model3dPerDay) return fail("skipped", `1日に作る${job.motion ? "動き" : "3Dモデル"}の上限（${s.model3dPerDay}${job.motion ? "本" : "体"}）に達しました`);
    // 開発待ちが終わったものは、予算や締め切りで待たせずに終える（PR #560 の ai-review の指摘）
    if (!c.open()) return fail("skipped", "開発待ちが終わりました");
    // 予算: 1体分を足しても月の上限に収まるときだけ頼む。収まらなければ、作る前に戻して待つ（画像と同じ）
    if ((monthSpendUsd() + model3dUsd(job)) * s.usdJpy > s.monthlyBudgetJpy) return back();
    // この見回りで3Dモデルを待つ締め切りの残りが、頼む通信を待ち切る分（30秒）もなければ、新しく頼まずに次の見回りへ回す（前の3Dモデルが使い切ったとき。PR #560 の ai-review の指摘）
    // 頼む通信の待ち時間は、残りに合わせて短くしない（途中で切ると、受け付けたかが分からなくなり、二重に払うか費用に数え損ねるため）
    // その見回りで最初の3Dモデルは、締め切りを決めたばかりなので、いつも頼む
    // 枠を取る前に締め切りを見る（頼まずに戻すものが、後ろの3Dモデルの枠をふさがないように。PR #560 の「あとで直す」）
    if ((c.taken?.() ?? 0) > 0 && now() + TIMEOUT_MS > deadline) return back();
    slot = c.take ? c.take() : 1;
    if (!slot) return back();
    try {
      job.gen = job.motion ? await tripoRetarget(f, job.motion.rigTask, job.motion.preset) : await tripoGenerate(f, w.prompt, !!job.rig);
    } catch (e) {
      // 混み合い（429・5xx）で受け付けられなかったときは、次の見回りで頼み直す（何回か続いたら諦める）
      if (e instanceof TripoTransient && !e.unsure && (job.tries ?? 0) + 1 < MODEL3D_CREATE_TRIES) { job.tries = (job.tries ?? 0) + 1; return back(); }
      // 断られた（引かれていない）・受け付けたかが分からない: 費用には記録しない（分からない分は、PR #560 の「あとで直す」）
      return fail("failed", msg(e));
    }
    // 頼んだ番号と費用の記録は、1つのトランザクションで残す（待っている間にサーバーが入れ替わっても、作り直さずに続きを見る）
    db().transaction(() => {
      job.at = new Date(now()).toISOString();
      job.tries = undefined;
      job.call = Number(db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, 0, 0, ?, NULL)")
        .run(w.project_id, purpose, MODEL3D_CALL_ID, model3dUsd(job)).lastInsertRowid);
      save();
    })();
    logEvent(w.project_id, "ai", "asset-want", `Tripo に${label}${job.motion ? `（用意された動き ${job.motion.preset}）` : job.rig ? "（人型・骨入り）" : ""}を頼みました（約${Math.round(model3dUsd(job) * s.usdJpy)}円。でき上がるまで数分）`);
  }

  // 通信の待ち時間も、締め切りまでの残りに収める（様子を見に行く前に締め切りを見ているので、残りは正。短すぎて何もできないことがないよう、1秒は待つ。PR #560 の「あとで直す」）
  const left = (max: number) => Math.max(1_000, Math.min(max, deadline - now()));
  const since = () => job.convAt ?? job.rigAt ?? job.at;
  const tooOld = () => !!since() && now() - Date.parse(since()!) > MODEL3D_GIVE_UP_MS;
  // 開発待ちが終わった・緊急停止に入ったかを、有料の処理や素材に入れる前に見直す
  // - 開発待ちが終わった: 続きをやめる（変換の前なら、変換の分は払わない）
  // - 緊急停止: 頼んだ番号を残して戻す（止めたのを解けば、払った分を捨てずに続きから入れる）
  const gate = (): Model3dStep | null => {
    if (!c.open()) { setCost(spent()); return fail("skipped", "作っている間に、開発待ちが終わりました"); }
    if (getSettings().killSwitch) return back();
    // 「要る画像を自動で作る」を切ったら、変換を頼まずにやめる（もう頼んだ変換は、追加で払わないので取って入れる。ツールづくりを待たせ続けないよう、戻さずに終える）
    // 動きは頼んだ時点で払い終えているので、取って入れる
    if (!job.conv && !job.motion && !getSettings().assetImagesAuto) { setCost(spent()); return fail("skipped", "設定の「要る画像を自動で作る」がオフになったので、変換を頼まずにやめました"); }
    return null;
  };
  // もう頼んであるもの: 開発待ち・緊急停止・設定・キーを見てから（Tripo を呼ばずに終えられるものは枠を使わない）、枠を取る
  if (!slot) {
    const stop0 = gate();
    if (stop0) return stop0;
    // 締め切りを過ぎていれば、枠を取らずに次の見回りへ（様子を見に行けないので）
    if (tripoConfigured() && now() >= deadline) return back();
    if (tripoConfigured()) {
      slot = c.take ? c.take() : 1;
      if (!slot) return back();
    }
  }
  // 失敗で終える前に、緊急停止かを見る（停止中なら、頼んだ番号を残して戻す。止めたのを解けば続きから入れる。PR #560 の「あとで直す」）
  const halt = (): Model3dStep | null => (getSettings().killSwitch ? back() : null);
  for (;;) {
    const stop = gate();
    if (stop) return stop;
    // 頼んだあとにキーが外されたら、Tripo を呼ばずに「作らなかった」で終える（変換の前なら、生成の分だけ数える。PR #560 の ai-review の指摘）
    if (!tripoConfigured()) { setCost(spent()); return fail("skipped", "Tripo のキー（TRIPO_API_KEY）がなくなりました"); }
    if (now() >= deadline) return back();
    let t: { status: string; modelUrl: string | null };
    try {
      t = await tripoTask(f, job.conv ?? job.rigTask ?? job.gen!, left(TIMEOUT_MS));
    } catch (e) {
      if (e instanceof TripoTransient && !tooOld()) return back();
      // 様子を見られずに終えるときも、まだ頼んでいない段の分は数えない（PR の手元のレビューの指摘）
      const h = halt();
      if (h) return h;
      setCost(spent());
      return fail("failed", msg(e));
    }
    if (t.status === "success") {
      // 様子を見ている間に変わったかもしれないので、変換を頼む前・取る前にも見直す。1回の見回りで待つ長さを過ぎていたら、次の見回りに回す
      const stop2 = gate();
      if (stop2) return stop2;
      if (now() > deadline) return back();
      // 変換を頼む通信を待ち切る残りがなければ、次の見回りで頼む（生成の番号は残っているので、次は様子を1回見てすぐ頼む）
      if (!job.conv && !job.motion && now() + TIMEOUT_MS > deadline) return back();
      // 人型は、変換の前に骨入れを頼む（30分を過ぎてから生成ができていても頼む。変換と同じく、払った生成を捨てないため）
      if (!job.motion && job.rig && !job.rigTask) {
        try {
          job.rigTask = await tripoRig(f, job.gen!);
        } catch (e) {
          if (e instanceof TripoTransient && !e.unsure && (job.tries ?? 0) + 1 < MODEL3D_CREATE_TRIES) { job.tries = (job.tries ?? 0) + 1; return back(); }
          setCost(spent());
          return fail("failed", `骨入れを頼めませんでした: ${msg(e)}`);
        }
        job.rigAt = new Date(now()).toISOString();
        job.tries = undefined;
        save();
        continue;
      }
      if (!job.motion && !job.conv) {
        // 30分を過ぎてから生成ができていても、変換は頼む（生成の分はもう払っているので、捨てるより変換して使う）
        try {
          job.conv = await tripoConvert(f, job.rigTask ?? job.gen!);
        } catch (e) {
          // 混み合いで受け付けられなかったときは、生成と同じく、次の見回りで頼み直す（MODEL3D_CREATE_TRIES 回まで）
          if (e instanceof TripoTransient && !e.unsure && (job.tries ?? 0) + 1 < MODEL3D_CREATE_TRIES) { job.tries = (job.tries ?? 0) + 1; return back(); }
          setCost(spent());
          return fail("failed", `小さくする変換を頼めませんでした: ${msg(e)}`);
        }
        job.convAt = new Date(now()).toISOString();
        job.tries = undefined;
        save();
        continue;
      }
      if (!t.modelUrl) { setCost(spent()); return fail("failed", "Tripo から GLB の場所が返ってきませんでした"); }
      // 素材に入れる直前の見直し（開発待ちが続いていて、緊急停止でない）
      const still = () => c.open() && !getSettings().killSwitch;
      try {
        const bytes = await tripoDownload(f, t.modelUrl, left(60_000));
        const stop3 = gate();
        if (stop3) return stop3;
        const note = job.sizeCm ? (w.use ? `${w.use}（実物で約${job.sizeCm}cm）` : `実物で約${job.sizeCm}cm`) : w.use;
        const made = await addToolAsset(w.project_id, w.name, bytes.toString("base64"), { kind: "asset", note, credit: job.motion ? motionCredit(job.motion.preset) : MODEL3D_CREDIT, source: "model3d", prompt: w.prompt, guard: still });
        db().prepare("UPDATE asset_wants SET result = ? WHERE id = ?").run(assetVersionId(made), w.id);
        finish("done", null);
        // 骨入りの人型と動きは、案件をまたいで使える棚にも置く（1/2 に運営者が決めた。置けなくても、案件の素材はそのまま使える）
        if (job.rig || job.motion) {
          try {
            putOnShelf(w.project_id, w.name, { by: "system", ...(job.motion ? { spec: { rig: "mixamo" as const, motion: job.motion.preset } } : {}) });
          } catch (e) {
            logEvent(w.project_id, "system", "tool-asset", `${label}を、棚に置けませんでした: ${msg(e)}`);
          }
        }
        return "done";
      } catch (e) {
        // 入れる途中で止まったときも、開発待ちが終わったのか、緊急停止なのかを分けて扱う
        if (e instanceof AssetGuardError) return gate() ?? back();
        if (e instanceof TripoTransient && !tooOld()) return back();
        return halt() ?? fail("failed", msg(e));
      }
    }
    if (TRIPO_FREE_END.has(t.status)) {
      // 引かれない（変換・骨入れが失敗したときは、その前の段の分だけかかっている）
      setCost(spent() - lastStageUsd());
      return fail("failed", `Tripo で作れませんでした（${stageName()}: ${t.status}）`);
    }
    if (TRIPO_PAID_END.has(t.status)) {
      // 終わった段は引かれたかが分からないので数える。まだ頼んでいない段（骨入れ・変換）の分は数えない（PR の手元のレビューの指摘）
      setCost(spent());
      return fail("failed", `Tripo で作れませんでした（${stageName()}: ${t.status}）`);
    }
    // queued・running と、知らない様子（unknown など）は、もう少し待つ（額は残したまま。30分で打ち切る）
    if (tooOld()) {
      const h = halt();
      if (h) return h;
      // 打ち切るときは、頼んだ段までの額にする（生成が queued・running のままなら生成の分だけ。PR #560 の ai-review の指摘）
      // 様子が分からなくても、まだ頼んでいない段の分は数えない（頼んだ段は、引かれたかが分からないので数える。PR の手元のレビューの指摘）
      setCost(spent());
      return fail("failed", `${MODEL3D_GIVE_UP_MS / 60_000}分たっても、Tripo で作り終わりませんでした`);
    }
    if (now() + POLL_MS > deadline) return back();
    await sleep(POLL_MS);
  }
}
