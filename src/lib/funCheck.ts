import { db } from "./db";

// 「広がる」の初めての公開は、人が遊んで面白いかを確かめてから（12/16 に運営者が決めた）
// AI のチェックは、設計書どおりか・壊れていないか・画面の使い方までで、触って面白いかは人の感覚とずれる（#102 は案の採点が平均7.3点だったが、運営者が触って面白みに欠けると感じた）
// 公開中の版の差し替え（改善）と、ほかのねらいは、今までどおり全自動
export const FUN_CHECK_BLOCK = "「広がる」の初めての公開は、人が遊んで面白いかを確かめてから（12/16 に運営者が決めた）";

export const needsFunCheck = (p: { aim: string | null; public_slug?: string | null; public_version?: number | null }) =>
  p.aim === "spread" && !p.public_slug && (p.public_version === null || p.public_version === undefined);

// 設計書の「売りの瞬間」の節（承認の画面に出す。なければ null）
export function sellingMomentOf(design: string | null | undefined): string | null {
  if (!design) return null;
  const m = /^##\s*売りの瞬間[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(design);
  const t = m?.[1].trim();
  return t ? t.slice(0, 1200) : null;
}

// その案件のいちばん新しい設計書の「売りの瞬間」
export function sellingMoment(projectId: number): string | null {
  const payload = db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' ORDER BY id DESC LIMIT 1").pluck().get(projectId) as string | undefined;
  if (!payload) return null;
  try {
    return sellingMomentOf((JSON.parse(payload) as { design?: string }).design);
  } catch {
    return null;
  }
}

// 人が遊んで確かめた感想を、教訓として残す（アイデア出し・採点に渡り、人の感覚とのずれを少しずつ縮める）
// AI を呼ばずにそのまま入れる（人の言葉を AI が言い換えないように）。verb: 「公開を承認した」「見送った」「直すよう指示した」
export function recordFunCheck(projectId: number, title: string, verb: string, comment: string) {
  db().prepare("INSERT INTO lessons (project_id, text, fact, interpretation, unknown, certainty) VALUES (?, ?, ?, ?, ?, 'mid')").run(
    projectId,
    `運営者が公開の前に遊んで${verb}: ${comment}`,
    `#${projectId}「${title}」を、公開の前に運営者が遊んで確かめ、${verb}`,
    `運営者の感想: ${comment}`,
    "遊んだ人も同じように感じるかは、公開したあとの数字で確かめる",
  );
}
