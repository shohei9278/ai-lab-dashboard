// 作品の「面白さの置き場」「見た目の作り込み」「型」の物差し（12/7 に運営者が決めた）
// 伸びた投稿（話題の投稿）と自分たちの案件に、同じ物差しで印をつけ、週ごとの全体のまとめで「何が伸びているか・自分たちに何が欠けているか」を
// 仕組みが自分で見つけて優先できるようにする（人の印象で決まりを足さない）。
// 例: 「ジオード割り」は見る・触るが面白さで、見た目を作り込んでいた（three.js）。「野球人生スロット」は中身（本物の確率）が面白さで、見た目は簡素だった
// 1件ずつの分析（viralPosts.ts の analyze）がこの物差しで記録し、週のまとめ・アイデア出し・設計書が使う

export const FUN_PLACES = {
  look: "見る・触る（見た目・動き・手ざわりそのものが面白さ）",
  content: "中身（本物の数字・データ・物語・仕組みが面白さ）",
  words: "言葉・発想（一言・あるある・発想のおかしさが面白さ）",
  useful: "役に立つ（道具として使えることが価値）",
} as const;
export type FunPlace = keyof typeof FUN_PLACES;

export const POLISH_LEVELS = {
  high: "作り込み高（質感・光・動き・音まで作り込み、本物らしい・商品のような見た目）",
  mid: "ふつう（整っているが、素材は簡単な図形・文字・絵文字が中心）",
  low: "簡素（文字とボタンだけの、素朴な見た目）",
} as const;
export type PolishLevel = keyof typeof POLISH_LEVELS;

// 型（あり・なし）。12/7 に手元で、伸びた投稿143件と自分たちの「広がる」22件に同じ物差しで印をつけて比べたときの11項目
export const FUN_TRAITS = {
  one_verb: "1つの動作で伝わる（「撫でる」「割る」「切る」のような一言の動作で、説明なしに伝わる）",
  challenge: "挑まれる（「当てます」「〇〇できる？」のように、見た人が試して確かめたくなる挑戦やお題がある）",
  varies: "開くたびに違う（開く・引く・遊ぶたびに結果や中身が変わる）",
  choice: "選ぶ・損得（限られた手持ちの使い方を選び、選び方で得と損が出る）",
  collect: "集まって続く（集めた・作ったものが残り、図鑑・解放など続ける先がある）",
  skill: "上達・腕前（うまくなる余地があり、点数や判定で腕前が分かる）",
  compare: "結果を見せ合う（人によって違う結果（タイプ・称号・％・点数など）が出て、人に見せたくなる）",
  touch: "手ざわり（触る・動かすこと自体の気持ちよさや反応が遊びの中心）",
  relatable: "あるある・共感（誰もが知る不満・状況・お約束が題材）",
  real: "本物の再現・本物の数字（実在の体験や、本当の確率・データを使っている）",
  extreme: "極端さ（「世界一〇〇」「多すぎる」「〇〇だけで」など、極端さや縛りそのものがネタ）",
  // 12/7 に足した。伸びた作品への反応で「復活演出」「確定演出」がシェアされていた（画面のスクショでは見えない）
  staging: "演出（当たり・レア・逆転などの場面で、カットイン・暗転・光・効果音などの派手な演出が出て、その瞬間を録画して見せたくなる）",
} as const;
export type FunTrait = keyof typeof FUN_TRAITS;
// 物差しの版。型を足したら上げる（古い版で付けた記録は付け直し、古い版で作った週のまとめは使わない）
// 1: 11の型（12/7 の昼）。2: 「演出」（staging）を足した（12/7。伸びた投稿の型を「演出」を足す前に付けていたので、比べると演出が0件に見え、
//    「演出を減らす」という逆の結論が出た）
// 自分たちの案件の印（viralTrends.ts）は、最初から版2の物差しで付けている
export const FUN_SCALE_VERSION = 2;

// 決めた値だけを通す（in だと constructor などの組み込みの名前も通るので、自分の項目かで見る）
export const parseFunPlace = (v: unknown): FunPlace | null => (typeof v === "string" && Object.hasOwn(FUN_PLACES, v) ? (v as FunPlace) : null);
export const parsePolish = (v: unknown): PolishLevel | null => (typeof v === "string" && Object.hasOwn(POLISH_LEVELS, v) ? (v as PolishLevel) : null);
export const parseTraits = (v: unknown): FunTrait[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is FunTrait => typeof x === "string" && Object.hasOwn(FUN_TRAITS, x)))] : [];

// AI に渡す、物差しの説明（分析・印つけの指示に使う）
export const funScaleText = () => `- fun: 面白さの置き場。次のどれか1つ: ${Object.entries(FUN_PLACES).map(([k, d]) => `${k}（${d}）`).join(" / ")}
- polish: 実際の画面の見た目の作り込み。次のどれか1つ: ${Object.entries(POLISH_LEVELS).map(([k, d]) => `${k}（${d}）`).join(" / ")}。実際の画面を見ていないときは "unknown"
- traits: 当てはまる型のキーの配列（書かれていること・画面から読み取れることだけ。推測で入れない。なければ空の配列）: ${Object.entries(FUN_TRAITS).map(([k, d]) => `${k}（${d}）`).join(" / ")}`;

// ---- 面白さの置き場の割り当て（第3段の後半。12/8 に運営者が決めた） ----
// 週のまとめを参考に渡すだけでは、案が「見る・触る」に寄ったままだった（12/8 に手元で、まとめなし6件中4件・あり6件中3件）。
// 「広がる」の案ごとに、面白さをどこに置くかをコードが先に決めて頼む。割合は、よく伸びた投稿（いいね1万以上）の置き場の割合から取る（人の印象で決めない）

// 割合を取るのに要る、よく伸びた投稿の数（少なければ割り当てない）
export const FUN_PLACE_MIN_TOP = 20;
// どの置き場にも残す割合（伸びた投稿だけの集計なので、少ない置き場も試し続ける）
export const FUN_PLACE_FLOOR = 0.1;
export type FunPlaceShares = Record<FunPlace, number>;
const PLACE_KEYS = Object.keys(FUN_PLACES) as FunPlace[];
const emptyPlaces = (): FunPlaceShares => ({ look: 0, content: 0, words: 0, useful: 0 });

// 伸びた投稿の置き場ごとの件数から、割り当てる割合（合計1）を出す。件数が足りなければ null
export function funPlaceShares(counts: Record<string, number>): FunPlaceShares | null {
  const total = PLACE_KEYS.reduce((n, k) => n + (counts[k] ?? 0), 0);
  if (total < FUN_PLACE_MIN_TOP) return null;
  // 下限に届かない置き場を下限で決め、残りをほかの置き場に件数の割合で分ける。分けたあとに下限を割る置き場が出たら、それも下限で決める（PR #356 の ai-review の指摘）
  const low = new Set<FunPlace>();
  for (;;) {
    const rest = PLACE_KEYS.filter((k) => !low.has(k));
    const restCount = rest.reduce((n, k) => n + (counts[k] ?? 0), 0);
    const share = (k: FunPlace) => ((counts[k] ?? 0) / restCount) * (1 - FUN_PLACE_FLOOR * low.size);
    const under = rest.filter((k) => share(k) < FUN_PLACE_FLOOR);
    if (!under.length) return Object.fromEntries(PLACE_KEYS.map((k) => [k, low.has(k) ? FUN_PLACE_FLOOR : share(k)])) as FunPlaceShares;
    for (const k of under) low.add(k);
  }
}

// n 件分の置き場を、直近に割り当てた件数（done）と合わせて割合に近づくように、足りないものから順に決める
export function dealFunPlaces(n: number, shares: FunPlaceShares, done: Partial<FunPlaceShares> = {}): FunPlace[] {
  const count = { ...emptyPlaces(), ...done };
  const out: FunPlace[] = [];
  for (let i = 0; i < n; i++) {
    const total = PLACE_KEYS.reduce((a, k) => a + count[k], 0) + 1;
    const pick = PLACE_KEYS.reduce((best, k) => (shares[k] * total - count[k] > shares[best] * total - count[best] + 1e-9 ? k : best));
    count[pick]++;
    out.push(pick);
  }
  return out;
}

// 案に、割り当てた置き場を付ける。案が書いた置き場が、まだ使っていない割り当てにあるときだけ付ける
// 合わない案（書いていない・割り当てにない・同じ置き場が割り当てより多い）に、余った置き場を付けない。中身の案が「言葉」の案として採点・設計書に渡らないように（PR #356 の ai-review の指摘）
// 割り当てのない回・「広がる」でない案が自分で書いた置き場も消す
export function attachFunPlaces<T extends { fun_place?: unknown }>(ideas: T[], places: FunPlace[], isSpread: (x: T) => boolean): (T & { fun_place?: FunPlace })[] {
  const left = [...places];
  return ideas.map((x) => {
    const at = isSpread(x) ? left.indexOf(parseFunPlace(x.fun_place) as FunPlace) : -1;
    return { ...x, fun_place: at >= 0 ? left.splice(at, 1)[0] : undefined };
  });
}

// 順番を偏りなく混ぜる（後ろから順に、それより前のどれかと入れ替える）。rand: テストで差し替える
export function shuffled<T>(xs: readonly T[], rand: () => number = Math.random): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// アイデア出しの AI に渡す、割り当ての守り方
export const FUN_PLACE_RULE = `- 面白さの置き場を割り当てた案は、その案のいちばんの面白さを、割り当てた置き場に置く（割り当ては、よく伸びた投稿の割合をもとに決めたもの）。fun_place に、割り当てた置き場のキーをそのまま書く
  - content: 出てくる中身（当てられる・知らなかったことが分かる・本物の数字や物語）に驚く・うなずくのが面白さ。操作のうまさや動きの気持ちよさを主役にしない
  - words: 一言・あるある・発想のおかしさが面白さ。結果の文だけを読んでも笑える・うなずけるものにする
  - useful: 道具として役に立ち、「これ便利」と人に教えたくなるのが価値
  - look: 見た目・動き・手ざわりそのものが面白さ
  動画で見せやすいことや、これまで効いた投稿の形に合わせるために、置き場を変えない。置き場を決めたあとで、その面白さがいちばん伝わる見せ方（結果の文が出る瞬間・結果の画像 など）を考える`;
// 採点・設計書の AI に渡す、案の置き場
export const FUN_PLACE_SCORE_RULE = "- 面白さの置き場が付いている案は、その置き場の面白さがどれだけ強いかで見る（中身・言葉・役に立つの案を、操作の面白さや動画で動きが映えるかでは減点しない。結果の画像や一文で伝わればよい）";
export const funPlaceDesignText = (v: unknown) => {
  const k = parseFunPlace(v);
  return k ? `\n面白さの置き場（アイデアのときに決めた）: ${FUN_PLACES[k]}。ここにいちばん手をかけ、ほかは、この面白さのじゃまをしない程度にそろえる` : "";
};
