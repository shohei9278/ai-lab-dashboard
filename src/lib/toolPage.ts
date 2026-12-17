// ツールを作った側（ツールを作るルーティン・手元の Claude Code）が書く、紹介ページの文（12/14 に運営者が決めた）
// 前は、ツールを入れたあとに API の AI（writeLp）が、ツールのコードを読んで紹介ページの文を書いていた。作った側でないので、
// ツールにない言葉（#100 の「桐箱」「そのまま投稿」）を書いて、チェックで止まることがあった。作った側はツールの中身を全部知っているので、文を任せる
// ツールの HTML の最後に <script type="application/json" id="lab-page">{...}</script> で添える（入れるときに取り出し、公開するツールからは除く）
// 書いた欄は、AI が書いた文より優先する。書かなかった欄は、今までどおり AI が書く
// 12/16 に運営者が、紹介ページは全部ルーティンで作ると決めた（質もルーティンのほうがよく、API の「LP作成」の費用もかかっていた）
// - 見た目（design・イラストの画風と指示・使う前後・特徴のアイコン）も、ここで書けるようにした
// - ルーティンには全部の欄（PAGE_REQUIRED）を書いてもらう（入れ口で断る。tool-jobs の route）。全部そろえば API の「LP作成」（writeLp）を呼ばない
// - 手元の Claude Code が画面から入れるときは、今までどおり任意（書かなかった欄は API の AI が書く）

import { DESIGN_OPTIONS, ICONS, ILLUSTRATION_STYLES, SECTIONS, THEMES, normalizeLp, type Design, type IconName, type IllustrationStyle, type Lp } from "../../lp-site/src/lp/content";

export type PageDesign = Omit<Design, "illustration">;
export type ToolPageTexts = {
  headline?: string; subheadline?: string; cta?: string; shareText?: string;
  pains?: string[]; features?: { title: string; body: string; icon?: IconName }[]; steps?: { title: string; body: string }[]; faq?: { q: string; a: string }[];
  design?: PageDesign; illustrationStyle?: IllustrationStyle; illustrationPrompt?: string; beforeAfter?: { before: string[]; after: string[] };
  // 案件の説明（projects.solution）。紹介ページには出さず、入れるときに案件の説明を書き換える（12/17 に運営者が決めた。loop.ts の startDevUpload）
  solution?: string;
};
// 案件の説明の長さの上限
export const SOLUTION_MAX = 1200;

// 上限は、公開側の normalizeLp（lp-site/src/lp/content.ts）が切る長さ・件数と同じ（黙って切られないように、超えたら断る）
export const TOOL_PAGE_LIMITS = { headline: 120, subheadline: 240, cta: 60, shareText: 100 } as const;
export const TOOL_PAGE_LISTS = {
  pains: { min: 1, max: 5, len: 160 },
  features: { min: 1, max: 6, title: 60, body: 240 },
  steps: { min: 2, max: 4, title: 40, body: 160 },
  faq: { min: 1, max: 6, q: 120, a: 400 },
} as const;
export const TOOL_PAGE_LOOK = { badge: 15, illustrationPrompt: 600, beforeAfter: { max: 4, len: 80 } } as const;
const TEXT_KEYS = ["headline", "subheadline", "cta", "shareText"] as const;
const LOOK_KEYS = ["design", "illustrationStyle", "illustrationPrompt", "beforeAfter"] as const;
const KEYS = new Set<string>([...TEXT_KEYS, ...Object.keys(TOOL_PAGE_LISTS), ...LOOK_KEYS, "solution"]);
// ルーティンが必ず書く欄（使い方の手順・使う前後は、中身に合わないこともあるので任意。API の LP作成と同じ）
export const PAGE_REQUIRED = ["headline", "subheadline", "cta", "shareText", "pains", "features", "faq", "design", "illustrationStyle", "illustrationPrompt"] as const satisfies readonly (keyof ToolPageTexts)[];
export const missingPageFields = (t: ToolPageTexts | undefined) => PAGE_REQUIRED.filter((k) => t?.[k] === undefined);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const L = "紹介ページの文（lab-page）";

// 添えた紹介ページの文を確かめる。使えないときは、理由を文字で返す（ツールを入れずに断る。直して入れ直せる）
export function parseToolPageTexts(v: unknown): ToolPageTexts | string {
  if (!isObj(v)) return `${L}は {} の形にしてください`;
  const unknown = Object.keys(v).filter((k) => !KEYS.has(k));
  if (unknown.length) return `${L}に、使えない欄があります: ${unknown.join("・")}（使える欄: ${[...KEYS].join("・")}）`;
  const out: ToolPageTexts = {};
  for (const k of TEXT_KEYS) {
    if (v[k] === undefined) continue;
    const t = str(v[k]);
    if (!t) return `${L}の ${k} は、空でない文字にしてください`;
    if (t.length > TOOL_PAGE_LIMITS[k]) return `${L}の ${k} は${TOOL_PAGE_LIMITS[k]}文字までです（今は${t.length}文字）`;
    out[k] = t;
  }
  // 1件ごとの確かめは、断る理由を { error } で返す（困りごとは1件が文字なので、文字を理由と取り違えないように）
  type Bad = { error: string };
  const isBad = (r: unknown): r is Bad => isObj(r) && typeof r.error === "string";
  const list = <T>(k: keyof typeof TOOL_PAGE_LISTS, item: (x: unknown) => T | Bad): T[] | string | undefined => {
    if (v[k] === undefined) return undefined;
    const arr = v[k];
    if (!Array.isArray(arr)) return `${L}の ${k} は配列にしてください`;
    const { min, max } = TOOL_PAGE_LISTS[k];
    if (arr.length < min || arr.length > max) return `${L}の ${k} は${min}〜${max}件にしてください（今は${arr.length}件）`;
    const items: T[] = [];
    for (const x of arr) {
      const r = item(x);
      if (isBad(r)) return `${L}の ${k}: ${r.error}`;
      items.push(r);
    }
    return items;
  };
  const pair = <A extends string, B extends string>(a: A, b: B, la: number, lb: number, icon = false) => (x: unknown): Record<A | B, string> | Bad => {
    if (!isObj(x)) return { error: `{"${a}", "${b}"} の形にしてください` };
    // 決まった欄のほかは、黙って捨てずに断る（形が違えば理由を返す。PR #421 の ai-review の指摘）
    const extra = Object.keys(x).filter((k) => k !== a && k !== b && !(icon && k === "icon"));
    if (extra.length) return { error: `使えない欄があります: ${extra.join("・")}（使えるのは ${a}・${b}${icon ? "・icon" : ""} だけ）` };
    if (icon && x.icon !== undefined && !ICONS.includes(x.icon as IconName)) return { error: `icon は ${ICONS.join(" / ")} のどれかにしてください` };
    const ta = str(x[a]), tb = str(x[b]);
    if (!ta || !tb) return { error: `${a} と ${b} を、空でない文字で書いてください` };
    if (ta.length > la || tb.length > lb) return { error: `${a} は${la}文字・${b} は${lb}文字までです` };
    return { [a]: ta, [b]: tb, ...(icon && x.icon !== undefined ? { icon: x.icon } : {}) } as Record<A | B, string>;
  };
  const P = TOOL_PAGE_LISTS;
  const pains = list<string>("pains", (x) => { const t = str(x); return !t ? { error: "空でない文字にしてください" } : t.length > P.pains.len ? { error: `1つ${P.pains.len}文字までです` } : t; });
  const features = list("features", pair("title", "body", P.features.title, P.features.body, true));
  const steps = list("steps", pair("title", "body", P.steps.title, P.steps.body));
  const faq = list("faq", pair("q", "a", P.faq.q, P.faq.a));
  for (const r of [pains, features, steps, faq]) if (typeof r === "string") return r;
  if (pains) out.pains = pains as string[];
  if (features) out.features = features as { title: string; body: string; icon?: IconName }[];
  if (steps) out.steps = steps as { title: string; body: string }[];
  if (faq) out.faq = faq as { q: string; a: string }[];
  const look = parseLook(v);
  if (typeof look === "string") return look;
  Object.assign(out, look);
  if (v.solution !== undefined) {
    const t = str(v.solution);
    if (!t || t.length > SOLUTION_MAX) return `${L}の solution は、空でない${SOLUTION_MAX}文字までの文字にしてください`;
    out.solution = t;
  }
  // 何も書いていない {} は受け付ける（呼ぶ側で、添えなかったときと同じに扱う。どの欄も任意なので。PR #421 の ai-review の指摘）
  return out;
}

// 見た目の欄（design・イラストの画風と指示・使う前後）。選べる値は、公開側（lp-site/src/lp/content.ts）と同じ
function parseLook(v: Record<string, unknown>): Pick<ToolPageTexts, (typeof LOOK_KEYS)[number]> | string {
  const out: Pick<ToolPageTexts, (typeof LOOK_KEYS)[number]> = {};
  if (v.design !== undefined) {
    const d = v.design;
    if (!isObj(d)) return `${L}の design は {} の形にしてください`;
    const keys = ["theme", ...Object.keys(DESIGN_OPTIONS), "order", "badge"];
    const extra = Object.keys(d).filter((k) => !keys.includes(k));
    if (extra.length) return `${L}の design に、使えない欄があります: ${extra.join("・")}（使える欄: ${keys.join("・")}。イラストはこちらで描く）`;
    // 文字かを先に見る（["warm"] のような配列は、文字にすると通ってしまうため。PR #462 の ai-review の指摘）
    const pick = (x: unknown, from: object) => typeof x === "string" && Object.hasOwn(from, x);
    if (!pick(d.theme, THEMES)) return `${L}の design.theme は ${Object.keys(THEMES).join(" / ")} のどれかにしてください`;
    for (const k of Object.keys(DESIGN_OPTIONS) as (keyof typeof DESIGN_OPTIONS)[]) {
      if (!pick(d[k], DESIGN_OPTIONS[k])) return `${L}の design.${k} は ${Object.keys(DESIGN_OPTIONS[k]).join(" / ")} のどれかにしてください`;
    }
    if (!Array.isArray(d.order) || !d.order.length || d.order.some((x) => !SECTIONS.includes(x as (typeof SECTIONS)[number])) || new Set(d.order).size !== d.order.length) return `${L}の design.order は ${SECTIONS.join(" / ")} を、重ねずに並べた配列にしてください`;
    const badge = d.badge === undefined ? undefined : str(d.badge);
    if (badge !== undefined && (!badge || badge.length > TOOL_PAGE_LOOK.badge)) return `${L}の design.badge は、空でない${TOOL_PAGE_LOOK.badge}文字までの文字にしてください`;
    out.design = { theme: d.theme, layout: d.layout, font: d.font, pattern: d.pattern, corners: d.corners, painStyle: d.painStyle, featureStyle: d.featureStyle, order: d.order, ...(badge ? { badge } : {}) } as PageDesign;
  }
  if (v.illustrationStyle !== undefined) {
    if (typeof v.illustrationStyle !== "string" || !Object.hasOwn(ILLUSTRATION_STYLES, v.illustrationStyle)) return `${L}の illustrationStyle は ${Object.keys(ILLUSTRATION_STYLES).join(" / ")} のどれかにしてください`;
    out.illustrationStyle = v.illustrationStyle as IllustrationStyle;
  }
  if (v.illustrationPrompt !== undefined) {
    const t = str(v.illustrationPrompt);
    if (!t || t.length > TOOL_PAGE_LOOK.illustrationPrompt) return `${L}の illustrationPrompt は、空でない${TOOL_PAGE_LOOK.illustrationPrompt}文字までの文字にしてください`;
    out.illustrationPrompt = t;
  }
  if (v.beforeAfter !== undefined) {
    const b = v.beforeAfter;
    const ok = (x: unknown) => Array.isArray(x) && x.length >= 1 && x.length <= TOOL_PAGE_LOOK.beforeAfter.max && x.every((y) => !!str(y) && str(y).length <= TOOL_PAGE_LOOK.beforeAfter.len);
    if (!isObj(b) || Object.keys(b).some((k) => k !== "before" && k !== "after") || !ok(b.before) || !ok(b.after)) return `${L}の beforeAfter は {"before":["…"],"after":["…"]}（それぞれ1〜${TOOL_PAGE_LOOK.beforeAfter.max}件・1つ${TOOL_PAGE_LOOK.beforeAfter.len}文字まで）にしてください`;
    out.beforeAfter = { before: (b.before as unknown[]).map(str), after: (b.after as unknown[]).map(str) };
  }
  return out;
}

// 作った側が全部の欄を書いたときの紹介ページ（API の LP作成を呼ばない）。イラストは前の版を引き継ぐ（描き直すかは withIllustration が決める）
export function lpFromToolPage(texts: ToolPageTexts, before?: Lp): Lp & { shareText?: string } {
  const { shareText, solution: _solution, ...rest } = texts;
  void _solution;
  const lp = normalizeLp({ ...rest, steps: rest.steps ?? [] });
  if (lp.design) lp.design.illustration = before?.design?.illustration;
  return { ...lp, shareText };
}

// AI が書いた紹介ページに、作った側の文を重ねる（書いた欄だけ置き換える）
// 特徴のアイコンは文に含めないので、AI が選んだものを同じ順番で引き継ぐ。並び順（design.order）にない欄は、normalizeLp が後ろに足す
export function withToolPageTexts<T extends Lp & { shareText?: string }>(lp: T, texts: ToolPageTexts): T {
  // 案件の説明（solution）は紹介ページには入れない
  const { features, solution: _solution, ...rest } = texts;
  void _solution;
  return {
    ...lp,
    ...rest,
    // 作った側がアイコンを選ばなかった特徴は、AI が選んだものを同じ順番で引き継ぐ
    ...(features ? { features: features.map((f, i) => ({ ...f, ...(!f.icon && lp.features[i]?.icon ? { icon: lp.features[i].icon } : {}) })) } : {}),
    // 見た目は、書いた欄（design の中の欄ごとではなく design 全体）を置き換える。イラストの画像は AI 側（前の版）のまま
    ...(rest.design ? { design: { ...rest.design, illustration: lp.design?.illustration } } : {}),
  };
}

// 書いた欄の名前（経過に出す）
export const PAGE_FIELD_LABEL: Record<keyof ToolPageTexts, string> = {
  headline: "見出し", subheadline: "一言", cta: "ボタンの文", shareText: "シェアの文", pains: "困りごと", features: "できること", steps: "使い方の手順", faq: "よくある質問",
  design: "見た目", illustrationStyle: "イラストの画風", illustrationPrompt: "イラストの指示", beforeAfter: "使う前後", solution: "案件の説明",
};
// 直すときに渡す、今の紹介ページのよくある質問（直すたびに前の版の質問が消えていた。チェックの AI も「データの扱いの FAQ が新版で消えた」と書いていた。12/16 に運営者が見直すと決めた）
// 残すのは、ツールを直して正しくなくなったもの以外（言い換え・答えの更新はよい）
export const FAQ_KEEP_RULE = `今の紹介ページのよくある質問は、ツールを直して正しくなくなったもの以外は残す（言い換え・答えの更新はよい。新しい質問を足して上限の${TOOL_PAGE_LISTS.faq.max}件を超えるときは、記録やデータの扱い・うまくいかないときの質問を優先して残す）`;
export function keepFaqText(faq: readonly { q: string; a: string }[] | undefined): string {
  if (!faq?.length) return "";
  return `${faq.map((f) => `- Q: ${f.q}\n  A: ${f.a}`).join("\n")}\n${FAQ_KEEP_RULE}。lab-page で faq を書くときも、書かずに AI に任せるときも、この決まりで残す`;
}
export const pageFieldsText = (texts: ToolPageTexts) => (Object.keys(texts) as (keyof ToolPageTexts)[]).map((k) => PAGE_FIELD_LABEL[k]).join("・");

// 今の紹介ページを、lab-page の形で返す（直すときに、ルーティンが ?file=lab-page で読み、変えない欄をそのまま添え直せるように。12/16）
export function toolPageOf(lp: Lp): ToolPageTexts {
  const d = lp.design;
  return {
    // シェアの文のない前の版は、保存のときと同じく見出しで補う（そのまま添え直しても欠けた欄で断られないように。PR #462 の ai-review の指摘）
    headline: lp.headline, subheadline: lp.subheadline, cta: lp.cta, shareText: (lp.tool?.shareText || lp.headline).trim().slice(0, TOOL_PAGE_LIMITS.shareText),
    ...(lp.features?.length ? { features: lp.features.map((f) => ({ title: f.title, body: f.body, ...(f.icon ? { icon: f.icon } : {}) })) } : {}),
    // 空の一覧は書かない（[] のまま添え直すと件数で断られるので、欠けた欄として返し、書き足してもらう。PR #462 の ai-review の指摘）
    // 前の版の保存には、欄そのものがないこともある（?file=lab-page は保存した JSON をそのまま渡す）
    ...(lp.pains?.length ? { pains: lp.pains } : {}), ...(lp.steps?.length ? { steps: lp.steps } : {}), ...(lp.faq?.length ? { faq: lp.faq } : {}),
    ...(d ? { design: { theme: d.theme, layout: d.layout, font: d.font, pattern: d.pattern, corners: d.corners, painStyle: d.painStyle, featureStyle: d.featureStyle, order: d.order, ...(d.badge ? { badge: d.badge } : {}) } } : {}),
    ...(lp.illustrationStyle ? { illustrationStyle: lp.illustrationStyle } : {}), ...(lp.illustrationPrompt ? { illustrationPrompt: lp.illustrationPrompt } : {}),
    ...(lp.beforeAfter ? { beforeAfter: lp.beforeAfter } : {}),
  };
}

// 作るときの依頼文に足す、書き方（loop.ts の devRequestText）
// required: ルーティン向け（全部の欄を必ず添える。12/16）。false は、手元の Claude Code が画面から入れるとき（どの欄も任意。書かなかった欄は API の AI が書く）
export const toolPageRules = (required: boolean) => `ツールの HTML の最後に <script type="application/json" id="lab-page">{...}</script> で、紹介ページの文と見た目を${required ? "必ず添える（ツールを作った人がいちばん中身を知っているので、紹介ページも作った人が作る。12/16 に運営者が決めた）。この要素は公開するツールからは除く。添えないと、ツールを入れるときに断られる" : "添えてよい（添えるのがおすすめ）。書いた欄は AI が書く文より優先し、書かなかった欄は AI が書く。この要素は公開するツールからは除く"}
- ${required ? `必ず書く欄: ${PAGE_REQUIRED.join("・")}。任意の欄: steps・beforeAfter` : "どの欄も任意"}
- 文の欄: headline（見出し。${TOOL_PAGE_LIMITS.headline}文字まで）・subheadline（一言。${TOOL_PAGE_LIMITS.subheadline}文字まで）・cta（ツールへ進むボタンの文。${TOOL_PAGE_LIMITS.cta}文字まで。すぐ使えると分かる文）・shareText（X でシェアするときの文。${TOOL_PAGE_LIMITS.shareText}文字まで。60文字くらいが読みやすい。ハッシュタグは1つまで）・pains（困りごと・使いたくなる気持ち ["…"]。${TOOL_PAGE_LISTS.pains.min}〜${TOOL_PAGE_LISTS.pains.max}件・1つ${TOOL_PAGE_LISTS.pains.len}文字まで）・features（できること [{"title":"","body":"","icon":""}]。${TOOL_PAGE_LISTS.features.max}件まで・title ${TOOL_PAGE_LISTS.features.title}文字・body ${TOOL_PAGE_LISTS.features.body}文字まで。icon は任意で ${ICONS.join(" / ")}）・steps（使い方の手順 [{"title":"","body":""}]。${TOOL_PAGE_LISTS.steps.min}〜${TOOL_PAGE_LISTS.steps.max}件・title ${TOOL_PAGE_LISTS.steps.title}文字・body ${TOOL_PAGE_LISTS.steps.body}文字まで）・faq（よくある質問 [{"q":"","a":""}]。${TOOL_PAGE_LISTS.faq.max}件まで・q ${TOOL_PAGE_LISTS.faq.q}文字・a ${TOOL_PAGE_LISTS.faq.a}文字まで。うまくいかないとき・結果は目安という注意書きがあるなら、ここで触れる）・beforeAfter（使う前と、使ったあとに目指す状態 {"before":["…"],"after":["…"]}。それぞれ1〜${TOOL_PAGE_LOOK.beforeAfter.max}件・1つ${TOOL_PAGE_LOOK.beforeAfter.len}文字まで。効果を断言しない）
- 見た目の欄（部品で作る紹介ページ・一覧のカード・シェア画像の色に使う。いつも同じ組み合わせにせず、この題材らしいものを選ぶ）: design（{"theme","layout","font","pattern","corners","painStyle","featureStyle","order","badge"}。theme: ${Object.entries(THEMES).map(([k, t]) => `${k}=${t.label}`).join(" / ")}。${(Object.keys(DESIGN_OPTIONS) as (keyof typeof DESIGN_OPTIONS)[]).map((k) => `${k}: ${Object.entries(DESIGN_OPTIONS[k]).map(([v, l]) => `${v}=${l}`).join(" / ")}`).join("。")}。order: ${SECTIONS.join(" / ")} を読んでほしい順に並べたもの。badge: 見出しの上の短いラベル。任意・${TOOL_PAGE_LOOK.badge}文字まで）・illustrationStyle（紹介イラストの画風: ${Object.entries(ILLUSTRATION_STYLES).map(([k, l]) => `${k}=${l}`).join(" / ")}）・illustrationPrompt（紹介イラストを描く AI への指示。英語で1〜2文。この題材を象徴する主役の物を1つだけと、その置き方。画風は書かない。手・顔・人物・体の一部・スマホや PC の画面・文字・ロゴ・実在の商品は描かせない）
- solution（任意。案件の説明: 何をする・どう遊ぶツールか。${SOLUTION_MAX}文字まで）: 紹介ページには出ない。ツールのチェック（「ツールの目的からずれていないか」）・宣伝の投稿・遊んでいる画面の確かめが、このツールが何をするものかとして読む。直して、遊び方・仕組みが依頼文の「今の案件の説明」と変わったら、今のツールに合わせて書き直して添える（古いままだと、チェックが「目的とずれている」と誤って止め、宣伝の投稿も古い遊び方で書かれる）。変わらなければ書かない。最初に作るとき（直す指示がないとき）は書かない（入れるときに断られる）。書き直した説明は、チェックが直す指示と見比べてから、版と一緒に保存する
- 上限を超える・ほかの欄がある・選べない値があると、ツールを入れるときに断られる
- ツールの画面に出る言葉・ボタンの名前・結果の呼び方をそのまま使う。ツールにない機能や動き（例: 「そのまま投稿できる」が、実際は文をコピーするだけ）は書かない。誇大な約束・架空の実績・実在の人物や作品は書かない
- 遊び（広がる）・毎日のお題（また来てもらう）の短いページでは、見出し・一言・シェアの文がいちばん読まれる
- 直すとき、前の版の lab-page は ?file=tool では読めない（入れるときに除くため）。${required ? "今の紹介ページは ?file=lab-page で同じ形の JSON を読める。変えない欄はそのまま、前の仕組みで作った版で欠けている欄（必ず書く欄のうち JSON にないもの。見た目・イラスト・よくある質問など）は書き足し、" : ""}直したツールに合わなくなった欄は書き直して添える`;
