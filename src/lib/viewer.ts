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
// 文の中のSNSの投稿のURLを伏せる（似た話題作の知らせの how など）。スキームの大文字・小文字は区別しない
// URLの始まり（http:// か https://）を前から順に探し、1つ見つけるごとにその終わりを決めて、終わりの次から次のURLを探す（括弧で囲んだURLが空白なしに続いても、2つ目以降も見る）。
// URLの終わり:
// - 空白・山括弧・引用符（" ' ` と “ ” ‘ ’）の手前
// - ホスト名の中の全角のドット（。．｡）は、続く文字が英数字ならホスト名の一部（new URL と同じく . として読む。https://x。com/… は x.com）。そうでなければ文の区切り
// - 全角の記号（〈〉【】「」（）、。など。U+3000〜303F と、全角の英数字を除く U+FF00〜FF65）の手前。全角の英数字（ＡＢＣ・１２３）はURLの一部
// - 半角の ( ) [ ] は、URLの中で対応が取れていればURLの一部（?label=(someone) など）、対応の取れない閉じ括弧はURLを囲む括弧として、その手前
// 末尾の . , ; : ! ? は文の区切りとして残す
const URL_START = /https?:\/\//gi;
const STOP = /[\s<>"'`\u201c\u201d\u2018\u2019]/;
const WIDE_DOT = /[\u3002\uff0e\uff61]/;
const WIDE_ALNUM = /[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/;
const WIDE_MARK = /[\u3000-\u303f\uff00-\uff65]/;
const HOST_CHAR = /[A-Za-z0-9\uff10-\uff19\uff21-\uff3a\uff41-\uff5a-]/;
function urlEnd(s: string, from: number): number {
  const stack: string[] = [];
  let inHost = true;
  let end = s.length;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (STOP.test(c)) { end = i; break; }
    if (inHost && (c === "/" || c === "?" || c === "#")) inHost = false;
    if (WIDE_DOT.test(c)) {
      if (inHost && i + 1 < s.length && HOST_CHAR.test(s[i + 1])) continue;
      end = i; break;
    }
    if (WIDE_MARK.test(c) && !WIDE_ALNUM.test(c)) { end = i; break; }
    if (c === "(" || c === "[") stack.push(c === "(" ? ")" : "]");
    else if (c === ")" || c === "]") {
      if (stack[stack.length - 1] !== c) { end = i; break; }
      stack.pop();
    }
  }
  while (end > from && /[.,;:!?]/.test(s[end - 1])) end--;
  return end;
}
export function maskSnsUrls(s: string): string {
  let out = "";
  let pos = 0;
  URL_START.lastIndex = 0;
  for (let m = URL_START.exec(s); m; m = URL_START.exec(s)) {
    const end = urlEnd(s, m.index + m[0].length);
    const u = s.slice(m.index, end);
    out += s.slice(pos, m.index) + (isSnsPostUrl(u) ? SNS_HIDDEN : u);
    pos = end;
    URL_START.lastIndex = Math.max(end, m.index + 1);
  }
  return out + s.slice(pos);
}
