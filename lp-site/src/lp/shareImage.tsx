import { THEMES, type Lp } from "./content";

// SNSにURLを貼ったときに出る画像（1200×630）。LPのテーマ色と見出しから作る（AIは呼ばない）
// 公開サイトの一覧のカードにも同じ画像を使う。動くツールは、イラストの代わりに本物の画面（何も押す前の1画面）をスマホの枠に入れて右に置く
export const SHARE_SIZE = { width: 1200, height: 630 };

// 画像に使う文字だけを Google Fonts から取り出す（日本語のフォントは大きいので、使う文字だけにする）
export async function loadJapaneseFont(text: string, weight: 400 | 700): Promise<ArrayBuffer | null> {
  try {
    const chars = [...new Set(text)].join("");
    const css = await (await fetch(`https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@${weight}&text=${encodeURIComponent(chars)}`)).text();
    const url = css.match(/src: url\((.+?)\) format\('(opentype|truetype)'\)/)?.[1];
    return url ? await (await fetch(url)).arrayBuffer() : null;
  } catch {
    return null;
  }
}

// バナーの題名に使う太い字（Dela Gothic One）。使う文字だけを取り出す。読めなければ null（ふつうの太字で出す）
export async function loadDisplayFont(text: string): Promise<ArrayBuffer | null> {
  try {
    const chars = [...new Set(text)].join("");
    const css = await (await fetch(`https://fonts.googleapis.com/css2?family=Dela+Gothic+One&text=${encodeURIComponent(chars)}`)).text();
    const url = css.match(/src: url\((.+?)\) format\('(opentype|truetype)'\)/)?.[1];
    return url ? await (await fetch(url)).arrayBuffer() : null;
  } catch {
    return null;
  }
}

// 動くツールのバナー（題名を大きく、遊んだ結果の画面を右に置く形）にするか。画面の写真がないツールは、今までどおりの形
export const usesToolBanner = (lp: Lp) => !!lp.tool && !!(lp.play || lp.shot);

// バナーの題名と一言。「石割りガチャ ― その石ころの中に…」のような名前は「―」の前を題名に、後ろを一言にする（後ろがなければ見出し）
// 区切りは最初の「―」だけ（一言の中の「―」は残す）
export function bannerText(lp: Lp, title: string) {
  const at = title.search(/[―—]/);
  const name = (at < 0 ? title : title.slice(0, at)).trim(), sub = at < 0 ? "" : title.slice(at + 1).trim();
  return { name: name || title.trim(), catch: sub || lp.headline };
}

// バナーの題名の行分け。「、」の後ろで分け、それでも長い行（10文字以上）は、漢字とカタカナの境目のうち真ん中に近い所で分ける
// （ひらがな・英数字の中や、その境目では分けない。「破って」のような言葉の途中で切れないように）。3行を超えたら、残りを3行目につなげる（題名は捨てない）
// カタカナは文字と長音（ー）だけ。中点（・）などの記号はカタカナに数えない（記号の前で行が分かれないように）
const kind = (c: string) => (/[\u30a1-\u30fa\u30fc]/.test(c) ? "kata" : /[\u4e00-\u9fff]/.test(c) ? "kanji" : "other");
export function bannerLines(name: string): string[] {
  const out: string[] = [];
  for (const part of name.split(/(?<=、)/).map((x) => x.trim()).filter(Boolean)) {
    const chars = [...part];
    if (chars.length < 10) { out.push(part); continue; }
    let cut = -1;
    for (let i = 1; i < chars.length; i++) {
      const a = kind(chars[i - 1]), b = kind(chars[i]);
      if (a !== b && a !== "other" && b !== "other" && (cut < 0 || Math.abs(i - chars.length / 2) < Math.abs(cut - chars.length / 2))) cut = i;
    }
    if (cut > 0) out.push(chars.slice(0, cut).join(""), chars.slice(cut).join(""));
    else out.push(part);
  }
  return out.length > 3 ? [...out.slice(0, 2), out.slice(2).join("")] : out;
}
// 題名の字の大きさ。いちばん長い行が、左の欄（幅 約640px。縁取りと傾きの分を引いた 620px）に収まる大きさにする。分けられない長い行も、下限を設けずに収まるまで小さくする
export const bannerFontSize = (lines: string[], width = 620) => Math.min(116, Math.floor(width / Math.max(1, ...lines.map((x) => [...x].length))));

// 左の欄の高さ（上の余白と、下のサイト名の行を除いた所）に、題名と一言の帯が収まるよう、字の大きさを決める（PR #370 の ai-review の指摘）
// 帯の行数は、1文字を字の大きさ1つ分として数える。帯が3行を超えるときは、帯の字を小さくする
export const BANNER_COL_H = 630 - 40 - 80;
// 帯の字は 20px までしか小さくしない（読めなくなるため）。20px でも3行を超える一言は、3行に入る所で切って「…」を付ける（PR #374 の ai-review の指摘）
export function bannerSizes(lines: string[], band: string, colW: number, wantBand: number): { title: number; band: number; text: string } {
  const inner = Math.max(1, colW - 36);
  const bandLines = (len: number, f: number) => Math.max(1, Math.ceil((len * f) / inner));
  const chars = [...band];
  let bandSize = wantBand;
  while (bandSize > 20 && bandLines(chars.length, bandSize) > 3) bandSize -= 2;
  const max = Math.floor(inner / bandSize) * 3;
  const text = chars.length > max ? chars.slice(0, Math.max(1, max - 1)).join("") + "…" : band;
  const bandH = bandLines([...text].length, bandSize) * bandSize * 1.4 + 16;
  const byHeight = Math.floor((BANNER_COL_H - bandH - 36) / (Math.max(1, lines.length) * 1.15));
  return { title: Math.max(12, Math.min(bannerFontSize(lines, colW - 20), byHeight)), band: bandSize, text };
}

export function shareImageText(lp: Lp, title: string, siteName: string) {
  const label = lp.tool ? "無料・登録不要ですぐ使えます" : "事前登録受付中";
  return { title, headline: lp.headline, badge: lp.design?.badge ?? "", label, siteName };
}

// result: 結果つきでシェアされたときの結果の名前。あれば見出しの代わりに大きく出す
// シェア画像に使うフォント（使う文字だけ）。ツールのバナーでは、題名の太い字も読む
export async function shareFonts(lp: Lp, title: string, siteName: string, result?: string) {
  const t = shareImageText(lp, title, siteName);
  const banner = usesToolBanner(lp) ? bannerText(lp, title) : null;
  const text = Object.values(t).join("") + (banner ? banner.name + banner.catch + "｜無料・登録なし" : "") + (result ? result + "結果は「」" : "");
  const [regular, bold, display] = await Promise.all([loadJapaneseFont(text, 400), loadJapaneseFont(text, 700), banner ? loadDisplayFont(banner.name) : null]);
  return [
    ...(regular ? [{ name: "NotoSansJP", data: regular, weight: 400 as const, style: "normal" as const }] : []),
    ...(bold ? [{ name: "NotoSansJP", data: bold, weight: 700 as const, style: "normal" as const }] : []),
    ...(display ? [{ name: "Dela", data: display, weight: 700 as const, style: "normal" as const }] : []),
  ];
}

// 動くツールのバナー（12/9 に運営者が決めた。題名と遊んでいる画面で、何の遊びかがすぐ分かるように）
// - 背景: 遊んだ結果の画面をぼかしたもの（ダッシュボードが作って上げる）。まだなければテーマの色
// - 左: 題名をロゴのように大きく（行の分け方は bannerLines）、その下に一言（結果つきのシェアでは、結果の名前）
// - 右: 遊んだ結果の画面。まだなければ、何も押す前の1画面
function ToolBanner({ lp, title, siteName, result }: { lp: Lp; title: string; siteName: string; result?: string }) {
  const theme = THEMES[lp.design?.theme ?? "trust"];
  const accent = theme.accent[0];
  const b = bannerText(lp, title);
  const lines = bannerLines(b.name);
  const card = lp.play?.card ?? lp.shot!;
  // 遊んだ結果の画面は、縦横の比を変えずに全部見せる（端の得点や結果の文字を切らないように。PR #370 の ai-review の指摘）
  // 何も押す前の1画面は縦に長いページ全体の写真のこともあるので、今までどおり幅に合わせて上から見せる
  const sh = 560;
  const sw = lp.play ? Math.min(420, Math.round((sh * card.width) / card.height)) : 330;
  // 左の欄の幅は、右の画面の枠（傾けた分を含む）にかからない所まで（長い一言の帯が枠の下に入らないように。PR #370 の ai-review の指摘）
  const colW = 1200 - 70 - (sw + 20) - 20 - 24 - 64;
  const band = result ? `結果は「${result}」` : b.catch;
  const sizes = bannerSizes(lines, band, colW, result ? 34 : 30);
  const size = sizes.title;
  // 縁取り（影を8方向に重ねる）と、下に落とす影
  const w = 5;
  const outline = [[-w, 0], [w, 0], [0, -w], [0, w], [-w, -w], [w, -w], [-w, w], [w, w]].map(([x, y]) => `${x}px ${y}px 0 ${accent}`).join(", ") + `, 0 ${w * 2 + 4}px ${w * 3}px rgba(0,0,0,0.45)`;
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", overflow: "hidden", background: `linear-gradient(135deg, ${accent} 0%, #111111 100%)`, fontFamily: "NotoSansJP" }}>
      {lp.play ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={lp.play.bg.url} alt="" width={1200} height={630} style={{ position: "absolute", left: 0, top: 0, objectFit: "cover" }} />
      ) : null}
      <div style={{ position: "absolute", left: 0, top: 0, width: 1200, height: 630, display: "flex", background: "linear-gradient(90deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.15) 60%, rgba(0,0,0,0) 100%)" }} />
      <div style={{ position: "absolute", left: 64, top: 40, height: BANNER_COL_H, width: colW, display: "flex", flexDirection: "column", justifyContent: "center", gap: 18 }}>
        <div style={{ display: "flex", flexDirection: "column", fontFamily: "Dela, NotoSansJP", fontWeight: 700, fontSize: size, lineHeight: 1.15, color: "#ffffff", textShadow: outline, transform: "rotate(-3deg)" }}>
          {lines.map((x, i) => <div key={i} style={{ display: "flex" }}>{x}</div>)}
        </div>
        <div style={{ display: "flex", alignSelf: "flex-start", maxWidth: colW, fontSize: sizes.band, fontWeight: 700, color: "#111111", background: "#ffe14d", padding: "8px 18px", borderRadius: 10, marginTop: 18 }}>{sizes.text}</div>
      </div>
      <div style={{ position: "absolute", right: 70, top: 35, width: sw + 20, height: sh + 20, display: "flex", padding: 10, background: "#ffffff", borderRadius: 28, transform: "rotate(4deg)", boxShadow: "0 18px 40px rgba(0,0,0,0.5)" }}>
        {/* 遊んだ結果の画面は、角を丸めて切らず、縦横の比のまま全部見せる。何も押す前の1画面は、今までどおり幅に合わせて上から見せる */}
        <div style={{ display: "flex", width: sw, height: sh, borderRadius: lp.play ? 0 : 20, overflow: "hidden", background: "#ffffff" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={card.url} alt="" width={sw} height={sh} style={lp.play ? { objectFit: "contain" } : { objectFit: "cover", objectPosition: "top" }} />
        </div>
      </div>
      <div style={{ position: "absolute", left: 64, bottom: 22, display: "flex", fontSize: 22, fontWeight: 700, color: "rgba(255,255,255,0.85)" }}>{`${siteName}｜無料・登録なし`}</div>
    </div>
  );
}

export function ShareImage({ lp, title, siteName, result }: { lp: Lp; title: string; siteName: string; result?: string }) {
  if (usesToolBanner(lp)) return <ToolBanner lp={lp} title={title} siteName={siteName} result={result} />;
  const theme = THEMES[lp.design?.theme ?? "trust"];
  const accent = theme.accent[0];
  const soft = theme.soft[0];
  const t = shareImageText(lp, title, siteName);
  const shot = lp.tool ? lp.shot : undefined;
  const ill = shot ? undefined : lp.design?.illustration;
  // 見出しが長いときは文字を小さくする（イラストや画面があるときは幅が狭くなるので、さらに小さく）
  const narrow = !!(ill || shot);
  const size = narrow ? (t.headline.length > 26 ? 42 : t.headline.length > 16 ? 50 : 58) : t.headline.length > 34 ? 52 : t.headline.length > 22 ? 62 : 72;
  // 画面は、スマホの枠に幅を合わせて上から見せる（縦に長いページ全体の写真でも、上の部分が出る）
  const screenW = 276;
  const screenH = shot ? Math.round((screenW * shot.height) / shot.width) : 0;
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: `linear-gradient(135deg, ${soft} 0%, #ffffff 70%)`, fontFamily: "NotoSansJP", color: "#111111", padding: shot ? "64px 400px 64px 72px" : "64px 72px", position: "relative", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        <div style={{ display: "flex", fontSize: shot ? 24 : 30, fontWeight: 700, color: accent }}>{t.title}</div>
        {t.badge ? (
          <div style={{ display: "flex", flexShrink: 0, whiteSpace: "nowrap", fontSize: shot ? 20 : 24, fontWeight: 700, color: "#ffffff", background: accent, borderRadius: 999, padding: "6px 18px" }}>{t.badge}</div>
        ) : null}
      </div>
      <div style={{ display: "flex", flex: 1, alignItems: "center", gap: 40 }}>
        {result ? (
          <div style={{ display: "flex", flex: 1, flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", fontSize: 34, fontWeight: 700, color: "#444444" }}>結果は</div>
            <div style={{ display: "flex", fontSize: Math.round((result.length > 16 ? 56 : result.length > 10 ? 68 : 84) * (shot ? 0.75 : 1)), fontWeight: 700, lineHeight: 1.2, color: accent }}>「{result}」</div>
          </div>
        ) : (
          <div style={{ display: "flex", flex: 1, fontSize: size, fontWeight: 700, lineHeight: 1.3, letterSpacing: "-0.01em" }}>{t.headline}</div>
        )}
        {ill ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={ill.url} alt="" width={450} height={300} style={{ borderRadius: 24, objectFit: "cover" }} />
        ) : null}
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", fontSize: 28, fontWeight: 700, color: "#ffffff", background: accent, borderRadius: 14, padding: "12px 26px" }}>{t.label}</div>
        <div style={{ display: "flex", fontSize: 26, color: "#555555" }}>{t.siteName}</div>
      </div>
      <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 14, background: accent, display: "flex" }} />
      {shot ? (
        // 下の端からはみ出すように置き、スマホを手前に出したように見せる
        <div style={{ position: "absolute", right: 72, top: 56, width: screenW + 24, height: 660, display: "flex", padding: 12, background: "#111111", borderRadius: 48 }}>
          <div style={{ display: "flex", width: screenW, height: 636, borderRadius: 36, overflow: "hidden", background: "#ffffff" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={shot.url} alt="" width={screenW} height={screenH} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
