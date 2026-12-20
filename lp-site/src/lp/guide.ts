import type { Lp } from "./content";

// 遊ぶ画面だけの短いツール（short）の、遊び方・解説のページ（/p86/guide など。12/20 に運営者が決めた）
// 遊ぶ画面は開いたらすぐ遊べる形のまま変えず、ページを作ったときに書いた遊び方・特徴・よくある質問を、別のページにふつうの文章として載せる
// 載せる中身がないツール・短い形でないツール（ページの中に説明がある）には作らない
export function hasGuide(lp: Pick<Lp, "short" | "tool" | "steps" | "features" | "faq">): boolean {
  return !!lp.tool && !!lp.short && ((lp.steps?.length ?? 0) > 0 || lp.features.length > 0 || lp.faq.length > 0);
}

export const guidePath = (slug: string) => `/${slug}/guide`;
export const guideTitle = (title: string) => `${title}の遊び方・解説`;
