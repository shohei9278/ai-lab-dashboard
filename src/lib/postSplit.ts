// 集客を見直したあとの訪問を、どの投稿から来たかで分ける（提案箱 #260）
// 見直した日で切るだけだと、見直す前に出した投稿からの流入が続いている分まで「見直した後」に入り、
// 見直しの効果を読み違える（案件 #102: 見直した後の訪問1741人のほとんどが以前のX投稿からで、新しい切り口の投稿は訪問0だった）

// 投稿の日ごとの訪問・利用（sns_posts.day_counts）を読む。ない・読めないときは null
// 日ごとの値が有限な数2つの配列でないものが1つでもあれば、読めない記録とする（null や欠けた配列で、集計が止まったり NaN になったりしないように。PR #485 の ai-review の指摘）
const isPair = (x: unknown): x is [number, number] => Array.isArray(x) && x.length === 2 && x.every((n) => typeof n === "number" && Number.isFinite(n));
export const dayCountsOf = (raw: string | null): Record<string, [number, number]> | null => {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    return Object.values(v).every(isPair) ? (v as Record<string, [number, number]>) : null;
  } catch {
    return null;
  }
};

export type SplitPost = { platform: string; angle: string; posted_at: string | null; visits: number; conversions: number; day_counts: string | null };
export type SplitPart = { visits: number; conversions: number };
export type AfterSplit = {
  newPosts: (SplitPart & { platform: string; angle: string })[]; // 見直した後に出した投稿ごと（出した日時の新しい順。同じ日時なら後に並んでいたものを先に）
  newTotal: SplitPart; // 見直した後に出した投稿から
  oldPosts: SplitPart; // 見直す前に出した投稿から（見直した日以降の分）
  oldUnknown: number; // 見直す前に出した投稿のうち、日ごとの記録がまだなく、見直した後の分を分けられないものの数
  other: SplitPart; // 投稿のリンク以外（検索・直接など）。見直した後の全体から、投稿の分を引いた残り
};

// since: 見直した日時（UTC の "YYYY-MM-DD HH:MM:SS"）/ day: 日ごとの記録で「後」に入れる最初の日 / after: 見直した後の全体の訪問・成果
// 投稿の日ごとの数は、その日にそのリンクから来た人の数なので、全体（日ごとの訪問の合計）と足し引きした「それ以外」は目安
export function splitAfterRethink(since: string, day: string, after: SplitPart, posts: SplitPost[]): AfterSplit {
  const newPosts: (AfterSplit["newPosts"][number] & { at: string; i: number })[] = [];
  const oldPosts: SplitPart = { visits: 0, conversions: 0 };
  let oldUnknown = 0;
  for (const [i, p] of posts.entries()) {
    const days = dayCountsOf(p.day_counts);
    const isNew = !!p.posted_at && p.posted_at >= since;
    let v = 0, c = 0;
    if (days) {
      for (const [d, [dv, dc]] of Object.entries(days)) if (d >= day) { v += dv; c += dc; }
    } else if (isNew) {
      // 日ごとの記録がまだない投稿（取り込みの前）は、見直した後に出したものなら累計がすべて「後」の分
      v = p.visits; c = p.conversions;
    } else {
      oldUnknown++;
      continue;
    }
    if (isNew) newPosts.push({ platform: p.platform, angle: p.angle, visits: v, conversions: c, at: p.posted_at ?? "", i });
    else { oldPosts.visits += v; oldPosts.conversions += c; }
  }
  // 表示する件数を絞るので、作った順（id）ではなく出した日時の新しい順に並べる（PR #485 の ai-review の指摘）
  newPosts.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.i - a.i));
  const newTotal = newPosts.reduce((a, p) => ({ visits: a.visits + p.visits, conversions: a.conversions + p.conversions }), { visits: 0, conversions: 0 });
  const other = { visits: Math.max(0, after.visits - newTotal.visits - oldPosts.visits), conversions: Math.max(0, after.conversions - newTotal.conversions - oldPosts.conversions) };
  return { newPosts: newPosts.map((p) => ({ platform: p.platform, angle: p.angle, visits: p.visits, conversions: p.conversions })), newTotal, oldPosts, oldUnknown, other };
}

const NEW_POSTS_SHOWN = 10;
// 判断のAIに渡す文（noun: 成果の呼び名。登録・利用など）
export function afterSplitText(s: AfterSplit, noun: string): string {
  const list = s.newPosts.slice(0, NEW_POSTS_SHOWN).map((p) => `  - ${p.platform}「${p.angle.replace(/\s+/g, " ").slice(0, 40)}」: 訪問${p.visits}・${noun}${p.conversions}`).join("\n");
  const more = s.newPosts.length > NEW_POSTS_SHOWN ? `\n  - ほか${s.newPosts.length - NEW_POSTS_SHOWN}件（古いほうを省略）` : "";
  return `- 見直した後の訪問の内訳（投稿の専用リンクで分けた目安）:
  - 見直した後に出した投稿から: ${s.newPosts.length}件・訪問${s.newTotal.visits}・${noun}${s.newTotal.conversions}${s.newPosts.length ? `\n${list}${more}` : ""}
  - 見直す前に出した投稿から（流入が続いている分）: 訪問${s.oldPosts.visits}・${noun}${s.oldPosts.conversions}${s.oldUnknown ? `（ほかに日ごとの記録がなく分けられない投稿 ${s.oldUnknown}件）` : ""}
  - 投稿のリンク以外（検索・直接など）: 訪問${s.other.visits}・${noun}${s.other.conversions}${s.oldUnknown ? "（日ごとの記録がない、見直す前の投稿からの流入を含むことがある）" : ""}`;
}
