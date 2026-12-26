import { CHAMPION_MIN } from "./aims";
import { db } from "./db";

// 挑戦枠（12/12 に運営者が決めた）
// アイデアがどれも無難だった。決まりの文を直しても、AIが出す案の幅はあまり変わらず、3社の点が大きく割れる案もほとんど出ていなかった
// （それまでの231案のうち、作者ではない2社の点が3点以上割れた案は14案。推し枠は、1日に2件以上作る回にしか働かず、一度も選ばれていなかった）。
// そこで、毎回1社に、回ごとに変わる「空気」の「広がる」の案を1つ多く出させ、2回に1回は、その案を1件目に選ぶ（1社が強く推したときだけ）。
// - 空気と頼む社は、挑戦枠を頼んだ回数で順に入れ替える（1つの空気に寄らないように）
//   日付で回すと、アイデア出しを休む日（当たりの兆しに集中する日・予算で休む日）に当たった空気が飛ばされ、
//   1日おきにしか動かない時期は「選ぶ回」に一度も当たらないことがあった（運営者が気づいた）
// - 越えない線は、ふだんの決まりと同じ（実在の人・差別・人をばかにする・性的なもの・事件や事故や災害を笑いにすること）
// - 選ぶときは平均点ではなく、作者ではない会社のAIが CHAMPION_MIN 点以上を付けたか（尖った案は平均点では負けやすいため）
// - 朝会が「広がる」以外のねらいを優先した日は、そちらを1件目にし、挑戦枠は2件目以降にだけ入れる（loop.ts の gatherAndScoreIdeas）
// - 挑戦枠の案は、自動で公開せず、運営者が毎回承認する（Hitoride の名前で出るため）
// 12/27 に運営者が決めた: 3社すべてに1件ずつ頼む（空気は社ごとに別）。「広がる」の在庫を足すアイデア出しでも頼む。空気に「ありえない前提」を足した
// - それまで一度も頼まれていなかった（12/22 から、アイデア出しのほとんどが「広がる」の在庫づくり（ねらいを決めて頼む回）になり、ねらいを決めた回では頼まない決まりだったため）
// - 運営者が「リアリティのあるものしか出ない」と気づいた（伸びた「斬れぬ赤こんにゃく」のような、ありえない前提で笑わせる作品の入口がなかった）。費用は1回に3件増えて、月2,000円ほど

export type ChallengeMood = { key: string; label: string; how: string };
export const CHALLENGE_MOODS: readonly ChallengeMood[] = [
  { key: "silly", label: "くだらない", how: "大人がやる意味がまったくないのに、つい笑ってしまう" },
  { key: "black", label: "ブラック", how: "世の中の理不尽や、口に出さない本音を、皮肉で笑う（特定の人や弱い立場の人を笑いものにしない）" },
  { key: "eerie", label: "不気味", how: "ちょっと怖い・気味が悪いのに、つい見てしまう（血や体の傷などのむごい描写はしない）" },
  { key: "sad", label: "切ない", how: "笑えるのに、少しさみしい・胸がきゅっとなる" },
  { key: "mean", label: "意地悪", how: "ゲームの仕掛けが、遊ぶ人の予想をわざと裏切る・困らせる（遊ぶ人本人をからかったり、点数以外で評価したりはしない。本当に損をさせない）" },
  { key: "overblown", label: "大げさ", how: "ささいなことを、ばかばかしいほど大きく、本気で扱う" },
  { key: "gross", label: "下品", how: "うんち・おなら・鼻くそくらいの、子どもが笑う下品さ（性的なものはしない）" },
  { key: "absurd", label: "ありえない前提", how: "現実にはありえない設定や、誰もが知るお約束を逆手に取った前提を、見た目と手ざわりは本物らしく、本気で作る（例: 魔法使いの修行で、ただの洗濯物をたたむ。作品名・キャラクターは出さない）" },
];

// これまでに挑戦枠を頼んだ回の数（頼んだときに経過に残す印 idea-challenge-ask を数える。見るだけの回は残さないので数えない）
// 案が出たかでは数えない（頼んだ社の答えが形の違いなどで候補にならない回が続くと、同じ社・同じ空気のまま進まなくなるため。PR #398 の ai-review の指摘）
export function challengeRounds(): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'idea-challenge-ask'").get() as { n: number }).n;
}

// n 回目（0から）の挑戦枠: 社ごとの空気と、挑戦案を選ぶ回か（2回に1回。最初の回は選ぶ回）
// 3社すべてに、別々の空気で1件ずつ頼む（12/27）。空気は回と社の順で回す（社の数と空気の数が割り切れなくても、続けて頼めば全部の空気を回る）
export function challengeOf<T>(authors: readonly T[], n: number): { asks: { author: T; mood: ChallengeMood }[]; pickRound: boolean } | null {
  if (!authors.length) return null;
  const k = CHALLENGE_MOODS.length;
  const asks = authors.map((author, i) => ({ author, mood: CHALLENGE_MOODS[(n * authors.length + i) % k] }));
  return { asks, pickRound: n % 2 === 0 };
}

export const challengeLabel = (key: string | undefined) => CHALLENGE_MOODS.find((m) => m.key === key)?.label ?? null;

// アイデア出しに渡す、挑戦枠の頼み
export function challengeText(m: ChallengeMood): string {
  return `\n\nこの回は挑戦枠: 「広がる」の案を1件だけ、空気「${m.label}」（${m.how}）で出す。無難にまとめず、この空気がはっきり伝わることを、ほかの良さ（分かりやすさ・届けやすさ）より優先する。何をするものかが1秒で伝わることと、もう1回やりたくなるか・人に見せたくなるかは、ふだんどおり考える。越えない線はふだんと同じ（実在の人物・団体・既存の作品を使わない。差別・人をばかにする・いじるネタ・性的なネタはしない。事件・事故・災害・病気・死を笑いにしない）。この回は、過去の教訓・成績・話題の投稿をわざと渡していない（過去の結果に寄せず、空気で考えるため）`;
}

// 挑戦枠の案を1件目に選ぶか。挑戦枠の「広がる」の案のうち、作者ではない会社のAIが CHAMPION_MIN 点以上を付けた案を、付けた点の高い順に試す
// accept で外れた案（作ってよい件数の上限など）は飛ばす。当てはまる案がなければ null
export function pickChallenge<T extends { challenge: boolean; aim: string; top: number | null; avg: number }>(list: readonly T[], accept: (x: T) => boolean): T | null {
  const ok = list.filter((x): x is T & { top: number } => x.challenge && x.aim === "spread" && x.top !== null && x.top >= CHAMPION_MIN)
    .sort((a, b) => b.top - a.top || b.avg - a.avg);
  for (const x of ok) if (accept(x)) return x;
  return null;
}
