// 公開サイトの一覧の、遊んだ人数の出し方と「人気順」の並べ方（12/18 に運営者が決めた）
// - 人数は、100人以上の作品だけ丸めて出す（少ない作品に「3人が遊んだ」と出すと、かえって人気がないように見えるため）
//   1,000人未満は100人ごと（「300人以上が遊んだ」）、1万人未満は1,000人ごと、それより上は1万人ごとに切り捨てる
// - 人気順は、直近7日の遊んだ人の多い順（累計だと、前に当たった作品がずっと上に居座るため）。同じなら累計、それも同じなら新しい順
export const PLAYS_SHOW_MIN = 100;

export function playsLabel(total: number | null | undefined): string | null {
  if (typeof total !== "number" || !Number.isFinite(total) || total < PLAYS_SHOW_MIN) return null;
  const step = total < 1000 ? 100 : total < 10000 ? 1000 : 10000;
  const n = Math.floor(total / step) * step;
  return `${n.toLocaleString("ja-JP")}人以上が遊んだ`;
}

export type PlaysSortable = { project_id?: number; plays?: number | null; plays7d?: number | null };

export function byPopular<T extends PlaysSortable>(pages: readonly T[]): T[] {
  return [...pages].sort((a, b) => (b.plays7d ?? 0) - (a.plays7d ?? 0) || (b.plays ?? 0) - (a.plays ?? 0) || (b.project_id ?? 0) - (a.project_id ?? 0));
}
