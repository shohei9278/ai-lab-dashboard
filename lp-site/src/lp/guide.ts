import type { Lp } from "./content";

// 遊ぶ画面だけの短いツール（short）の、遊び方・解説のページ（/p86/guide など。12/20 に運営者が決めた）
// 遊ぶ画面は開いたらすぐ遊べる形のまま変えず、ページを作ったときに書いた遊び方・特徴・よくある質問を、別のページにふつうの文章として載せる
// 載せる中身がないツール・短い形でないツール（ページの中に説明がある）には作らない
export function hasGuide(lp: Pick<Lp, "short" | "tool" | "steps" | "features" | "faq">): boolean {
  return !!lp.tool && !!lp.short && ((lp.steps?.length ?? 0) > 0 || lp.features.length > 0 || lp.faq.length > 0);
}

// 小さなカードに出す短い名前（「本番一発テーブルクロス引き ― 弁償額0円で引き抜けるか」の「―」より前）。前後に空白のある「―」「—」で分ける
// 分けた前が短すぎる・なにもないときは、名前をそのまま使う
// 区切りがないときは、名前をそのまま返す。長さは文字の数で見る（絵文字1つを2文字と数えない。PR #506 の ai-review の指摘）
export function shortTitle(title: string): string {
  const parts = title.split(/\s+[―—]\s+/);
  if (parts.length < 2) return title;
  const head = parts[0].trim();
  return [...head].length >= 2 ? head : title;
}

export const guidePath = (slug: string) => `/${slug}/guide`;
export const guideTitle = (title: string) => `${title}の遊び方・解説`;
