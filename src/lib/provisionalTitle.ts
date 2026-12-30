// 名前の「（仮）」（12/30 に運営者が決めた）
// 運営者の企画から作った案件は、名前に「（仮）」が付いたまま（例: ボロボロスマホ大掃除（仮））で、ツールを作り、動画の帯・公開サイトにもそのまま出ていた。
// 作り始めたら（最初の版を入れたら）名前から外し、外に出す所（公開サイトの名前・動画の帯）でも外す
const MARK = /\s*[（(]\s*仮\s*[）)]/;

// 印があるか（印だけの名前も、あるとみなす）
export const hasProvisional = (title: string): boolean => MARK.test(title);

// 印を外す。印がない名前は、空白も含めてそのまま返す（PR の手元のレビューの指摘）。外すと空になるなら元のまま
export function stripProvisional(title: string): string {
  if (!hasProvisional(title)) return title;
  const t = title.replace(new RegExp(MARK.source, "g"), "").trim();
  return t || title;
}
