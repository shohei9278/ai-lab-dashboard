import { THEMES, type Lp } from "./content";

// 動くツールを、ホーム画面に置けるアプリ（PWA）にする（docs/design-tool-limits.md の ④。11/29 に運営者が、ツールごとにアプリにすると決めた）
// - ツールのページ（/p72 など）ごとに manifest を出し、ホーム画面のアイコンから、そのツールだけを全画面で開く
// - ホームのアイコンから開いた訪問には ?s=home を付けて数える（「ホームに置いた人が、また来たか」を見るため。ダッシュボードの channels.ts）
// - アイコンの絵は、ツールの名前と色から作る（/<slug>/app-icon/<大きさ>）
// - 限界: アプリの範囲（scope）はパスの前方一致なので、/p72 のアプリの範囲に /p720 も入る（アプリの中で「ほかの遊び」から /p720 に移ると、アプリの中で開く）。
//   範囲を1つのページに絞るにはツールのページの URL の形（/p72/）を変えることになるので、今は変えない（PR #247 の ai-review の指摘。運営者が決めた）
// 外部のライブラリを読み込まない（公開サイトの画面とサーバーの両方から読む）

export const APP_SOURCE = "home";
export const APP_ICON_SIZES = [192, 512] as const;
export const APPLE_ICON_SIZE = 180;
export const appIconSizeOk = (n: number) => (APP_ICON_SIZES as readonly number[]).includes(n) || n === APPLE_ICON_SIZE;

// ホーム画面のアイコンの下に出す短い名前（端末によっては12文字くらいで切れる）
// 見た目の文字（絵文字や結合文字を1つとして）で数えて切る（絵文字の途中で切らない。PR #247 の ai-review の指摘）
const chars = (t: string): string[] => typeof Intl !== "undefined" && "Segmenter" in Intl
  ? [...new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(t)].map((x) => x.segment)
  : [...t];
export function appShortName(title: string): string {
  const c = chars(title);
  return c.length <= 12 ? title : `${c.slice(0, 11).join("")}…`;
}
// アイコンの真ん中に出す文字（名前の最初の2文字）
export const appIconText = (title: string) => chars(title.replace(/[\s「」『』()（）【】]/g, "")).slice(0, 2).join("") || "?";
// ツールの色（明るい画面の色）
export function appColors(lp: Pick<Lp, "design">): { accent: string; soft: string } {
  const theme = lp.design?.theme && lp.design.theme in THEMES ? THEMES[lp.design.theme] : THEMES.trust;
  return { accent: theme.accent[0], soft: theme.soft[0] };
}

export type AppManifest = {
  id: string; name: string; short_name: string; description: string; start_url: string; scope: string;
  display: "standalone"; background_color: string; theme_color: string; lang: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
};

export function appManifest(slug: string, version: number, title: string, lp: Pick<Lp, "design" | "subheadline">): AppManifest {
  const c = appColors(lp);
  return {
    id: `/${slug}`,
    name: title,
    short_name: appShortName(title),
    description: lp.subheadline,
    start_url: `/${slug}?s=${APP_SOURCE}`,
    scope: `/${slug}`,
    display: "standalone",
    background_color: c.soft,
    theme_color: c.accent,
    lang: "ja",
    // 作り直すと色や名前が変わるので、版の番号を付けて、前の版のアイコンがキャッシュから出ないようにする
    icons: APP_ICON_SIZES.map((n) => ({ src: `/${slug}/app-icon/${n}?v=${version}`, sizes: `${n}x${n}`, type: "image/png", purpose: "any" })),
  };
}
