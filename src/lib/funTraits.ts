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
