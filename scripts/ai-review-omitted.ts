// GPTのレビューで、差分から外すファイル（機械が作るロックファイル・npm から取って置いたライブラリ）と、そのことの伝え方
// 外したことを伝えないと、package.json だけが変わって見えて「ロックファイルが更新されていない」と誤って指摘する

// ライブラリの中身（1つで12万文字を超えるものがある）を渡すと、差分が途中で切れて、肝心のコードをレビューできなかった（PR #358）
// 中身は一覧（toolLibs.ts）の sha256 とテストで照らし合わせる。外したものは、自動マージでは人が決める（auto-merge-rules.ts の PROTECTED）
// 末尾が / のものはフォルダ
export const OMITTED = ["package-lock.json", "lp-site/package-lock.json", "lp-site/src/lp/libs/"];
const isOmitted = (file: string) => OMITTED.some((x) => (x.endsWith("/") ? file.startsWith(x) : file === x));

// git diff --numstat の行（追加 削除 パス）から、外したファイルの説明を作る
export function omittedNote(numstat: string): string {
  const rows = numstat.split("\n").map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 3 && isOmitted(r[2]));
  if (!rows.length) return "";
  return `差分から省いたファイル（機械が作るため本文は渡していないが、このPRで更新されている）:\n${rows.map(([a, d, p]) => `- ${p}（+${a} −${d}行）`).join("\n")}\nこれらが差分にないことを理由に「更新されていない」とは指摘しないこと。`;
}
