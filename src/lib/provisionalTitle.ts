// 名前の「（仮）」（12/30 に運営者が決めた）
// 運営者の企画から作った案件は、名前に「（仮）」が付いたまま（例: ボロボロスマホ大掃除（仮））で、ツールを作り、動画の帯・公開サイトにもそのまま出ていた。
// 作り始めたら（最初の版を入れたら）名前から外し、外に出す所（公開サイトの名前・動画の帯）でも外す
const PROVISIONAL = /\s*[（(]\s*仮\s*[）)]/g;

export function stripProvisional(title: string): string {
  const t = title.replace(PROVISIONAL, "").trim();
  return t || title;
}

export const hasProvisional = (title: string): boolean => stripProvisional(title) !== title;
