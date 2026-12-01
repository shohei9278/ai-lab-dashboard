// ツールで使ってよいライブラリ（12/1 に運営者が決めた。作れる遊びの幅を広げるため）
// - ツールの枠は外とつながないまま（CSP は変えない）。ライブラリは、決まった版をこのリポジトリに置き（libs/<名前>.ts。scripts/vendor-tool-libs.mts が npm から取る）、
//   ツールが <script type="application/json" id="lab-libs">["matter"]</script> で名前を書いたときだけ、ページの側が枠の中のツールより前に埋め込む
// - 埋め込むのは、使うツールのときだけ（ページを開くたびに全部を読み込まないよう、名前ごとに分けて読み込む）
// - detect: ツールのコードがそのライブラリを使っているかの目安（lab-libs に書き忘れたのを、公開前のチェックで止めるため）
// - sha256: 置いた中身の印。中身が変わったら、テスト（tests/toolLibs.test.ts）が止める（手で書き換えた・取り直して中身が変わったのを見落とさないため）
// - 一覧にないライブラリは使えない。使いたかったものは、アイデアの lib_wish・ツールの lab-lib-wish に書いてもらい、多いものから運営者が足すかを決める（libWishes.ts）
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

export const TOOL_LIBS = {
  matter: {
    npm: "matter-js", version: "0.20.0", file: "build/matter.min.js", license: "MIT", global: "Matter",
    use: "2D の物理（積む・落とす・転がす・ぶつける）。window.Matter（Engine・Bodies・Composite・Runner など）。描画は自分の canvas に書くか Matter.Render を使う",
    sha256: "de9fecc65191785a65fd69fcc4abdcf2eab3ca5d70e2ccb90613ceaed81baee1",
    detect: /\bMatter\s*\.\s*(Engine|Bodies|Body|Composite|World|Runner|Render|Events|Mouse|MouseConstraint|Constraint|Vector|Query)\b/,
  },
  confetti: {
    npm: "canvas-confetti", version: "1.9.3", file: "dist/confetti.browser.js", license: "ISC", global: "confetti",
    use: "紙吹雪の演出。window.confetti。枠の中では作業用のスレッドを使えないので、confetti.create(自分の canvas, { resize: true, useWorker: false }) で作ったものを呼ぶ",
    sha256: "eba517b593a5ef91122e9a33b35d61a65ea56ddc47eea80c3621e98bbf551ae9",
    detect: /\bwindow\s*\.\s*confetti\b|\bconfetti\s*\.\s*create\s*\(/,
  },
  noise: {
    npm: "simplex-noise", version: "2.4.0", file: "simplex-noise.js", license: "MIT", global: "SimplexNoise",
    use: "なめらかな乱数（地形・雲・揺れ・模様）。new window.SimplexNoise(乱数の関数) で作り、noise2D(x, y)・noise3D(x, y, z) を呼ぶ",
    sha256: "803fb46571116009af19e1434b0d46c50ca23e8ea4fb2b508644742e9797d2b4",
    detect: /\bSimplexNoise\b/,
  },
} as const;
export type ToolLibName = keyof typeof TOOL_LIBS;
export const TOOL_LIB_NAMES = Object.keys(TOOL_LIBS) as ToolLibName[];
export const isToolLibName = (v: unknown): v is ToolLibName => typeof v === "string" && Object.hasOwn(TOOL_LIBS, v);
// 1つのツールで使えるライブラリの数（埋め込む量を抑える）
export const TOOL_LIBS_MAX = 3;

// ツールが書いたライブラリの名前を読む（<script type="application/json" id="lab-libs">[名前, …]</script>。1つだけ）
// names: 使えるもの（重ならない・書いた順）。unknown: 一覧にない名前。error: 書き方が違う（読めない・配列でない・2つある・多すぎる）
const LIBS_TAG = /<script\b[^>]*\bid\s*=\s*["']lab-libs["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
export function toolLibNames(html: string): { names: ToolLibName[]; unknown: string[]; error: string | null } {
  const found = [...html.matchAll(LIBS_TAG)];
  if (!found.length) return { names: [], unknown: [], error: null };
  if (found.length > 1) return { names: [], unknown: [], error: "使うライブラリ（lab-libs）が2つ以上書かれている（1つにまとめる）" };
  if (!/\btype\s*=\s*["']application\/json["']/i.test(found[0][0])) return { names: [], unknown: [], error: "使うライブラリ（lab-libs）は <script type=\"application/json\"> で書く" };
  let v: unknown;
  try { v = JSON.parse(found[0][1]); } catch { return { names: [], unknown: [], error: "使うライブラリ（lab-libs）が JSON として読めない" }; }
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return { names: [], unknown: [], error: "使うライブラリ（lab-libs）は名前の配列で書く（例: [\"matter\"]）" };
  const uniq = [...new Set(v.map((x) => x.trim()))];
  const names = uniq.filter(isToolLibName);
  const unknown = uniq.filter((x) => !isToolLibName(x));
  if (names.length > TOOL_LIBS_MAX) return { names: [], unknown, error: `使うライブラリは${TOOL_LIBS_MAX}つまで` };
  return { names, unknown, error: null };
}

// ライブラリの中身を読み込む（名前ごとに分けて読み込むので、使わないツールのページには入らない）
const LOADERS: Record<ToolLibName, () => Promise<{ default: string }>> = {
  matter: () => import("./libs/matter"),
  confetti: () => import("./libs/confetti"),
  noise: () => import("./libs/noise"),
};
export async function loadToolLibs(names: readonly ToolLibName[]): Promise<Partial<Record<ToolLibName, string>>> {
  const out: Partial<Record<ToolLibName, string>> = {};
  for (const n of names) out[n] = (await LOADERS[n]()).default;
  return out;
}
// ツールの HTML に書かれたライブラリを読み込む（書き方が違う・一覧にない名前は読み込まない。チェックは staticToolIssues が止める）
export async function libsForHtml(html: string): Promise<Partial<Record<ToolLibName, string>> | undefined> {
  const { names } = toolLibNames(html);
  return names.length ? loadToolLibs(names) : undefined;
}

// 枠の中に埋め込む <script>（中身は1行。先頭に名前・版・著作権・ライセンスのコメントが付いている）
// 改行を足さない（枠の中のエラーの行の番号を、ツールの HTML の行と合わせているため。toolHtml.ts）
// ライブラリの中の </script で枠のスクリプトが閉じないように書き換える（JS としては同じ意味）
export function libScripts(libs: Partial<Record<ToolLibName, string>> | undefined): string {
  if (!libs) return "";
  return TOOL_LIB_NAMES.filter((n) => typeof libs[n] === "string")
    .map((n) => `<script>${libs[n]!.replace(/<\/script/gi, "<\\/script")}</script>`)
    .join("");
}
