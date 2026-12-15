import { db } from "./db";

// 投稿のハッシュタグ: 見つけてもらうために付ける（宣伝っぽさを抑えるため、前は「使っても1つまで」にしていた）
// - 数は投稿先ごとに決める（snsApi.ts の tagMax・plainTagMax。Threads は1投稿にトピックが1つ）
// - 対象の人が実際に検索・フォローしていそうな言葉と、ツールの種類の言葉を混ぜる。作った言葉は付けない
// - ダッシュボードが集めた「話題の投稿」で実際に使われているタグを数えて、候補としてAIに渡す

const TAG = /(\s*)[#＃]([\p{L}\p{N}_ー・]+)/gu;

// 本文からハッシュタグを取り出す（# と ＃ のどちらも。同じものは1つ）
// タグを最後まで取り出してから、2〜30文字のものだけを使う（長いタグを途中で切って、使われていない別のタグとして数えない。PR #100 の ai-review の指摘）
export function extractTags(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(TAG)) {
    const len = [...m[2]].length;
    if (len >= 2 && len <= 30) out.add(`#${m[2]}`);
  }
  return [...out];
}

// 決まりの数を超えたハッシュタグを、後ろから外す（AIは指示より多く付けることがある。書き直させると費用がかかるので、外す。PR #100 の ai-review の指摘）
export function limitTags(text: string, max: number): string {
  let kept = 0;
  const out = text.replace(TAG, (m) => (kept++ < max ? m : ""));
  return out.replace(/[ \t\u3000]+$/gm, "").trim();
}

// 日本語の投稿か（ひらがな・カタカナ・漢字を含むか）
const isJapanese = (text: string) => /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text);

// 話題の投稿（直近90日・読めたもの）で使われているハッシュタグを、使われた投稿の数（同じなら、いいねの合計）の多い順に返す
// 下書きは日本語なので、日本語の投稿のタグだけを数える（海外の投稿の #gamedev などを候補にしない）
export function popularTags(limit = 15): string[] {
  const rows = db().prepare("SELECT text, COALESCE(likes, 0) AS likes FROM viral_posts WHERE status = 'ok' AND text IS NOT NULL AND at >= datetime('now', '-90 days')").all() as { text: string; likes: number }[];
  const count = new Map<string, { n: number; likes: number }>();
  for (const r of rows) {
    if (!isJapanese(r.text)) continue;
    for (const t of extractTags(r.text)) {
      const c = count.get(t) ?? { n: 0, likes: 0 };
      count.set(t, { n: c.n + 1, likes: c.likes + r.likes });
    }
  }
  return [...count.entries()].sort((a, b) => b[1].n - a[1].n || b[1].likes - a[1].likes).slice(0, limit).map(([t]) => t);
}

// 作る人向けのハッシュタグ（宣伝の投稿には付けない。12/15 に運営者が決めた）
// 見てほしいのは遊ぶ人・使う人。#101（三塁手30人連続アウト）は「#野球 #ブラウザゲーム」の投稿で表示9,000回超・訪問1,400人超になり、
// AI の最初の投稿は「#ブラウザゲーム #個人開発」だった。候補に渡す「話題の投稿」は、個人開発の投稿を集めたものなので、作る人向けのタグに寄っていた
// 大文字・小文字は区別しない。実験の記録（ふつうの投稿。読む人は作る人）には使わない
export const MAKER_TAGS = ["個人開発", "個人開発者", "個人開発アプリ", "アプリ開発", "ゲーム開発", "インディーゲーム開発", "駆け出しエンジニア", "エンジニア", "プログラミング", "プログラミング初心者", "Web制作", "AI開発", "gamedev", "indiedev", "indiegamedev", "buildinpublic"];
const isMakerTag = (tag: string) => MAKER_TAGS.some((t) => t.toLowerCase() === tag.replace(/^[#＃]/, "").toLowerCase());
// 宣伝の文から、作る人向けのハッシュタグを外す（AI が決まりより多く付けたときと同じく、書き直させずに外す）
export function dropMakerTags(text: string): string {
  const out = text.replace(TAG, (m, _sp: string, name: string) => (isMakerTag(name) ? "" : m));
  return out.replace(/[ \t\u3000]+$/gm, "").trim();
}

// 下書きを書くAIに渡す、ハッシュタグの決まり（max: 付けてよい数）。宣伝の投稿（作品を遊ぶ人・使う人に届けるもの）で使う
export function tagRule(max: number): string {
  if (max <= 0) return "ハッシュタグは付けない";
  return `ハッシュタグは${max}つまで（見つけてもらうためのもの。付けなくてもよい）。見てほしいのは遊ぶ人・使う人なので、まず、その題材が好きな人が実際に検索・フォローしていそうな言葉を付ける（例: 野球の遊びなら #野球、編み物の道具なら #編み物、#ハンドメイド作家）。次に、ツールの種類の言葉（例: #ブラウザゲーム #診断メーカー #無料ツール）を添える。#個人開発 のような、作る人向けのタグは付けない（作る人にしか届かない）。作った言葉・長すぎる言葉・誰も使っていなさそうなタグは付けない。本文の最後にまとめて付け、文字数に含める`;
}

// 候補として渡す、実際に使われているタグの一覧（なければ空）。作る人向けのタグは候補にしない
export function tagHints(): string {
  const tags = popularTags(30).filter((t) => !isMakerTag(t)).slice(0, 15);
  return tags.length ? `\n\n参考: 話題の投稿で実際に使われているハッシュタグ（多い順。対象や中身に合うものだけ使い、合わなければ使わない）: ${tags.join(" ")}` : "";
}
