import { db } from "./db";

// AI に送る文の、絵文字の片割れ（対になっていないサロゲート）を、送る直前に置き換える（12/2 に運営者が直すと決めた）
// - Claude の API は、片割れが1つでも入った頼みを「JSON として正しくない」（unexpected end of hex escape）と断る。
//   12/2 09:30 の朝会の「ページを直す」（#79 返信の文体年齢。選択肢に「おけ👍」がある）が、これで失敗した。どの文から入ったかは特定できていない
// - どこから入っても止まらないよう、3社とも送る直前に置き換え（U+FFFD）、どの呼び出しで見つけたかを経過に残す（入り口を探すため。
//   AI の入出力は来訪者に見せないので、経過には中身を書かず、呼び出しの名前・個数・位置だけを書く）
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export type WellFormedWhere = { purpose: string; projectId?: number | null };

export function wellFormed(text: string, where: WellFormedWhere): string {
  if (text.isWellFormed()) return text;
  const count = text.match(LONE)?.length ?? 0;
  const at = text.search(LONE);
  try {
    db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'system', 'ai-text', ?)")
      .run(where.projectId ?? null, `AIに送る文（${where.purpose}）に、絵文字の片割れが${count}個あったため、置き換えて送りました（最初は${at + 1}文字目）`);
  } catch {
    // 記録できなくても、置き換えて送る
  }
  return text.toWellFormed();
}

// 文と画像を並べた中身（Claude の content など）の、文の部分だけを置き換える
export function wellFormedParts<T extends { type: string }>(parts: T[], where: WellFormedWhere): T[] {
  return parts.map((p) => (p.type === "text" && typeof (p as { text?: unknown }).text === "string" ? { ...p, text: wellFormed((p as unknown as { text: string }).text, where) } : p));
}

// 文を n 文字（UTF-16 の長さ）以内に切る。絵文字などの2つの部品でできた文字の途中では切らない（片割れを残さない）
// （LPのチェックに渡すツールの中身を、「おめでとうございます🎉」のあとの絵文字の途中で切り、Claude の API に断られた。12/2）
// 戻すのは、切り目で本当に1文字を割るとき（直前が前半・直後が後半）だけ。元から片割れだった文字は消さずに残し、
// 送る直前の置き換え（wellFormed）に任せて経過に残す（入り口を探す記録が漏れないように。PR #283 の ai-review の指摘）
export function sliceText(text: string, n: number): string {
  if (text.length <= n) return text;
  const end = Math.max(0, n);
  const splits = end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end] ?? "");
  return text.slice(0, splits ? end - 1 : end);
}
