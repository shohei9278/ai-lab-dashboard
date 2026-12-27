// 見た目の物差し（0〜3）。公開前の、遊んでいる画面の確かめ（lookCheck.ts）と、伸びた作品の画面の読み取り（reactionMedia.ts）で同じものを使う
export const LOOK_SCORES = {
  texture: "質感: 0=文字とボタンだけ / 1=平らな図形・単純なイラスト / 2=影やグラデーションのある丁寧な絵 / 3=光・影・素材感があり、本物らしい絵・写真・立体",
  response: "動きの応え（触ったとき、画面がどれだけ応えるか）: 0=ほとんど変わらない / 1=数字や小さな部分だけ / 2=主役の物がはっきり動く・変形する / 3=主役に加えて、光・破片・画面全体の動きなどが重なる",
  scenes: "場面の変化: 0=ずっと同じ / 1=結果の文字や枠が出るだけ / 2=結果で別の画面になる / 3=いくつもの場面に切り替わる",
  climax: "結果の瞬間: 0=何も起きない / 1=静かに出る / 2=演出が1つある / 3=暗転・カットイン・光などが重なる",
  world: "世界観: 0=標準の部品のまま / 1=配色はそろっている / 2=背景・文字・ボタンまで題材に合わせてある / 3=どのコマを切り取ってもその作品だと分かる",
  full: "画面の使い方（遊んでいる途中のコマで見る）: 0=文字や表の中に遊びの部品がある / 1=見出し・遊びの枠・ボタンや説明が上下に並び、遊びの枠は画面の半分ほど / 2=遊びの場面が画面の大部分で、まわりに少し部品がある / 3=画面全体が1つの場面で、部品は場面の上に少しだけ重なる。読む・選ぶのが中心の作品は、いま読む・選ぶものを遊びの場面とみなす",
  quiet: "余計なものの少なさ（遊んでいる途中に見える、遊びに直接要らない文字・数字・ボタン）: 0=とても多い / 1=5つ以上 / 2=2〜4つ / 3=0〜1つ",
} as const;

// 見た目の方向（12/27 に運営者が決めた）: 表現（何で描くか）と作風（どう描くか）。点ではなく分類。設計書で選ばせ（lookCheck.ts の Moment の look）、
// 公開前の確かめで、作品の画面と見本の作風を答えさせ、同じ作風の見本とだけ「質感」「世界観」を比べる
// （今の質感の物差しは本物らしいほど高いので、デフォルメ・手描きを選んだ作品が「見本より下」と本物らしく直されないように。リアルを選んだ作品は今までどおり）
export const LOOK_MEDIUMS = { "3d": "3D（立体）", "2d": "2D の絵", photo: "写真・実写", pixel: "ドット絵", ui: "文字と図形" } as const;
export const LOOK_STYLES = { real: "リアル（本物らしく）", deformed: "デフォルメ（形を崩してかわいく・おもしろく）", handdrawn: "手描き（線や塗りのタッチを見せる）", minimal: "ミニマル（少ない色と単純な形）" } as const;
export type LookMedium = keyof typeof LOOK_MEDIUMS;
export type LookStyle = keyof typeof LOOK_STYLES;
export const isLookMedium = (v: unknown): v is LookMedium => typeof v === "string" && Object.hasOwn(LOOK_MEDIUMS, v);
export const isLookStyle = (v: unknown): v is LookStyle => typeof v === "string" && Object.hasOwn(LOOK_STYLES, v);

// 遊んでいる画面が分かっている投稿（viral_posts の SQL の条件）。読み込みの順番に左右されないよう、ほかを読み込まないここに置く
export const HAS_PLAY_SQL = "json_type(analysis, '$.play.eye') = 'text'";
