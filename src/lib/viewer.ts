import { headers } from "next/headers";

// 見ている人が、運営者（あなた）か、公開中のデモを見に来た人か
// proxy が、ログインの印（クッキー）を確かめて x-viewer に入れる。来た人は閲覧だけで、操作はサーバー側で止めている
export async function isOwner(): Promise<boolean> {
  return (await headers()).get("x-viewer") === "owner";
}

// デモ表示で伏せるときの文言
export const HIDDEN = "（デモ表示）伏せています";

// 来た人に見せるときの伏せ方: エラーの詳しい中身（内部の情報が入ることがある）と、コメントの相手の言葉と、AI が決めた公開の時刻の理由（AIの出力のため。案件の画面の予約のカードと同じ。提案箱 #146）
const HIDE_KINDS = new Map([
  ["sns-reply", "（デモ表示）SNSのコメントに返信しました（相手と本文は伏せています）"],
  ["publish-time", "（デモ表示）AIが決めた公開の時刻の理由は伏せています"],
]);
export function maskEventMessage(kind: string, message: string): string {
  if (kind.includes("error")) return "（デモ表示）エラーの詳しい内容は伏せています";
  const hidden = HIDE_KINDS.get(kind);
  if (hidden) return hidden;
  return message;
}
export function maskEventsForGuest<T extends { kind: string; message: string }>(rows: T[], owner: boolean): T[] {
  return owner ? rows : rows.map((e) => ({ ...e, message: maskEventMessage(e.kind, e.message) }));
}
// AI・SNSの呼び出しの失敗の文（APIの応答がそのまま入ることがある）は、来た人には中身を伏せる。失敗したことだけは分かるようにする
export const maskCallError = (error: string | null, owner: boolean): string | null => (error && !owner ? HIDDEN : error);
// 文の中の @アカウント名 を伏せる
export const maskHandles = (s: string) => s.replace(/@[A-Za-z0-9_.-]+/g, "@***");

// SNSの投稿（ほかの人のアカウントの投稿）のURLか。来た人には、出典や話題作のリンクとして出さない（/viral で投稿者と本文を伏せているのと同じ。提案箱 #196）
const SNS_HOSTS = ["x.com", "twitter.com", "threads.net", "threads.com", "bsky.app"];
export function isSnsPostUrl(url: string): boolean {
  let host: string;
  try {
    // 末尾のドット（x.com. のようなDNSのルートの印）は同じ名前を指すので外して比べる
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return false;
  }
  return SNS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}
export const SNS_HIDDEN = "（デモ表示）SNSの投稿は伏せています";
// 文の中のSNSの投稿のURLを伏せる（似た話題作の知らせの how など）。スキームの大文字・小文字は区別しない。山括弧・引用符・かっこはURLの終わりとして扱い、その後の文は残す
export const maskSnsUrls = (s: string) => s.replace(/https?:\/\/[^\s<>"'`（）()「」『』［］、。]+/gi, (u) => (isSnsPostUrl(u) ? SNS_HIDDEN : u));
