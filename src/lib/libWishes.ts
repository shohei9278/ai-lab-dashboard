import { isObj, isStr } from "./ai";
import { db } from "./db";
import { TOOL_LIBS, TOOL_LIB_NAMES } from "../../lp-site/src/lp/toolLibs";

// 使いたいライブラリ（12/1 に運営者が決めた）: ツールで使えるのは決まったライブラリだけ（toolLibs.ts）。
// 一覧にないけれど使いたかったものを、アイデアの lib_wish と、ツールを作った AI の lab-lib-wish から集めて数え、
// どのライブラリを次に足すかを運営者が決める材料にする（足すときは scripts/vendor-tool-libs.mts で決まった版を置く PR にする）

export type LibWish = { name: string; purpose: string };
export type LibWishSummary = { name: string; ideas: number; tools: number; purposes: string[]; lastAt: string; available: boolean };

// 名前のそろえ方（大文字・小文字と空白、末尾の .js を同じものとみなす。three.js と three は同じ）
export const libKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ").replace(/\.js$/, "");
// もう使えるライブラリか（一覧の名前か npm の名前と同じ）
const AVAILABLE = new Set(TOOL_LIB_NAMES.flatMap((n) => [libKey(n), libKey(TOOL_LIBS[n].npm)]));

// 1つ分を決めた形にそろえる（名前がない・40文字を超える名前は数えない。切ると別のライブラリが同じ名前にまとまるため）
export function libWishOf(v: unknown): LibWish | null {
  if (!isObj(v) || !isStr(v.name) || !v.name.trim() || v.name.trim().length > 40) return null;
  return { name: v.name.trim(), purpose: isStr(v.purpose) ? v.purpose.trim().slice(0, 200) : "" };
}

// ツールの HTML の <script type="application/json" id="lab-lib-wish">[{"name","purpose"}, …]</script> を読む（3つまで。読めなければ空）
const WISH_TAG = /<script\b[^>]*\bid\s*=\s*["']lab-lib-wish["'][^>]*>([\s\S]*?)<\/script\s*>/i;
export function toolLibWishes(html: string): LibWish[] {
  const m = WISH_TAG.exec(html);
  if (!m) return [];
  let v: unknown;
  try { v = JSON.parse(m[1]); } catch { return []; }
  return (Array.isArray(v) ? v : [v]).map(libWishOf).filter((w): w is LibWish => !!w).slice(0, 3);
}

// ツールを作った AI の希望を残す（同じ案件・同じ名前は1件だけ。作り直しのたびに数えない）
export function recordToolLibWishes(projectId: number, html: string): number {
  const ins = db().prepare("INSERT OR IGNORE INTO tool_lib_wishes (project_id, name, label, purpose) VALUES (?, ?, ?, ?)");
  return toolLibWishes(html).reduce((n, w) => n + ins.run(projectId, libKey(w.name), w.name, w.purpose).changes, 0);
}

// 直近 days 日の希望を、名前ごとにまとめる（アイデアは案の数、ツールは案件の数で数える）。多い順
export function libWishSummary(days = 30): LibWishSummary[] {
  const by = new Map<string, LibWishSummary>();
  const add = (w: LibWish, at: string, from: "ideas" | "tools") => {
    const k = libKey(w.name);
    const s = by.get(k) ?? { name: w.name, ideas: 0, tools: 0, purposes: [], lastAt: at, available: AVAILABLE.has(k) };
    s[from]++;
    if (w.purpose && s.purposes.length < 3 && !s.purposes.includes(w.purpose)) s.purposes.push(w.purpose);
    if (at > s.lastAt) s.lastAt = at;
    by.set(k, s);
  };
  const ideas = db().prepare("SELECT at, payload FROM idea_candidates WHERE practice = 0 AND at >= datetime('now', ?) ORDER BY id").all(`-${days} days`) as { at: string; payload: string }[];
  for (const r of ideas) {
    let w: LibWish | null = null;
    try { w = libWishOf((JSON.parse(r.payload) as { lib_wish?: unknown }).lib_wish); } catch { continue; }
    if (w) add(w, r.at, "ideas");
  }
  const tools = db().prepare("SELECT at, label, purpose FROM tool_lib_wishes WHERE at >= datetime('now', ?) ORDER BY id").all(`-${days} days`) as { at: string; label: string; purpose: string }[];
  for (const r of tools) add({ name: r.label, purpose: r.purpose }, r.at, "tools");
  return [...by.values()].sort((a, b) => b.ideas + b.tools - (a.ideas + a.tools) || b.lastAt.localeCompare(a.lastAt));
}
