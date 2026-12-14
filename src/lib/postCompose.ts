// リンク付きの投稿の組み立て: 本文 → 空行 → リンク → 空行 → ハッシュタグ（12/14 に運営者が決めた）
// 前は「本文（末尾にハッシュタグ）→ 改行 → リンク」で、ハッシュタグのすぐ下にリンクがあり、タグを押すつもりでリンクを押したり、その逆が起きやすかった
// 本文の末尾に続くハッシュタグだけを後ろへ移す（文の途中の #… は本文のまま）。ハッシュタグがなければ「本文 → 空行 → リンク」
// 画面（下書きの「Xで投稿する」・コピー）でも使うので、サーバーだけの読み込みをしない

// 末尾のハッシュタグの並び（#… が1つ以上、文の最後まで続くもの）。日本語の文は「目指して。#野球」のように、タグの前に空白がないことが多い
const TRAILING_TAGS = /((?:\s*#[^\s#]+)+)\s*$/u;

export function splitTrailingTags(text: string): { body: string; tags: string } {
  const t = text.trim();
  const m = t.match(TRAILING_TAGS);
  if (!m || m.index === undefined) return { body: t, tags: "" };
  const body = t.slice(0, m.index).trim();
  // 本文がハッシュタグだけのときは、移さない（本文が空の投稿にしない）
  if (!body) return { body: t, tags: "" };
  return { body, tags: m[1].trim().split(/\s+/).join(" ") };
}

export function composePost(text: string, link: string): { full: string; linkStart: number } {
  const { body, tags } = splitTrailingTags(text);
  const head = `${body}\n\n`;
  return { full: `${head}${link}${tags ? `\n\n${tags}` : ""}`, linkStart: head.length };
}
