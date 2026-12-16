// ツールを作った側（ツールを作るルーティン・手元の Claude Code）が書く、紹介ページの文（12/14 に運営者が決めた）
// 前は、ツールを入れたあとに API の AI（writeLp）が、ツールのコードを読んで紹介ページの文を書いていた。作った側でないので、
// ツールにない言葉（#100 の「桐箱」「そのまま投稿」）を書いて、チェックで止まることがあった。作った側はツールの中身を全部知っているので、文を任せる
// ツールの HTML の最後に <script type="application/json" id="lab-page">{...}</script> で添える（入れるときに取り出し、公開するツールからは除く）
// 書いた欄は、AI が書いた文より優先する。書かなかった欄は、今までどおり AI が書く。見た目（配色・アイコン・イラスト）は AI のまま

import type { Lp } from "../../lp-site/src/lp/content";

export type ToolPageTexts = {
  headline?: string; subheadline?: string; cta?: string; shareText?: string;
  pains?: string[]; features?: { title: string; body: string }[]; steps?: { title: string; body: string }[]; faq?: { q: string; a: string }[];
};

// 上限は、公開側の normalizeLp（lp-site/src/lp/content.ts）が切る長さ・件数と同じ（黙って切られないように、超えたら断る）
export const TOOL_PAGE_LIMITS = { headline: 120, subheadline: 240, cta: 60, shareText: 100 } as const;
export const TOOL_PAGE_LISTS = {
  pains: { min: 1, max: 5, len: 160 },
  features: { min: 1, max: 6, title: 60, body: 240 },
  steps: { min: 2, max: 4, title: 40, body: 160 },
  faq: { min: 1, max: 6, q: 120, a: 400 },
} as const;
const TEXT_KEYS = ["headline", "subheadline", "cta", "shareText"] as const;
const KEYS = new Set<string>([...TEXT_KEYS, ...Object.keys(TOOL_PAGE_LISTS)]);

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
  const pair = <A extends string, B extends string>(a: A, b: B, la: number, lb: number) => (x: unknown): Record<A | B, string> | Bad => {
    if (!isObj(x)) return { error: `{"${a}", "${b}"} の形にしてください` };
    // 決まった2つの欄のほか（アイコンなど）は、黙って捨てずに断る（形が違えば理由を返す。PR #421 の ai-review の指摘）
    const extra = Object.keys(x).filter((k) => k !== a && k !== b);
    if (extra.length) return { error: `使えない欄があります: ${extra.join("・")}（使えるのは ${a} と ${b} だけ。アイコンなどの見た目は AI が決める）` };
    const ta = str(x[a]), tb = str(x[b]);
    if (!ta || !tb) return { error: `${a} と ${b} を、空でない文字で書いてください` };
    if (ta.length > la || tb.length > lb) return { error: `${a} は${la}文字・${b} は${lb}文字までです` };
    return { [a]: ta, [b]: tb } as Record<A | B, string>;
  };
  const P = TOOL_PAGE_LISTS;
  const pains = list<string>("pains", (x) => { const t = str(x); return !t ? { error: "空でない文字にしてください" } : t.length > P.pains.len ? { error: `1つ${P.pains.len}文字までです` } : t; });
  const features = list("features", pair("title", "body", P.features.title, P.features.body));
  const steps = list("steps", pair("title", "body", P.steps.title, P.steps.body));
  const faq = list("faq", pair("q", "a", P.faq.q, P.faq.a));
  for (const r of [pains, features, steps, faq]) if (typeof r === "string") return r;
  if (pains) out.pains = pains as string[];
  if (features) out.features = features as { title: string; body: string }[];
  if (steps) out.steps = steps as { title: string; body: string }[];
  if (faq) out.faq = faq as { q: string; a: string }[];
  // 何も書いていない {} は受け付ける（呼ぶ側で、添えなかったときと同じに扱う。どの欄も任意なので。PR #421 の ai-review の指摘）
  return out;
}

// AI が書いた紹介ページに、作った側の文を重ねる（書いた欄だけ置き換える）
// 特徴のアイコンは文に含めないので、AI が選んだものを同じ順番で引き継ぐ。並び順（design.order）にない欄は、normalizeLp が後ろに足す
export function withToolPageTexts<T extends Lp & { shareText?: string }>(lp: T, texts: ToolPageTexts): T {
  const { features, ...rest } = texts;
  return {
    ...lp,
    ...rest,
    ...(features ? { features: features.map((f, i) => ({ ...f, ...(lp.features[i]?.icon ? { icon: lp.features[i].icon } : {}) })) } : {}),
  };
}

// 書いた欄の名前（経過に出す）
export const PAGE_FIELD_LABEL: Record<keyof ToolPageTexts, string> = {
  headline: "見出し", subheadline: "一言", cta: "ボタンの文", shareText: "シェアの文", pains: "困りごと", features: "できること", steps: "使い方の手順", faq: "よくある質問",
};
// 直すときに渡す、今の紹介ページのよくある質問（直すたびに前の版の質問が消えていた。チェックの AI も「データの扱いの FAQ が新版で消えた」と書いていた。12/16 に運営者が見直すと決めた）
// 残すのは、ツールを直して正しくなくなったもの以外（言い換え・答えの更新はよい）
export const FAQ_KEEP_RULE = `今の紹介ページのよくある質問は、ツールを直して正しくなくなったもの以外は残す（言い換え・答えの更新はよい。新しい質問を足して上限の${TOOL_PAGE_LISTS.faq.max}件を超えるときは、記録やデータの扱い・うまくいかないときの質問を優先して残す）`;
export function keepFaqText(faq: readonly { q: string; a: string }[] | undefined): string {
  if (!faq?.length) return "";
  return `${faq.map((f) => `- Q: ${f.q}\n  A: ${f.a}`).join("\n")}\n${FAQ_KEEP_RULE}。lab-page で faq を書くときも、書かずに AI に任せるときも、この決まりで残す`;
}
export const pageFieldsText = (texts: ToolPageTexts) => (Object.keys(texts) as (keyof ToolPageTexts)[]).map((k) => PAGE_FIELD_LABEL[k]).join("・");

// 作るときの依頼文に足す、書き方（loop.ts の devRequestText）
export const TOOL_PAGE_RULES = `ツールの HTML の最後に <script type="application/json" id="lab-page">{...}</script> で、紹介ページの文を添えてよい（ツールを作った人がいちばん中身を知っているので、添えるのがおすすめ）。書いた欄は、AI が書く文より優先し、書かなかった欄は AI が書く。見た目（配色・アイコン・イラスト）は AI が決める。この要素は公開するツールからは除く
- 使える欄（どれも任意）: headline（見出し。${TOOL_PAGE_LIMITS.headline}文字まで）・subheadline（一言。${TOOL_PAGE_LIMITS.subheadline}文字まで）・cta（ツールへ進むボタンの文。${TOOL_PAGE_LIMITS.cta}文字まで）・shareText（X でシェアするときの文。${TOOL_PAGE_LIMITS.shareText}文字まで。60文字くらいが読みやすい）・pains（困りごと・使いたくなる気持ち ["…"]。${TOOL_PAGE_LISTS.pains.min}〜${TOOL_PAGE_LISTS.pains.max}件・1つ${TOOL_PAGE_LISTS.pains.len}文字まで）・features（できること [{"title":"","body":""}]。${TOOL_PAGE_LISTS.features.max}件まで・title ${TOOL_PAGE_LISTS.features.title}文字・body ${TOOL_PAGE_LISTS.features.body}文字まで）・steps（使い方の手順 [{"title":"","body":""}]。${TOOL_PAGE_LISTS.steps.min}〜${TOOL_PAGE_LISTS.steps.max}件・title ${TOOL_PAGE_LISTS.steps.title}文字・body ${TOOL_PAGE_LISTS.steps.body}文字まで）・faq（よくある質問 [{"q":"","a":""}]。${TOOL_PAGE_LISTS.faq.max}件まで・q ${TOOL_PAGE_LISTS.faq.q}文字・a ${TOOL_PAGE_LISTS.faq.a}文字まで。うまくいかないとき・結果は目安という注意書きがあるなら、ここで触れる）。上限を超える・ほかの欄があると、ツールを入れるときに断られる
- ツールの画面に出る言葉・ボタンの名前・結果の呼び方をそのまま使う。ツールにない機能や動き（例: 「そのまま投稿できる」が、実際は文をコピーするだけ）は書かない。誇大な約束・架空の実績・実在の人物や作品は書かない
- 遊び（広がる）・毎日のお題（また来てもらう）の短いページでは、見出し・一言・シェアの文がいちばん読まれる
- 直すとき、前の版の lab-page は ?file=tool では読めない（入れるときに除くため）。直したツールに合わせて、書き直して添える`;
