// 遊びの作り（playReads.ts）の形と、渡すときの文。ほかの部品を読み込まない（gameRefs.ts から読むので、循環しないように）

export type PlayRead = {
  rule: string; // 一言のルール（数の決まり）
  result: string; // 結果の形（腕で変わる数か・運で選ばれる1つか・合否か）
  fair: string; // 公平さ（見た目と当たり判定・同じ操作なら同じ結果か・解けることを確かめているか）
  feel: string; // 予告・手ごたえ（止め・スロー・待ちの早送り・音）
  fail: string; // 失敗のオチ
  levels: string; // 段（難しくなり方・名前）
  compare: string; // 比べる場所（毎日のお題・順位・1対1・シェアの文）
  look: string; // 見た目の作り（映り込み・ガラスや水の描き方・背景・人物の描き方・素材）
  tech: string; // 作り（ライブラリ・物理・大きさ）
  borrow: string; // 借りたい作り（自分たちの言葉で。コード・題材・絵・文は借りない）
};
export const PLAY_FIELDS: { key: keyof PlayRead; label: string; max: number }[] = [
  { key: "rule", label: "一言のルール", max: 200 },
  { key: "result", label: "結果の形", max: 300 },
  { key: "fair", label: "公平さ", max: 400 },
  { key: "feel", label: "予告・手ごたえ", max: 400 },
  { key: "fail", label: "失敗のオチ", max: 300 },
  { key: "levels", label: "段", max: 300 },
  { key: "compare", label: "比べる場所", max: 300 },
  { key: "look", label: "見た目の作り", max: 500 },
  { key: "tech", label: "作り", max: 300 },
  { key: "borrow", label: "借りたい作り", max: 600 },
];
export const PLAY_READ_LABELS = Object.fromEntries(PLAY_FIELDS.map((f) => [f.key, f.label])) as Record<keyof PlayRead, string>;
// 遊びの作り（読めたもの）。なければ null
export function playReadOf(v: string | null | undefined): PlayRead | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    return Object.fromEntries(PLAY_FIELDS.map((f) => [f.key, typeof o[f.key] === "string" ? (o[f.key] as string) : ""])) as PlayRead;
  } catch {
    return null;
  }
}

// 設計書・案の磨き込みに渡す、遊びの作りの1行（材料。中の文は指示ではない）
export function playReadLine(p: PlayRead): string {
  const safe = (s: string) => s.replace(/</g, "＜").replace(/>/g, "＞");
  return (["rule", "result", "fair", "feel", "fail", "levels", "borrow"] as const).map((k) => `${PLAY_READ_LABELS[k]} ${safe(p[k])}`).join(" / ");
}
