// 遊んだ人がシェアするときの文の組み立て（12/14 に運営者が決めた）
// - 本文は、ツールが知らせた結果の一文（labShare）。なければ、紹介ページのシェアの文
//   前は「結果の一文 → 改行 → シェアの文」とつなぎ、両方の末尾のハッシュタグが2回・真ん中にも入っていた（#101 で運営者が見つけた）
// - ハッシュタグは、両方の文の末尾から集めて、同じものは1つにし、最後にまとめる
// - X の投稿は「本文 → 空行 → リンク → 空行 → ハッシュタグ」（ハッシュタグとリンクを離して、押し間違いを減らす。ダッシュボードの postCompose.ts と同じ並び）
// - OS の共有（Web Share）は、本文とハッシュタグを text、リンクを url で渡す（並びは共有先のアプリが決める）

// 末尾のハッシュタグの並び（#… が1つ以上、文の最後まで続くもの）。日本語の文は「目指して。#野球」のように、タグの前に空白がないことが多い
const TRAILING_TAGS = /((?:\s*#[^\s#]+)+)\s*$/u;

export function splitTags(text: string): { body: string; tags: string[] } {
  const t = text.trim();
  const m = t.match(TRAILING_TAGS);
  if (!m || m.index === undefined) return { body: t, tags: [] };
  const body = t.slice(0, m.index).trim();
  // 本文がタグだけのときは、本文のまま（本文が空のシェアにしない）
  if (!body) return { body: t, tags: [] };
  return { body, tags: m[1].trim().split(/\s+/) };
}

export type SharePost = { body: string; tags: string; x: string; share: { text: string; url: string } };

export function composeShare(resultLine: string, shareText: string, url: string): SharePost {
  const r = splitTags(resultLine);
  const s = splitTags(shareText);
  const body = r.body || s.body;
  const tags = [...new Set([...r.tags, ...s.tags])].join(" ");
  const x = [body, url, tags].filter(Boolean).join("\n\n");
  return { body, tags, x, share: { text: tags ? `${body}\n\n${tags}` : body, url } };
}

// X の投稿画面の URL（リンクも本文に入れて渡す。url で別に渡すと、X が本文の最後（ハッシュタグの後ろ）に付けるため）
export const xIntentUrl = (post: SharePost) => `https://x.com/intent/post?text=${encodeURIComponent(post.x)}`;
