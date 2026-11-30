import { ImageResponse } from "next/og";

// ホーム画面のアイコン（PWA）。画像ファイルを置かず、コードで描く（manifest.ts・icon.tsx・apple-icon.tsx）
// 色は画面のアクセントの色（globals.css の --accent）。端末が角を丸めたり丸く切り抜いたりする（maskable）ので、
// 背景は全面に塗り、文字は中央の6割の内に収める
export const APP_ACCENT = "#2a78d6";
export const APP_BG = "#f5f5f3"; // globals.css の --bg（明るい画面）
export const APP_BG_DARK = "#121211"; // 暗い画面の --bg

// 形: 3社の AI（Claude・GPT・Gemini）を表す3つの丸を三角に置き、下に「LAB」。
// 「AI」の字は、使える字体だと大文字の I が小文字の l に見えるので、字にしない
export function appIcon(px: number): ImageResponse {
  const d = Math.round(px * 0.17); // 丸の直径
  const dot = (extra: Record<string, number> = {}) => <div style={{ width: d, height: d, borderRadius: d, background: "#ffffff", ...extra }} />;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", background: APP_ACCENT }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
          {dot()}
          <div style={{ display: "flex", marginTop: Math.round(px * 0.035) }}>
            {dot()}
            {dot({ marginLeft: Math.round(px * 0.07) })}
          </div>
        </div>
        <div style={{ display: "flex", color: "#ffffff", fontSize: Math.round(px * 0.12), letterSpacing: Math.round(px * 0.012), marginTop: Math.round(px * 0.06), lineHeight: 1 }}>LAB</div>
      </div>
    ),
    { width: px, height: px },
  );
}
