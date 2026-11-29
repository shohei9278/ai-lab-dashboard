import { isObj, isStr } from "./ai";
import { db } from "./db";

// 第2段（外部の API を許す）の入口: アイデアに書かれた「使いたい API」（api_wish）を数える
// 11/29 から、外部の API は案件ごとに needs（api）で承認して使える（toolApiApproval.ts）。ここは、needs に書くほどではない「使えたら良くなる API」の記録として残す

export type ApiWish = { name: string; purpose: string; key: boolean; sends: string };
export type ApiWishSummary = { name: string; count: number; purposes: string[]; key: boolean; sends: string[]; lastAt: string };

// アイデアの api_wish を、決めた形にそろえる（名前がない・60文字を超える名前は数えない。切ると別の API が同じ名前にまとまるため）
export function apiWishOf(v: unknown): ApiWish | null {
  if (!isObj(v) || !isStr(v.name) || !v.name.trim() || v.name.trim().length > 60) return null;
  return {
    name: v.name.trim(),
    purpose: isStr(v.purpose) ? v.purpose.trim().slice(0, 200) : "",
    key: v.key === true,
    sends: isStr(v.sends) ? v.sends.trim().slice(0, 200) : "",
  };
}

// 直近 days 日のアイデアの候補（見るだけで出したものは除く）から、API の名前ごとにまとめる。多い順
// 名前は大文字・小文字と前後の空白をそろえて同じものとみなす（表示には、最初に出た書き方を使う）
export function apiWishSummary(days = 30): ApiWishSummary[] {
  const rows = db().prepare("SELECT at, payload FROM idea_candidates WHERE practice = 0 AND at >= datetime('now', ?) ORDER BY id")
    .all(`-${days} days`) as { at: string; payload: string }[];
  const by = new Map<string, ApiWishSummary>();
  for (const r of rows) {
    let wish: ApiWish | null = null;
    try { wish = apiWishOf((JSON.parse(r.payload) as { api_wish?: unknown }).api_wish); } catch { continue; }
    if (!wish) continue;
    const k = wish.name.toLowerCase().replace(/\s+/g, " ");
    const s = by.get(k) ?? { name: wish.name, count: 0, purposes: [], key: false, sends: [], lastAt: r.at };
    s.count++;
    if (wish.purpose && s.purposes.length < 3 && !s.purposes.includes(wish.purpose)) s.purposes.push(wish.purpose);
    if (wish.sends && s.sends.length < 2 && !s.sends.includes(wish.sends)) s.sends.push(wish.sends);
    s.key ||= wish.key;
    s.lastAt = r.at;
    by.set(k, s);
  }
  return [...by.values()].sort((a, b) => b.count - a.count || b.lastAt.localeCompare(a.lastAt));
}
