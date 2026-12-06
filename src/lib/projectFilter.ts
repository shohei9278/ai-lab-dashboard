// 案件の一覧の絞り込み（12/6 に運営者が「案件一覧多くなってきたから番号とか名前での絞り込み欲しい」と言った）
// - 番号だけ（「66」「#66」「66 69」「#66,#69」）なら、その番号の案件だけ
// - それ以外は、名前（題名）にその言葉を含む案件。空白で区切ると、すべての言葉を含むもの
// - 大文字・小文字、全角・半角の違いは見ない
export const FILTER_MAX = 100;

const norm = (s: string) => s.normalize("NFKC").toLowerCase();

export type ProjectFilter = { ids: Set<number> } | { words: string[] } | null;

export function parseFilter(raw: string | undefined | null): ProjectFilter {
  const q = norm(raw ?? "").trim().slice(0, FILTER_MAX);
  if (!q) return null;
  const tokens = q.split(/[\s,、]+/).filter(Boolean);
  if (tokens.every((t) => /^#?\d+$/.test(t))) return { ids: new Set(tokens.map((t) => Number(t.replace("#", "")))) };
  return { words: tokens };
}

export function matchProject(p: { id: number; title: string }, f: ProjectFilter): boolean {
  if (!f) return true;
  if ("ids" in f) return f.ids.has(p.id);
  const title = norm(p.title);
  return f.words.every((w) => title.includes(w));
}
