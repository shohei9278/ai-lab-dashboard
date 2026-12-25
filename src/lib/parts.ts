import { db } from "./db";

// 部品集（見た目の練習で、運営者が合格にした作り方。docs/design-practice-routine.md）
// 本番の作る側（ツールのルーティン）と設計書を書く側が、最初に一覧を読み、近い部品があれば中身を取って、作品の作りに合わせて書き直して使う（そのまま貼らない）
// 同じ名前を上書きしても前の版は残す。読むのは、いちばん新しい版
// 練習の仕組み（practice.ts）から切り離して、依頼文を作る所（loop.ts・toolRoutine.ts）がここだけを読めるようにしている

export type Part = { name: string; version: number; use: string; recipe: string; html: string; shots: string[]; topic_id: number; result_id: number; at: string };
type PartRow = Omit<Part, "shots"> & { shots: string };

// 部品の名前（英小文字で始まる英小文字・数字・_ の40文字まで。例: water_dome_glass）
export const PART_NAME = /^[a-z][a-z0-9_]{0,39}$/;

const toPart = (r: PartRow): Part => ({ ...r, shots: (() => { try { return JSON.parse(r.shots) as string[]; } catch { return []; } })() });

// いちばん新しい版の一覧（名前の順）
export function listParts(): Part[] {
  const rows = db().prepare("SELECT p.* FROM parts p WHERE p.version = (SELECT MAX(version) FROM parts q WHERE q.name = p.name) ORDER BY p.name").all() as PartRow[];
  return rows.map(toPart);
}

// 1つの部品（version を書かなければ、いちばん新しい版）
export function getPart(name: string, version?: number): Part | null {
  if (!PART_NAME.test(name)) return null;
  const r = (version === undefined
    ? db().prepare("SELECT * FROM parts WHERE name = ? ORDER BY version DESC LIMIT 1").get(name)
    : db().prepare("SELECT * FROM parts WHERE name = ? AND version = ?").get(name, version)) as PartRow | undefined;
  return r ? toPart(r) : null;
}

// 前の版も含めた、1つの部品の版の数
export const partVersions = (name: string): number => (db().prepare("SELECT COUNT(*) AS n FROM parts WHERE name = ?").get(name) as { n: number }).n;

// 作る側・設計書を書く側に渡す一覧（名前と使いどころ）。部品がなければ空の文字
// where: 中身の取り方（ルーティンなら入口の URL。手元の Claude Code なら画面の場所）
export function partsIndexText(where: string): string {
  const parts = listParts();
  if (!parts.length) return "";
  return [
    ...parts.map((p) => `- ${p.name}: ${p.use}`),
    `中身（作り方の要点と、見本のページの HTML）は ${where}。近い部品があれば、まず中身を読み、作品の作りに合わせて書き直して使う（そのまま貼らない）`,
  ].join("\n");
}

// 中身を返す（作る側の入口で、?file=part&name=名前 のとき）。それ以外の file なら null
export function partResponse(url: URL): Response | null {
  if (url.searchParams.get("file") !== "part") return null;
  const p = getPart(url.searchParams.get("name") ?? "");
  if (!p) return new Response("Not found", { status: 404 });
  return Response.json({ name: p.name, version: p.version, use: p.use, recipe: p.recipe, html: p.html }, { headers: { "Cache-Control": "no-store" } });
}

// 見た目のチェックで質感が届かなかったときの直す文に添える（部品がなければ空の文字）
export function partsHint(): string {
  const parts = listParts();
  return parts.length ? `質感の作り方は、部品集（${parts.map((p) => p.name).join("・")}）に、練習で見本に届いたものがある。依頼文の「部品集」から近い部品の中身を取り、作品の作りに合わせて使う` : "";
}
