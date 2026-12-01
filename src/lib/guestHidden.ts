import { db, type ProjectRow } from "./db";
import { getProject, logEvent } from "./loop";

// 来訪者に見せない案件（運営者が決める。12/1 に運営者が決めた。案件84のように、企画の言葉を外に出したくない案件のため）
// 消さずに印を付けるだけなので、記録（費用・経過・AIの入出力）は残り、運営者の画面には今までどおり出る
// 来訪者には、案件の画面・プレビュー（/lp）は見つからないことにし、案件の一覧・判断待ち・ライブの出来事から外す

export const hiddenForGuest = (p: Pick<ProjectRow, "guest_hidden">, owner: boolean) => !owner && p.guest_hidden === 1;

// 今の値の確かめ・印の更新・経過の記録を、1つのトランザクションで行う（経過の書き込みが失敗したら、印も戻す。PR #273 の ai-review の指摘）
export function setGuestHidden(projectId: number, hidden: boolean) {
  db().transaction(() => {
    const p = getProject(projectId);
    if (!p) throw new Error("案件が見つかりません");
    if ((p.guest_hidden === 1) === hidden) return;
    db().prepare("UPDATE projects SET guest_hidden = ? WHERE id = ?").run(hidden ? 1 : 0, projectId);
    logEvent(projectId, "human", "guest-hide", hidden ? "来訪者に見せないようにしました（運営者の画面には残ります）" : "来訪者にも見せるようにしました");
  }).immediate();
}
