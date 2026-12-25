import { db, getSettings, monthSpendUsd } from "./db";
import { costUsd, getModel, hasKey } from "./models";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { gemini } from "./gemini";
import { callModel } from "./providers";
import { saveTrace } from "./traces";
import { withExternalRule } from "./untrusted";
import { wellFormed, wellFormedParts } from "./wellFormed";

export class GuardError extends Error {}
// AI は答えたが、出力を JSON として読めなかった・形が違った（2回とも）。通信の失敗（呼び出しの失敗）とは分けて扱えるように
export class AiOutputError extends Error {}

// 緊急停止中か、今月の予算の上限に達しているか（AIを呼べない間。解けばまた呼べる）
// 裏で順に進める待ち（話題の投稿・デザインの参考）は、この間は始めず、失敗にもせずに待ちのまま残す
export function aiPaused(): boolean {
  const s = getSettings();
  return s.killSwitch || monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy;
}

// いま呼んでいる途中のAI（呼んだ記録 ai_calls は、終わってから書くので、ツールを書くような長い呼び出しの間は何も残らない）
// オフィスの画面で、長い作業の間も社員をその部屋に置くために使う
export type OngoingCall = { id: number; modelId: string; purpose: string; projectId: number | null; since: number };
const gOngoing = globalThis as unknown as { __aiLabOngoing?: Map<number, OngoingCall>; __aiLabOngoingSeq?: number };
const ongoing = (gOngoing.__aiLabOngoing ??= new Map());
export const ongoingCalls = (): OngoingCall[] => [...ongoing.values()];
export async function tracked<T>(modelId: string, purpose: string, projectId: number | undefined, fn: () => Promise<T>): Promise<T> {
  const id = (gOngoing.__aiLabOngoingSeq = (gOngoing.__aiLabOngoingSeq ?? 0) + 1);
  ongoing.set(id, { id, modelId, purpose, projectId: projectId ?? null, since: Date.now() });
  try {
    return await fn();
  } finally {
    ongoing.delete(id);
  }
}

// 製品ループ用のAI呼び出し。予算・緊急停止を確認し、費用を記録してJSONを返す
type JsonOpts<T> = {
  purpose: string;
  projectId?: number;
  system: string;
  user: string;
  validate: (v: unknown) => v is T;
  modelId?: string; // 指定しなければ、設定の「製品ループで使うAI」
};
export async function callJson<T>(opts: JsonOpts<T>): Promise<T> {
  return tracked(opts.modelId ?? getSettings().loopModel, opts.purpose, opts.projectId, () => callJsonRaw(opts));
}
async function callJsonRaw<T>(opts: JsonOpts<T>): Promise<T> {
  const s = getSettings();
  if (s.killSwitch) throw new GuardError("緊急停止中のため、AIを呼び出せません");
  if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) throw new GuardError("今月のAI予算の上限に達しています");
  const model = getModel(opts.modelId ?? s.loopModel);
  if (!hasKey(model.provider)) throw new GuardError(`${model.label} のAPIキーがありません`);

  // 送る文の絵文字の片割れは、送る前に置き換える（Claude の API が頼みを断るため。wellFormed.ts）
  const where = { purpose: opts.purpose, projectId: opts.projectId };
  const user = wellFormed(opts.user, where);
  const system = wellFormed(`${withExternalRule(opts.system, opts.user)}\n\n出力はJSONのみ。前置きやコードブロックは付けないこと。`, where);
  // 形式が崩れたときは1回だけやり直す
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await callModel(model, { system, user }, null);
    const cost = costUsd(model, r.inputTokens, r.outputTokens);
    const parsed = r.error ? null : parseJson(r.text);
    const ok = parsed !== null && opts.validate(parsed);
    db()
      .prepare(
        "INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(opts.projectId ?? null, opts.purpose, model.id, r.inputTokens, r.outputTokens, cost,
        r.error ?? (ok ? null : "JSONの形式が不正"));
    saveTrace({ purpose: opts.purpose, modelId: model.id, projectId: opts.projectId, system, input: opts.user, output: r.text, error: r.error ?? (ok ? null : "JSONの形式が不正") });
    if (r.error) throw new Error(`AIの呼び出しに失敗しました: ${r.error.slice(0, 200)}`);
    if (ok) return parsed as T;
  }
  throw new AiOutputError("AIの出力を読み取れませんでした（2回失敗）");
}

// 画像も見せて JSON を受け取る（設計書を書く AI に、切り口を借りた話題作の画像を見せる。12/12 に運営者が決めた）
// 画像がない・使う AI が Claude でない（ほかの社は画像を渡す呼び方がない）ときは、ふだんの callJson（文だけ）にする
// 上限と考える深さは、callJson の Claude の呼び方（providers.ts の realCall）にそろえる
export const JSON_IMAGES_MAX_TOKENS = 16000;
// 画像を渡せるか（使う AI が Claude で、キーがある）。画像を読みに行く前にも、これで決める（渡せないのに読みに行かないように。PR #407 の ai-review の指摘）
export const canSendImages = (modelId?: string) => getModel(modelId ?? getSettings().loopModel).provider === "anthropic" && hasKey("anthropic");
export async function callJsonWithImages<T>(opts: JsonOpts<T> & { images: ClaudeContent }, call: typeof callClaude = callClaude): Promise<T> {
  const modelId = opts.modelId ?? getSettings().loopModel;
  if (!opts.images.some((x) => x.type === "image") || !canSendImages(modelId)) return callJson(opts);
  const system = `${opts.system}\n\n出力はJSONのみ。前置きやコードブロックは付けないこと。`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let text: string;
    try {
      text = await call({ purpose: opts.purpose, projectId: opts.projectId, modelId, system, content: [{ type: "text", text: opts.user }, ...opts.images], maxTokens: JSON_IMAGES_MAX_TOKENS, effort: "medium" });
    } catch (e) {
      // 画像つきの呼び出しが断られた（画像が壊れている・大きすぎる など）ときは、画像を外して今までの呼び方にする（PR #407 の ai-review の指摘）
      if (e instanceof GuardError) throw e;
      return callJson(opts);
    }
    const parsed = parseJson(text);
    if (parsed !== null && opts.validate(parsed)) return parsed as T;
  }
  throw new AiOutputError("AIの出力を読み取れませんでした（2回失敗）");
}

// 長い出力（ページのHTMLなど）や、画像を見せる呼び出し用。Claude だけで、出力は文字のまま返す
// 製品ループのAIが Claude ならそれを、違えば Claude Opus を使う
// 決まった点を見る確かめ・決まった形で書く下書きに使う、軽い AI（Anthropic のキーがあれば Sonnet。なければ設定の AI）
// 12/16 に運営者が決めた。ツールのチェック・紹介ページのチェックと下書き・遊ぶ様子の動画の台本と確かめを Opus で動かしていて、
// 直近7日の AI の費用（約45ドル）のうち約14ドルを占め、30日では月の予算を超えていた
export const LIGHT_MODEL = "claude-sonnet-5-5";
export const lightModelId = (): string | undefined => (hasKey("anthropic") ? LIGHT_MODEL : undefined);

export function claudeModelId(): string | null {
  const id = getSettings().loopModel;
  if (getModel(id).provider === "anthropic") return hasKey("anthropic") ? id : null;
  return hasKey("anthropic") ? "claude-opus-5-5" : null;
}

export type ClaudeContent = ({ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: "image/png" | "image/jpeg" | "image/webp"; data: string } })[];
const contentText = (c: ClaudeContent) => c.map((x) => (x.type === "text" ? x.text : "（画像）")).join("\n");

type ClaudeOpts = { purpose: string; projectId?: number; system: string; content: ClaudeContent; maxTokens: number; modelId?: string; effort?: "low" | "medium" | "high" };
export async function callClaude(opts: ClaudeOpts): Promise<string> {
  return tracked(opts.modelId ?? claudeModelId() ?? "", opts.purpose, opts.projectId, () => callClaudeRaw(opts));
}
async function callClaudeRaw(opts: ClaudeOpts): Promise<string> {
  const s = getSettings();
  if (s.killSwitch) throw new GuardError("緊急停止中のため、AIを呼び出せません");
  if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) throw new GuardError("今月のAI予算の上限に達しています");
  const id = opts.modelId ?? claudeModelId();
  if (!id || !hasKey("anthropic")) throw new GuardError("Claude のAPIキーがありません");
  const model = getModel(id);
  const log = (inTok: number, outTok: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(opts.projectId ?? null, opts.purpose, model.id, inTok, outTok, costUsd(model, inTok, outTok), error);
  const trace = (output: string | null, error: string | null) => saveTrace({ purpose: opts.purpose, modelId: model.id, projectId: opts.projectId, system: opts.system, input: contentText(opts.content), output, error });
  try {
    // 出力が長いので、途中で切れないよう流しながら受け取る
    const msg = await new Anthropic({ timeout: 15 * 60 * 1000, maxRetries: 1 }).messages.stream({
      model: model.id,
      max_tokens: opts.maxTokens,
      thinking: { type: "adaptive" },
      ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
      // 送る文の絵文字の片割れは、送る前に置き換える（wellFormed.ts）
      system: wellFormed(withExternalRule(opts.system, JSON.stringify(opts.content)), { purpose: opts.purpose, projectId: opts.projectId }),
      messages: [{ role: "user", content: wellFormedParts(opts.content, { purpose: opts.purpose, projectId: opts.projectId }) }],
    }).finalMessage();
    const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const error = msg.stop_reason === "refusal" ? "refusal" : msg.stop_reason === "max_tokens" ? `出力が長すぎて途中で切れました（本文${text.length}文字の時点。残りは考える処理に使用）` : null;
    log(msg.usage.input_tokens, msg.usage.output_tokens, error);
    trace(text, error);
    if (error) throw new Error(error);
    return text;
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (!/refusal|途中で切れました/.test(m)) { log(0, 0, m.slice(0, 500)); trace(null, m); }
    throw new Error(`AIの呼び出しに失敗しました: ${m.slice(0, 200)}`);
  }
}

// 長い出力（ツールやページのHTMLなど）を、決めたAIで最後まで受け取る。Claude・OpenAI・Gemini に対応（文字のまま返す）
type LongOpts = { modelId: string; purpose: string; projectId?: number; system: string; user: string; maxTokens: number; effort?: "low" | "medium" | "high" };
export async function callLong(opts: LongOpts): Promise<string> {
  // Claude は callClaude の中で数える（二重にしない）
  return getModel(opts.modelId).provider === "anthropic" ? callLongRaw(opts) : tracked(opts.modelId, opts.purpose, opts.projectId, () => callLongRaw(opts));
}
async function callLongRaw(opts: LongOpts): Promise<string> {
  const model = getModel(opts.modelId);
  if (model.provider === "anthropic") {
    return callClaude({ purpose: opts.purpose, projectId: opts.projectId, system: opts.system, content: [{ type: "text", text: opts.user }], maxTokens: opts.maxTokens, modelId: model.id, effort: opts.effort });
  }
  const s = getSettings();
  if (s.killSwitch) throw new GuardError("緊急停止中のため、AIを呼び出せません");
  if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) throw new GuardError("今月のAI予算の上限に達しています");
  if (!hasKey(model.provider)) throw new GuardError(`${model.label} のAPIキーがありません`);
  const log = (inTok: number, outTok: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(opts.projectId ?? null, opts.purpose, model.id, inTok, outTok, costUsd(model, inTok, outTok), error);
  const trace = (output: string | null, error: string | null) => saveTrace({ purpose: opts.purpose, modelId: model.id, projectId: opts.projectId, system: opts.system, input: opts.user, output, error });
  if (model.provider === "google") {
    try {
      const res = await gemini(15 * 60 * 1000).models.generateContent({
        model: model.id, contents: wellFormed(opts.user, opts), config: { systemInstruction: wellFormed(withExternalRule(opts.system, opts.user), opts), maxOutputTokens: opts.maxTokens },
      });
      const u = res.usageMetadata;
      const reason = res.candidates?.[0]?.finishReason;
      const error = reason === "MAX_TOKENS" ? "出力が長すぎて途中で切れました" : !res.text ? `出力が空でした（${reason ?? "理由不明"}）` : null;
      // 思考トークンも出力として課金される
      log(u?.promptTokenCount ?? 0, (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0), error);
      trace(res.text ?? null, error);
      if (error) throw new Error(error);
      return res.text ?? "";
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (!/途中で切れました|出力が空でした/.test(m)) { log(0, 0, m.slice(0, 500)); trace(null, m); }
      throw new Error(`AIの呼び出しに失敗しました: ${m.slice(0, 200)}`);
    }
  }
  try {
    // 出力が長いので、待ち時間の上限を長めにとる
    const res = await new OpenAI({ timeout: 15 * 60 * 1000, maxRetries: 1 }).responses.create({
      model: model.id, instructions: wellFormed(withExternalRule(opts.system, opts.user), opts), input: wellFormed(opts.user, opts), max_output_tokens: opts.maxTokens,
    });
    const inTok = res.usage?.input_tokens ?? 0;
    const outTok = res.usage?.output_tokens ?? 0;
    const error = res.status === "incomplete" ? "出力が長すぎて途中で切れました" : null;
    log(inTok, outTok, error);
    trace(res.output_text, error);
    if (error) throw new Error(error);
    return res.output_text;
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (!/途中で切れました/.test(m)) { log(0, 0, m.slice(0, 500)); trace(null, m); }
    throw new Error(`AIの呼び出しに失敗しました: ${m.slice(0, 200)}`);
  }
}

// 画像を見せて短い答えをもらう（LPの画面の採点など）。Claude・OpenAI・Gemini に対応（文字のまま返す）
type VisionOpts = { modelId: string; purpose: string; projectId?: number; system: string; content: ClaudeContent; maxTokens: number };
export async function callVision(opts: VisionOpts): Promise<string> {
  return getModel(opts.modelId).provider === "anthropic" ? callVisionRaw(opts) : tracked(opts.modelId, opts.purpose, opts.projectId, () => callVisionRaw(opts));
}
async function callVisionRaw(opts: VisionOpts): Promise<string> {
  const model = getModel(opts.modelId);
  if (model.provider === "anthropic") return callClaude({ ...opts, modelId: model.id });
  const s = getSettings();
  if (s.killSwitch) throw new GuardError("緊急停止中のため、AIを呼び出せません");
  if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) throw new GuardError("今月のAI予算の上限に達しています");
  if (!hasKey(model.provider)) throw new GuardError(`${model.label} のAPIキーがありません`);
  const log = (inTok: number, outTok: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(opts.projectId ?? null, opts.purpose, model.id, inTok, outTok, costUsd(model, inTok, outTok), error);
  const trace = (output: string | null, error: string | null) => saveTrace({ purpose: opts.purpose, modelId: model.id, projectId: opts.projectId, system: opts.system, input: contentText(opts.content), output, error });
  try {
    if (model.provider === "openai") {
      const res = await new OpenAI({ timeout: 6 * 60 * 1000, maxRetries: 1 }).responses.create({
        model: model.id, instructions: wellFormed(opts.system, opts), max_output_tokens: opts.maxTokens,
        input: [{
          role: "user",
          content: wellFormedParts(opts.content, opts).map((c) => c.type === "text"
            ? { type: "input_text" as const, text: c.text }
            : { type: "input_image" as const, image_url: `data:${c.source.media_type};base64,${c.source.data}`, detail: "auto" as const }),
        }],
      });
      const error = res.status === "incomplete" ? "出力が長すぎて途中で切れました" : null;
      log(res.usage?.input_tokens ?? 0, res.usage?.output_tokens ?? 0, error);
      trace(res.output_text, error);
      if (error) throw new Error(error);
      return res.output_text;
    }
    const res = await gemini(6 * 60 * 1000).models.generateContent({
      model: model.id,
      contents: [{ role: "user", parts: wellFormedParts(opts.content, opts).map((c) => (c.type === "text" ? { text: c.text } : { inlineData: { mimeType: c.source.media_type, data: c.source.data } })) }],
      config: { systemInstruction: wellFormed(opts.system, opts), maxOutputTokens: opts.maxTokens },
    });
    const u = res.usageMetadata;
    const error = res.candidates?.[0]?.finishReason === "MAX_TOKENS" ? "出力が長すぎて途中で切れました" : null;
    log(u?.promptTokenCount ?? 0, (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0), error);
    trace(res.text ?? null, error);
    if (error) throw new Error(error);
    return res.text ?? "";
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (!/途中で切れました/.test(m)) { log(0, 0, m.slice(0, 500)); trace(null, m); }
    throw new Error(`AIの呼び出しに失敗しました: ${m.slice(0, 200)}`);
  }
}

function parseJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.search(/[[{]/);
  if (start < 0) return null;
  const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

export const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
