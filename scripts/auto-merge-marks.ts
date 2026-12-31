// 自動マージのコメントの印のうち、ダッシュボード（src/lib/aiFix.ts）からも読むもの
// ダッシュボードが auto-merge-rules.ts を読むと、レビューの部品（OpenAI・Gemini の SDK）まで取り込むので、印だけをここに分ける（提案箱 #301）
export type PrComment = { body?: string; user?: { login?: string } | null; created_at?: string };
export const REVIEW_BOT = "github-actions[bot]";
export const bot = (c: PrComment) => c.user?.login === REVIEW_BOT && !!c.body;

// 人に回したことの印（同じ PR で何度も知らせない）
export const HUMAN_MARK = "<!-- auto-merge human -->";
export const handedToHuman = (comments: PrComment[]) => comments.some((c) => bot(c) && c.body!.includes(HUMAN_MARK));
