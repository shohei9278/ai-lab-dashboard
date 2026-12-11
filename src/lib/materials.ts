import { db } from "./db";

// 材料が実際に AI に届いているか（12/5 に運営者が決めた。集めた話題の投稿・欲しい声の多くがアイデア出しに届いていなかったことが分かり、
// ほかの材料でも同じことが起きうるため。材料ごとに「集めた数」と「AI に渡した数」を数えて、AI の成績の画面に出す）
// - 話題の投稿・欲しい声は、12/4 から付けている「アイデア出しに渡した時刻」（idea_used_at）で数える
// - 外の声・SNSのコメント・調べもの・教訓は、AI に渡す文を作るときに、どの場面で渡したかを material_seen に残す（12/6 から）
//   AI を呼ぶ前に文を作った時点で残すので、そのあと予算の上限などで呼ばなかった回も「渡した」に入る

export type MaterialKind = "voice" | "comment" | "research" | "lesson";

// 渡した材料の印を残す（同じ材料・同じ場面は、回数と最後の時刻だけ更新する）
export function markSeen(kind: MaterialKind, ids: readonly number[], scene: string): void {
  if (!ids.length) return;
  const st = db().prepare(
    "INSERT INTO material_seen (kind, item_id, scene) VALUES (?, ?, ?) ON CONFLICT(kind, item_id, scene) DO UPDATE SET last_at = datetime('now'), n = n + 1",
  );
  db().transaction(() => { for (const id of new Set(ids)) st.run(kind, id, scene); })();
}

export const MATERIAL_DAYS = 30;

export type MaterialReach = { key: string; label: string; where: string; collected: number; passed: number; scenes: { scene: string; n: number }[] };

// 直近 days 日に集めた材料のうち、AI に一度でも渡したもの
export function materialReach(days = MATERIAL_DAYS): MaterialReach[] {
  const since = `-${days} days`;
  const count = (sql: string) => (db().prepare(sql).get(since) as { n: number }).n;
  const seen = (kind: MaterialKind, table: string, where: string) => {
    const base = `FROM ${table} t WHERE ${where}`;
    return {
      collected: count(`SELECT COUNT(*) AS n ${base}`),
      passed: count(`SELECT COUNT(*) AS n ${base} AND EXISTS (SELECT 1 FROM material_seen s WHERE s.kind = '${kind}' AND s.item_id = t.id)`),
      scenes: db().prepare(`SELECT s.scene, COUNT(DISTINCT s.item_id) AS n FROM material_seen s JOIN ${table} t ON t.id = s.item_id WHERE s.kind = '${kind}' AND ${where} GROUP BY s.scene ORDER BY n DESC, s.scene`).all(since) as { scene: string; n: number }[],
    };
  };
  const used = (table: string, where: string) => ({
    collected: count(`SELECT COUNT(*) AS n FROM ${table} t WHERE ${where}`),
    passed: count(`SELECT COUNT(*) AS n FROM ${table} t WHERE ${where} AND t.idea_used_at IS NOT NULL`),
  });
  // 集めた数は、読めた投稿全部（リンク先の画面を撮れなかったものも入れる。撮れたものだけを渡すので、撮れなかったものは「まだ」に残る。PR #326 の ai-review の指摘）
  const viral = used("viral_posts", "t.status = 'ok' AND t.at >= datetime('now', ?)");
  const wants = used("user_wants", "t.status = 'ok' AND t.at >= datetime('now', ?)");
  return [
    { key: "viral", label: "話題の投稿", where: "アイデア出し（リンク先の画面を撮れたものだけ）", ...viral, scenes: viral.passed ? [{ scene: "アイデア出し", n: viral.passed }] : [] },
    { key: "wants", label: "欲しい声", where: "アイデア出し（困りごと・需要のねらいの回だけ）", ...wants, scenes: wants.passed ? [{ scene: "アイデア出し", n: wants.passed }] : [] },
    { key: "voice", label: "外の声", where: "アイデア出し・判断・朝の計画・週の会議（新しい順に40件まで）", ...seen("voice", "external_voices", "t.at >= datetime('now', ?)") },
    { key: "comment", label: "SNSのコメント", where: "アイデア出し・判断・朝の計画・週の会議（新しい順に10件まで）", ...seen("comment", "sns_comments", "t.fetched_at >= datetime('now', ?)") },
    { key: "research", label: "調べもの", where: "アイデア出し・判断・朝の計画・週の会議（新しい順に8件まで）", ...seen("research", "research", "t.status IN ('answered', 'unknown') AND t.at >= datetime('now', ?)") },
    // 教訓は、あとで無効にしたものも数える（集めて渡した実績まで消さないように。渡すのは有効なものだけ。PR #326 の ai-review の指摘）
    { key: "lesson", label: "教訓", where: "アイデア出し（20件まで）・朝の計画（10件まで。どちらも有効な教訓だけ）", ...seen("lesson", "lessons", "t.at >= datetime('now', ?) AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = t.project_id AND p.demo = 1)") },
  ];
}
