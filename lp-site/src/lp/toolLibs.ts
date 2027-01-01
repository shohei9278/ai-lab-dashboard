// ツールで使ってよいライブラリ（12/1 に運営者が決めた。作れる遊びの幅を広げるため）
// - ツールの枠は外とつながないまま（CSP は変えない）。ライブラリは、決まった版をこのリポジトリに置き（libs/<名前>.ts。scripts/vendor-tool-libs.mts が npm から取る）、
//   ツールが <script type="application/json" id="lab-libs">["matter"]</script> で名前を書いたときだけ、ページの側が枠の中のツールより前に埋め込む
// - 埋め込むのは、使うツールのときだけ（ページを開くたびに全部を読み込まないよう、名前ごとに分けて読み込む）
// - 使っているかの目安（lab-libs に書き忘れたのを、公開前のチェックで止めるため。PR #276 の ai-review の指摘で分けた）:
//   globalRef: window.名前 で使っている（いつも使っているとみなす）。bare: 修飾なしの名前で使っている（前に . が付いた別のものの同じ名前は見ない）。
//   local: 同じ名前をツールが自分で作った（あれば bare だけでは使っているとみなさない）。漏れても、公開前の自動テスト（ブラウザ）で「定義されていない」エラーとして見つかる
// - sha256: 置いた中身の印。中身が変わったら、テスト（tests/toolLibs.test.ts）が止める（手で書き換えた・取り直して中身が変わったのを見落とさないため）
// - 一覧にないライブラリは使えない。使いたかったものは、アイデアの lib_wish・ツールの lab-lib-wish に書いてもらい、多いものから運営者が足すかを決める（libWishes.ts）
// idea: アイデア出しの AI に、どんな遊びに向いているかを伝える一言（使うと面白くなる案で、solution に使い方を書いてもらうため。12/3 に運営者が決めた）
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

// 3D を使う基準。アイデア出し（idea）と、設計書・作る側（use）に、同じ文を渡す（PR #360 の ai-review の指摘。片方にだけ書いた基準が、設計書を書く AI に届いていなかった）
const USE_3D = "奥行き・質感・光・壊れ方などの本物らしさが売りになるなら、動きが横や縦の一方向だけの遊びでも使う。文・当たった驚き・データが売りのものや、飾りだけのためには使わない";
export const TOOL_LIBS = {
  matter: {
    npm: "matter-js", version: "0.20.0", file: "build/matter.min.js", license: "MIT", global: "Matter",
    idea: "物を積む・倒す・落とす・転がす・ぶつける遊び（本物の重さや跳ね返りで動く）",
    use: "2D の物理（積む・落とす・転がす・ぶつける）。window.Matter（Engine・Bodies・Composite・Runner など）。描画は自分の canvas に書くか Matter.Render を使う",
    sha256: "7fbf5a984d578e43dfe1fec61a822e22ebffda16222004cb16fc01359f84af6a",
    globalRef: /\bwindow\s*\.\s*Matter\b/,
    bare: /(?<![.\w$])Matter\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+Matter\b/,
  },
  // 2D の物理のもう1つ（12/25 に運営者が決めた）。Box2D を JavaScript に移したもの。matter より、積んだ物が崩れにくく、速い物がすり抜けにくく（bullet）、
  // 止まった物が眠る（止まったかを決めやすい）。積む・重ねる・投げる・弾く遊びで、同じ操作なら同じ結果にするため。配る版は UMD（window.planck）
  planck: {
    npm: "planck", version: "1.5.1", file: "dist/planck.min.js", license: "MIT", global: "planck", licenseFile: "LICENSE.txt",
    idea: "物を高く積む・ぎりぎりで重ねる・投げて当てる・弾いて入れる遊び（崩れ方とすり抜けない当たりが本物らしく、腕で結果が変わる）",
    use: "2D の物理（Box2D。積む・重ねる・投げる・弾く）。window.planck（World・Vec2・Box・Circle・Polygon・Edge など）。matter より積んだ物が安定し、速い物は bullet: true ですり抜けない（当たって跳ねる形だけ。センサーは、前と今の位置を結んだ線で通ったかを見る）。world.step(1 / 60) を決まった刻みで呼び、止まった物は body.isAwake() が false になる。長さの単位はメートル（1単位を30〜50px で描く）。描画は自分の canvas に書く",
    sha256: "ea51c1a2929e8d0a542056cb1a1ca8e949fa2ab2696684cb68a25354d210acf9",
    globalRef: /\bwindow\s*\.\s*planck\b/,
    bare: /(?<![.\w$])planck\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+planck\b/,
  },
  confetti: {
    npm: "canvas-confetti", version: "1.9.3", file: "dist/confetti.browser.js", license: "ISC", global: "confetti", light: true,
    idea: "当たり・クリア・結果が出た瞬間の演出",
    use: "紙吹雪の演出。window.confetti。枠の中では作業用のスレッドを使えないので、confetti.create(自分の canvas, { resize: true, useWorker: false }) で作ったものを呼ぶ",
    sha256: "230474c8b50d1b767e47da028111c2a38991eb0b2d5ee61ea9a9ec31af65cf77",
    globalRef: /\bwindow\s*\.\s*confetti\b/,
    bare: /(?<![.\w$])confetti\s*(?:\(|\.\s*create\b)/,
    // AI が自分で同じ名前の関数・変数・メソッドを作ることがある（そのときの修飾なしの confetti(...) は、ライブラリとみなさない）
    local: /\bfunction\s+confetti\b|\b(?:var|let|const)\s+confetti\b|(?<![.\w$])confetti\s*=(?!=)|(?<![.\w$])confetti\s*\([^)]*\)\s*\{|(?<![.\w$])confetti\s*:/,
  },
  noise: {
    npm: "simplex-noise", version: "2.4.0", file: "simplex-noise.js", license: "MIT", global: "SimplexNoise", light: true,
    // 中に含まれる乱数の作り方（Alea）の作者の表示（simplex-noise.js の中のコメントにある。PR #276 の ai-review の指摘）
    notices: ["Includes Alea (seedable random number generator) by Johannes Baagøe, 2010, MIT License"],
    idea: "地形・雲・波・揺れ・模様などが、1回ずつ違う形で自然に動く遊び",
    use: "なめらかな乱数（地形・雲・揺れ・模様）。new window.SimplexNoise(乱数の関数) で作り、noise2D(x, y)・noise3D(x, y, z) を呼ぶ",
    sha256: "42d19d8414cdb683f03d1866fbfe8c8a374bccd39d7d203f5c3e3e60e8ae9cfc",
    globalRef: /\bwindow\s*\.\s*SimplexNoise\b/,
    bare: /(?<![.\w$])SimplexNoise\b/,
    local: /\b(?:var|let|const|function|class)\s+SimplexNoise\b/,
  },
  // 3D（12/3 に運営者が決めた。12/1 に「重いので、3D の案が出たときに足す」としていたもの）。重いので、使うツールのページにだけ埋め込む
  // npm の版には、window.THREE を作るファイル（UMD）がもうないので、CommonJS の版（build/three.cjs）を包んで window.THREE にする（wrap: "cjs"。scripts/vendor-tool-libs.mts）
  // 3D の物理は、下の cannon（12/8 に足した）
  three: {
    npm: "three", version: "0.170.0", file: "build/three.cjs", license: "MIT", global: "THREE", wrap: "cjs",
    // 使う基準は、アイデア出し（idea）・設計書と作る側（use）・設計書の作り方の選び方（loop.ts の momentRule）で同じにする（PR #302 の ai-review の指摘）
    // 前は「3D が遊びの中心のときだけ（2D の遊びの一部だけを立体にする案には使わない）」だった。#90（テーブルクロス引き）は、割れ方と質感が売りなのに、
    // AI が「動きはほぼ横一方向」を理由に平面を選んだ。動きの向きではなく、何が売りかで決めさせる（12/8 に運営者が決めた）
    idea: `立体・光・影で見せる遊び（回して眺める・奥へ進む・本物らしい物を触る・壊す など）。${USE_3D}`,
    use: `3D の描画（立体・光・影・カメラ）。window.THREE（Scene・PerspectiveCamera・WebGLRenderer・Mesh・各種 Geometry と Material・光など）。自分の canvas に WebGLRenderer で描き、スマホの幅と画面の向きの変化に合わせて大きさを直す。ES モジュールの import や、examples の追加の部品（OrbitControls・GLTFLoader など）は使えない。外のモデルや画像は読み込めないので、形はコードで作る。物理は入っていない（要るなら cannon と一緒に使う）。WebGL を使えない端末・ブラウザもあり、そのとき new THREE.WebGLRenderer は例外を投げるので、try で囲み、失敗したら「この端末・ブラウザでは3Dの画面を表示できません」と画面に出して、どのボタンを押しても止まらないようにする（#102 で、来た人の画面で止まっていた）。重い（約70万文字）。${USE_3D}`,
    sha256: "648a309420df7db82bcaecddbc3e4382e51ae4edf95354d723c36447b777e4ef",
    globalRef: /\bwindow\s*\.\s*THREE\b/,
    // matter と同じく、分割代入（const { Scene } = THREE;）や別名（var T = THREE;）も見つける（PR #296 のレビューで見つけた）
    bare: /(?<![.\w$])THREE\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+THREE\b/,
  },
  // 3D の物理（12/8 に運営者が決めた）。#90（テーブルクロス引き）の設計書で、AI が「three には物理がない」ことを理由に、4回とも平面を選んだ。
  // 使えるようにして公開し、反応で判断する。描画は three がするので、一緒に使う。WebAssembly の物理（rapier など）は、枠の決まり（CSP）で動かないので選ばない
  // 数の目安は、12/8 に本番（GPU なし）で測った: 食器が割れる場面（影あり）で、破片を含めて約170個なら1秒に約38コマ、約480個なら約24コマ（物理の計算だけで1コマ約14ミリ秒）。スマホの実機では測っていない
  // CommonJS の版は Node 専用（require がある）で、枠の中で止まるので、ブラウザ向けの ES モジュールの版を包む（wrap: "esm"）
  cannon: {
    npm: "cannon-es", version: "0.20.0", file: "dist/cannon-es.js", license: "MIT", global: "CANNON", wrap: "esm",
    idea: "立体の物が崩れる・倒れる・転がる・割れて散らばる遊び（重さと奥行きのある壊れ方。three と一緒に使う）",
    use: "3D の物理（落ちる・倒れる・転がる・ぶつかる・積む）。window.CANNON（World・Body・Box・Sphere・Cylinder・Plane・ContactMaterial など）。描画はしないので、three と一緒に lab-libs に書き、毎コマ world.fixedStep() のあとで Body の position・quaternion を Mesh に写す。割れる物は、初めから破片に分けた形を用意しておき、強くぶつかった（collide の e.contact.getImpactVelocityAlongNormal()）ときに1つの Body を破片の Body に入れ替える。入れ替えは collide の中でせず（計算の途中で Body を足し引きすると壊れる）、割る物を1回だけ覚えておき、world.fixedStep() が終わってから removeBody・addBody する。破片は Box・Sphere などの簡単な形で当たりを取る（ConvexPolyhedron どうし・Trimesh は重く、すり抜けやすい）。止まった物は allowSleep で休ませ、動く物は破片も含めて300個くらいまでにする",
    sha256: "56f612dca79c83efb252aaaf5674d043b8fd3c8d2c986759f539ac266f7ff048",
    globalRef: /\bwindow\s*\.\s*CANNON\b/,
    bare: /(?<![.\w$])CANNON\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+CANNON\b/,
  },
  // three の追加の部品（12/25 に運営者が決めた。写真らしさに効く後処理・景色の映り込み・3Dモデルの読み込み・水面と鏡。docs/design-tool-assets-3.md）
  // three の本体と同じ版の examples/jsm から、決めた部品だけを esbuild でまとめ、window.THREE_ADDONS に置く（中の three は、先に置いた window.THREE を使う。wrap: "bundle"）
  // WebAssembly が要る圧縮の読み込み（Draco・KTX2・Meshopt）は、枠の決まりで動かないので入れない
  three_addons: {
    npm: "three", version: "0.170.0", file: "examples/jsm", license: "MIT", global: "THREE_ADDONS", wrap: "bundle",
    entries: [
      "postprocessing/EffectComposer", "postprocessing/RenderPass", "postprocessing/OutputPass", "postprocessing/UnrealBloomPass", "postprocessing/BokehPass",
      "postprocessing/SAOPass", "postprocessing/GTAOPass", "postprocessing/SMAAPass", "postprocessing/ShaderPass",
      "environments/RoomEnvironment", "loaders/RGBELoader", "loaders/GLTFLoader",
      "objects/Water", "objects/Reflector", "objects/Refractor",
      "geometries/RoundedBoxGeometry", "utils/BufferGeometryUtils", "controls/OrbitControls",
    ],
    idea: "写真のような質感・光のにじみ・ぼけ・映り込み・水面・3Dモデルで見せる遊び（three と一緒に使う）",
    use: "three の追加の部品。window.THREE_ADDONS（後処理: EffectComposer・RenderPass・OutputPass・UnrealBloomPass・BokehPass・SAOPass・GTAOPass・SMAAPass・ShaderPass / 景色の映り込み: RoomEnvironment・RGBELoader / 3Dモデル: GLTFLoader / 水面と鏡: Water・Reflector・Refractor / 形と操作: RoundedBoxGeometry・BufferGeometryUtils・OrbitControls）。three と一緒に lab-libs に書く（[\"three\", \"three_addons\"]）。写真らしさが売りなら、少なくとも景色の映り込み（new THREE.PMREMGenerator(renderer).fromScene(new THREE_ADDONS.RoomEnvironment()).texture を scene.environment に。人が用意した HDR があれば RGBELoader で）と ACES のトーンマッピング（renderer.toneMapping = THREE.ACESFilmicToneMapping）を使い、必要なら光のにじみ・ぼけを足す。描く解像度は renderer.setPixelRatio(Math.min(2, devicePixelRatio)) まで。3Dモデル・HDR は通信では読めないので、await window.labAssets.file(\"名前\") で受け取った ArrayBuffer を GLTFLoader の parse・RGBELoader の parse で読む",
    sha256: "6498029e18a80882ee88e0b5a6b1e3d6439e89c9822139a73d851ee42600ff69",
    globalRef: /\bwindow\s*\.\s*THREE_ADDONS\b/,
    bare: /(?<![.\w$])THREE_ADDONS\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+THREE_ADDONS\b/,
  },
  // 効果音（1/1 に運営者が決めた）。20の引数で、叩く・弾く・当たる・決まる音を、音のファイルなしで1行で作る。ES モジュールの版を包んで window.ZzFX にする（wrap: "esm"）
  // 読み込んだときに AudioContext を1つ作る（スマホでは、押すまで止まっている）。音量は ZZFX.volume でまとめて変わる
  zzfx: {
    npm: "zzfx", version: "1.4.0", file: "ZzFX.js", license: "MIT", global: "ZzFX", wrap: "esm", light: true,
    idea: "弾く・斬る・当てる・積み上がる・決まった瞬間に、短い効果音で手応えを出す遊び",
    use: "効果音（音のファイルなしで作る）。const { zzfx, ZZFX } = window.ZzFX; で受け取り、zzfx(...[音量, ばらつき, 高さHz, 立ち上がり, 伸び, 消え方, 波形, …]) で鳴らす（例: 弾く音 zzfx(...[,,1675,,.06,.24,1,1.82,,,837,.06])・当たる音 zzfx(...[,,90,,.01,.3,4,,,,,,,,1]) のように、配列で短く書く）。同じ音を何度も鳴らすなら new window.ZzFX.ZZFXSound([…]) で作っておき .play() で鳴らす（毎回作らない）。読み込んだときに ZZFX.audioContext を1つ作るが、スマホでは押すまで止まっているので、最初に押したとき ZZFX.audioContext.resume() を呼ぶ。消音は ZZFX.volume = 0（戻すときは 0.3）。自分で Web Audio の音も作るなら、新しい AudioContext を作らず ZZFX.audioContext を使い回す",
    sha256: "fc8d3b391c08b0b7641c5f659fb7e8b43263c5d4f12d2e06d61395788a12cd81",
    globalRef: /\bwindow\s*\.\s*ZzFX\b/,
    bare: /(?<![.\w$])ZzFX\s*(?:\.|;|,|\)|\}|$)/m,
    local: /\b(?:var|let|const|function|class)\s+ZzFX\b/,
  },
} as const;
export type ToolLibName = keyof typeof TOOL_LIBS;
export const TOOL_LIB_NAMES = Object.keys(TOOL_LIBS) as ToolLibName[];
export const isToolLibName = (v: unknown): v is ToolLibName => typeof v === "string" && Object.hasOwn(TOOL_LIBS, v);
// 1つのツールで使える大きいライブラリの数（埋め込む量を抑える）
// 小さいもの（light: true。どれも数十KBまで）は数えない（1/1 に運営者が決めた。#127 で、three・three_addons に noise と confetti を足せず、どちらかを自前で書いていた）
export const TOOL_LIBS_MAX = 3;
export const TOOL_LIBS_LIGHT = TOOL_LIB_NAMES.filter((n) => "light" in TOOL_LIBS[n] && TOOL_LIBS[n].light);
const isLight = (n: string) => (TOOL_LIBS_LIGHT as readonly string[]).includes(n);
// 作る側に渡す、上限の書き方（作る決まり・練習で同じ文を使う）
export const TOOL_LIBS_LIMIT_TEXT = `大きいライブラリは${TOOL_LIBS_MAX}つまで。${TOOL_LIBS_LIGHT.join("・")} は小さいので数えない`;

// HTML の中の、id がその名前の <script> を探す（HTML のコメントの中は見ない。属性は名前で区切って読み、data-id などを id と見なさない。PR #276 の ai-review の指摘）
// 返すのは、type 属性（小文字。なければ空）と中身
const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const ATTR = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
export function scriptsById(html: string, id: string): { type: string; body: string }[] {
  const out: { type: string; body: string }[] = [];
  for (const m of html.replace(/<!--[\s\S]*?-->/g, "").matchAll(SCRIPT_TAG)) {
    const attrs = new Map<string, string>();
    for (const a of m[1].matchAll(ATTR)) if (!attrs.has(a[1].toLowerCase())) attrs.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
    if (attrs.get("id") === id) out.push({ type: (attrs.get("type") ?? "").trim().toLowerCase(), body: m[2] });
  }
  return out;
}

// ツールが書いたライブラリの名前を読む（<script type="application/json" id="lab-libs">[名前, …]</script>。1つだけ）
// names: 使えるもの（重ならない・書いた順）。unknown: 一覧にない名前。error: 書き方が違う（読めない・配列でない・2つある・多すぎる）
export function toolLibNames(html: string): { names: ToolLibName[]; unknown: string[]; error: string | null } {
  const found = scriptsById(html, "lab-libs");
  if (!found.length) return { names: [], unknown: [], error: null };
  if (found.length > 1) return { names: [], unknown: [], error: "使うライブラリ（lab-libs）が2つ以上書かれている（1つにまとめる）" };
  if (found[0].type !== "application/json") return { names: [], unknown: [], error: "使うライブラリ（lab-libs）は <script type=\"application/json\"> で書く" };
  let v: unknown;
  try { v = JSON.parse(found[0].body); } catch { return { names: [], unknown: [], error: "使うライブラリ（lab-libs）が JSON として読めない" }; }
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return { names: [], unknown: [], error: "使うライブラリ（lab-libs）は名前の配列で書く（例: [\"matter\"]）" };
  // 上限は、書いた数そのもので見る（重なりを除いたあとで見ると、4つ書いても通るため。PR #276 の ai-review の指摘）
  // 数えるのは大きいものだけ。一覧にない名前は、大きいものとして数える。小さいものを何度も書いても通らないよう、全体も一覧の数までにする
  if (v.filter((x) => !isLight(x.trim())).length > TOOL_LIBS_MAX) return { names: [], unknown: [], error: `使うライブラリは、${TOOL_LIBS_LIMIT_TEXT}` };
  if (v.length > TOOL_LIBS_MAX + TOOL_LIBS_LIGHT.length) return { names: [], unknown: [], error: `使うライブラリは、合わせて${TOOL_LIBS_MAX + TOOL_LIBS_LIGHT.length}つまで` };
  const uniq = [...new Set(v.map((x) => x.trim()))];
  const names = uniq.filter(isToolLibName);
  const unknown = uniq.filter((x) => !isToolLibName(x));
  return { names, unknown, error: null };
}

// ライブラリの中身を読み込む（名前ごとに分けて読み込むので、使わないツールのページには入らない）
const LOADERS: Record<ToolLibName, () => Promise<{ default: string }>> = {
  matter: () => import("./libs/matter"),
  planck: () => import("./libs/planck"),
  confetti: () => import("./libs/confetti"),
  noise: () => import("./libs/noise"),
  three: () => import("./libs/three"),
  cannon: () => import("./libs/cannon"),
  three_addons: () => import("./libs/three_addons"),
  zzfx: () => import("./libs/zzfx"),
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
