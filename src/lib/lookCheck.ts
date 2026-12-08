import fs from "node:fs";
import { GuardError, callClaude, isObj, type ClaudeContent } from "./ai";
import { db, type ProjectRow } from "./db";
import { POLISH_LEVELS, parseFunPlace, parsePolish, type FunPlace, type PolishLevel } from "./funTraits";
import { logEvent } from "./loop";
import { hasKey } from "./models";
import { playFrames } from "./playVideo";
import { screenshotPath, type ToolTest } from "./toolTest";
import { VIRAL_ANALYZE_MODEL } from "./viralPosts";
import type { Lp } from "../../lp-site/src/lp/content";

// 「広がる」のツールの、見た目・演出・結果のカードの目安と、公開前の確かめ（12/8 に運営者が決めた）
// 12/8 に手元で、いいね1万以上の作品30件（反応に付いた画像・動画）と、自分たちの「広がる」18件（遊ぶ様子の録画）を、どちらの作品かを伏せて同じ物差しで比べた:
// - 作り込み「高」: 見る・触るが売りの作品で、伸びた10件中9件・自分たち12件中4件。中身が売りの作品は、伸びた14件中6件（簡素でも伸びている）
// - 当たりや結果の瞬間の派手な演出: 伸びた30件中14件・自分たち18件中1件
// - 結果がそのまま見せられるカード: 伸びた30件中20件（中身が売りの14件では12件）・自分たち18件中10件
// 伸びなかった作品とは比べていないので、「作り込めば伸びる」とは言えない。目安として渡し、足りないものは公開の前に1回だけ直させる（公開は止めない）

// 案件の面白さの置き場（アイデアのときに割り当てたもの。なければ、あとで付けた印。どちらもなければ null）
export function placeOfProject(p: Pick<ProjectRow, "fun_place" | "fun_tags">): FunPlace | null {
  const set = parseFunPlace(p.fun_place);
  if (set || !p.fun_tags) return set;
  try {
    return parseFunPlace((JSON.parse(p.fun_tags) as { fun?: unknown }).fun);
  } catch {
    return null;
  }
}

const RICH = "質感・陰影・光・動きまで作り込む（平らな図形と絵文字で済ませない。canvas の影・グラデーション・光の粒・ゆれなどで、本物らしい手ざわりにする）";
const PLAIN = "見た目は、整っていて読みやすければ十分。手間は、中身・言葉と、結果のカードにかける";
// 設計書を書く AI と、作る Claude Code に渡す目安（「広がる」の案件だけ。ほかは空）
export function lookGuide(p: Pick<ProjectRow, "aim" | "kind" | "fun_place" | "fun_tags">): string {
  if (p.aim !== "spread" || p.kind !== "tool") return "";
  const place = placeOfProject(p);
  return `- 見た目: ${place === "look" ? RICH : place ? PLAIN : `この作品の面白さが、見た目・動き・手ざわりそのものなら、${RICH}。中身・言葉・役に立つことなら、${PLAIN}`}
- 演出: 結果が出る瞬間に、短い演出（1〜2秒。光・暗転・大きな動き・文字の出方など、その結果に合うもの）を1つ入れる。よい結果ほど派手にする。待たせず、終わったらすぐ結果を読めるようにする。動きを減らす設定（prefers-reduced-motion）では、動きを止めて結果だけを出す
- 結果のカード: 結果を、そのまま人に見せられる1枚にする（作品の名前・その人の結果・一言が入り、画像として保存できる）。知らない人が見ても、何の結果か分かるようにする
- 重くしすぎない（3D は、GPU のないテストのブラウザでも1秒に10コマ以上）
根拠（参考）: いいね1万以上の作品30件を見ると、見た目・手ざわりが売りの10件中9件が作り込んだ見た目で、中身が売りの14件は半分以上が簡素だった。結果の瞬間の派手な演出は30件中14件、見せられる結果のカードは30件中20件にあった（伸びた作品だけの集計なので、入れれば伸びるとは限らない）`;
}

export type Look = { polish: PolishLevel; staging: boolean; card: boolean; result: boolean; note: string; fix: string[] };

export function parseLook(text: string): Look | null {
  try {
    const v = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as unknown;
    const polish = isObj(v) ? parsePolish(v.polish) : null;
    if (!isObj(v) || !polish || [v.staging, v.card, v.result].some((x) => typeof x !== "boolean")) return null;
    return {
      polish, staging: v.staging as boolean, card: v.card as boolean, result: v.result as boolean, note: typeof v.note === "string" ? v.note.slice(0, 100) : "",
      fix: Array.isArray(v.fix) ? v.fix.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, 3).map((x) => x.trim().slice(0, 200)) : [],
    };
  } catch {
    return null;
  }
}

// 目安に足りない所（コードで決める。AI は見えたことを答えるだけ）
// - 見る・触るが売り: 作り込み「高」が要る。ほか: 「簡素」なら足りない
// - 中身が売り: 結果が見せられるカードになっていること（結果の画面が映っているときだけ見る）
// - 演出だけでは返さない（録画の遊び方では、当たりの演出が出ないことがある）。ほかに足りない所があるときに、一緒に伝える
export function lookGaps(place: FunPlace | null, l: Look): string[] {
  const gaps: string[] = [];
  const label = POLISH_LEVELS[l.polish].split("（")[0];
  if (place === "look" ? l.polish !== "high" : l.polish === "low") gaps.push(`見た目: 遊んでいる画面を見ると、作り込みは「${label}」だった${l.note ? `（${l.note}）` : ""}。${place === "look" ? `この作品は見た目・動き・手ざわりが売りなので、${RICH}` : "文字とボタンだけに見えないよう、配色・余白・絵を整える"}`);
  if (place === "content" && l.result && !l.card) gaps.push("見た目: 結果が、そのまま人に見せられる1枚のカードになっていない。作品の名前・その人の結果・一言を1枚にまとめ、画像として保存できるようにする");
  if (!gaps.length) return [];
  if (l.result && !l.staging) gaps.push("見た目: 結果が出る瞬間の演出が見えなかった。1〜2秒の短い演出（光・暗転・大きな動きなど）を1つ入れ、終わったらすぐ結果を読めるようにする");
  if (l.fix.length) gaps.push(`見た目: 画面を見た AI の直し方の案（合うものだけ使う）: ${l.fix.join(" / ")}`);
  return gaps;
}

const SYSTEM = `小さなWebの遊びを実際に遊んでいる画面を、時間の順に見て、見た目を記録します。面白さや人気は判定しない。
- polish: 見た目の作り込み。次のどれか1つ: ${Object.entries(POLISH_LEVELS).map(([k, d]) => `${k}（${d}）`).join(" / ")}
- result: 遊んだ結果（答え・判定・できあがったもの）の画面が映っているか
- card: 結果が、そのまま人に見せられる1枚のカード・画像の形になっているか（結果が映っていなければ false）
- staging: 当たり・結果などの瞬間に、光・暗転・カットイン・大きな動きなどの派手な演出が見えるか
- note: 見た目の特徴（40字以内）
- fix: 見た目をよくする具体的な直し方（3つまで。1つ60字以内。遊びの中身・ルールは変えない。なければ空の配列）
文の中で " は使わない。出力はJSONのみ: {"polish":"mid","result":true,"card":false,"staging":false,"note":"","fix":[""]}`;

// 見せる画面: 作った人の台本で録画したコマ。台本がない・録画できないときは、自動テストで撮った2枚（開いてすぐ・押したあと）
async function lookImages(p: ProjectRow, lp: Lp, test: ToolTest | null): Promise<Buffer[]> {
  const frames = await playFrames(p, lp).catch(() => null);
  if (frames?.length) return frames;
  return [test?.firstShot, test?.screenshot].flatMap((f) => { const path = f ? screenshotPath(f) : null; return path ? [fs.readFileSync(path)] : []; });
}
const mediaType = (b: Buffer) => (b[0] === 0xff ? "image/jpeg" as const : "image/png" as const);

export type LookDeps = { images: typeof lookImages; call: typeof callClaude };
// 入れたばかりの版の見た目を確かめ、足りない所を返す（記録は lp_versions.look と経過に残す）
// 確かめられなかった（キーがない・画面がない・AI の答えを2回読めない・失敗した）ときは空を返す。公開は止めない
export async function checkLook(p: ProjectRow, version: number, deps: Partial<LookDeps> = {}): Promise<string[]> {
  const { images, call } = { images: lookImages, call: callClaude, ...deps };
  if (!hasKey("anthropic")) return [];
  try {
    const row = db().prepare("SELECT lp, test FROM lp_versions WHERE project_id = ? AND version = ?").get(p.id, version) as { lp: string; test: string | null } | undefined;
    if (!row) return [];
    const pics = await images(p, JSON.parse(row.lp) as Lp, row.test ? (JSON.parse(row.test) as ToolTest) : null);
    if (!pics.length) throw new Error("遊んでいる画面を撮れませんでした");
    const content: ClaudeContent = [{ type: "text", text: `作品: ${p.title}\n説明: ${p.solution.replace(/\s+/g, " ").slice(0, 300)}` }, ...pics.map((b) => ({ type: "image" as const, source: { type: "base64" as const, media_type: mediaType(b), data: b.toString("base64") } }))];
    let look: Look | null = null;
    for (let i = 0; i < 2 && !look; i++) look = parseLook(await call({ purpose: "遊んでいる画面の見た目の確かめ", projectId: p.id, modelId: VIRAL_ANALYZE_MODEL, system: SYSTEM, content, maxTokens: 1500 }));
    if (!look) throw new Error("AI の答えを読めませんでした");
    const gaps = lookGaps(placeOfProject(p), look);
    db().prepare("UPDATE lp_versions SET look = ? WHERE project_id = ? AND version = ?").run(JSON.stringify({ ...look, gaps, at: new Date().toISOString() }), p.id, version);
    logEvent(p.id, "ai", "look-check", `第${version}版の遊んでいる画面を見ました: ${POLISH_LEVELS[look.polish].split("（")[0]}・結果の演出${look.staging ? "あり" : "は見えない"}・結果のカード${look.card ? "あり" : "は見えない"}${look.note ? `（${look.note}）` : ""}${gaps.length ? "。目安に足りない所があります" : ""}`);
    return gaps;
  } catch (e) {
    if (!(e instanceof GuardError)) logEvent(p.id, "system", "look-check", `見た目を確かめられませんでした（公開は止めません）: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return [];
  }
}
