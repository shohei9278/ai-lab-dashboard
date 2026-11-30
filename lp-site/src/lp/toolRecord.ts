// URLで呼び出せる記録の窓口（window.labRecord）の決まり。ダッシュボードと公開サイトの両方で使う（提案箱 #134。docs/design-tool-limits.md の「⑥ URLで呼び出せる記録」）
// - できること
//   save(数の配列): 決めた項目の数（家の通り道の幅・高さ など）を保存し、推測されにくいランダムな番号（id）を受け取る。ページは URL の末尾に #k=番号 を付ける
//   load(): 今のページの URL の #k=番号 の記録を読む（番号がない・見つからない・期限を過ぎたものは none）
// - 保存するのは数（と、まだ測っていない項目の null）だけ。訪問者が書いた自由な文は保存しない（提案のとおり）
// - 番号は URL の # のあと（フラグメント）に付ける。# のあとはサーバー・アクセス解析・参照元に送られないので、番号が外に漏れにくい
// - 1年（TOOL_RECORD_KEEP_DAYS）開かれなかった記録は消す（Supabase の purge_tool_ai_ip。ダッシュボードが5分ごとに呼ぶ）
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

// 1つの記録に入れられる項目の数の上限
export const TOOL_RECORD_FIELDS_MAX = 20;
// 1つの項目の数の範囲の上限（絶対値）
export const TOOL_RECORD_ABS_MAX = 1_000_000;
// 開かれなかった記録を残す日数
export const TOOL_RECORD_KEEP_DAYS = 365;
// 書き込み（save）の1日の回数（1ブラウザ・1つの接続元）。Supabase の record_save にも同じ数を書いている
export const TOOL_RECORD_VISITOR_DAY_MAX = 20;
export const TOOL_RECORD_IP_DAY_MAX = 60;
// 枠の中で答えを待つ長さ（ミリ秒）
export const TOOL_RECORD_WAIT_MS = 15_000;

// URLで呼び出せる記録を使えるようにしたか。false のあいだは、公開サイトのサーバー（/api/tool-record）が、どんな頼みにも unavailable と答える
// ダッシュボードの needs.ts の record の ready と一緒に true にした。急いで止めたいときは、ダッシュボードの緊急停止（公開サイトに伝わる）か、ここを false にして出し直す
export const TOOL_RECORD_LIVE = true;

// 番号: 12バイトの乱数を base64url にした16文字（推測されにくい。サーバーが作る）
export const TOOL_RECORD_ID = /^[A-Za-z0-9_-]{16}$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const okNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= TOOL_RECORD_ABS_MAX;

// 保存する数の配列を確かめる（1〜TOOL_RECORD_FIELDS_MAX 個。数か null だけ）。だめなら null
export function toolRecordValuesOf(v: unknown): (number | null)[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > TOOL_RECORD_FIELDS_MAX) return null;
  return v.every((x) => x === null || okNum(x)) ? (v as (number | null)[]) : null;
}

// ツールのコードが、記録の窓口を使っているか
export const usesToolRecord = (html: string): boolean => /\blabRecord\b/.test(html);

// URL の # のあとから番号を取り出す（#k=番号。ほかの形・おかしな番号は null）
export function recordIdFromHash(hash: string): string | null {
  const m = /^#k=([A-Za-z0-9_-]{16})$/.exec(hash);
  return m ? m[1] : null;
}

// 保存が終わったときの呼び出す URL と、ページの URL を書き換えてよいか
// start: 保存を始めたときのページの URL（# のあとも含む）。current: 答えが届いたときのページの URL
// - 呼び出す URL は、start の # より前に #k=番号 を付けたもの
// - 書き換えるのは、ページの URL が保存を始めたときから # のあとまで変わっていないときだけ（答えを待つ間に、同じツールの別の #k リンクへ移ったら、移った先の番号を上書きしない。PR #269 のレビューの指摘）
export function recordSaveUrl(start: string, current: string, id: string): { url: string; replace: boolean } {
  const i = start.indexOf("#");
  const base = i < 0 ? start : start.slice(0, i);
  return { url: `${base}#k=${id}`, replace: current === start };
}

// 枠の中の window.labRecord の答え
// save: { ok: true, op: "save", id: 番号, url: 呼び出す URL }
// load: { ok: true, op: "load", id: 番号, values: 数の配列 }
// 失敗: { ok: false, reason }（none: 呼び出す記録がない・unavailable: 使えない・limit: 今日はここまで・invalid: 入力がおかしい・failed: うまくいかなかった）
export const TOOL_RECORD_REASONS = ["none", "unavailable", "limit", "invalid", "failed"] as const;
export type ToolRecordReason = (typeof TOOL_RECORD_REASONS)[number];
export type ToolRecordOp = { op: "save"; values: (number | null)[] } | { op: "load" };
export type ToolRecordAnswer =
  | { ok: true; op: "save"; id: string; url: string }
  | { ok: true; op: "load"; id: string; values: (number | null)[] }
  | { ok: false; reason: ToolRecordReason };

// 頼みの形を確かめる（だめなら null）
export function toolRecordOpOf(v: unknown): ToolRecordOp | null {
  if (!isObj(v)) return null;
  if (v.op === "save") {
    const values = toolRecordValuesOf(v.values);
    return values ? { op: "save", values } : null;
  }
  if (v.op === "load") return { op: "load" };
  return null;
}

// 公開サイトのサーバーの答え（save は id、load は id と values）を確かめる。決まった形のときだけ受け取り、ほかは failed
export function toolRecordServerAnswerOf(d: unknown, want: ToolRecordOp["op"]): { id: string; values?: (number | null)[] } | ToolRecordReason {
  if (!isObj(d)) return "failed";
  if (d.ok === false) return TOOL_RECORD_REASONS.find((r) => r === d.reason) ?? "failed";
  if (d.ok !== true || d.op !== want || typeof d.id !== "string" || !TOOL_RECORD_ID.test(d.id)) return "failed";
  if (want === "save") return { id: d.id };
  const values = toolRecordValuesOf(d.values);
  return values ? { id: d.id, values } : "failed";
}

// ページ（ToolFrame）が、枠の中の window.labRecord の頼み（{ __lab: "record", op } と専用のポート）を中継する。頼みを扱ったら true
// 答えは、頼んだページが渡した専用の通り道（MessageChannel のポート）でだけ返す（toolShared.ts の relayToolShared と同じ）
// 同時に頼めるのは、1つの枠から1つまで（枠の window ごと）
export function relayToolRecord(
  e: { data: unknown; ports: readonly { postMessage(m: unknown): void; close(): void }[]; source: unknown },
  askRecord: ((op: ToolRecordOp) => Promise<ToolRecordAnswer>) | undefined,
  busy: WeakSet<object>,
): boolean {
  const d = e.data as { __lab?: unknown; op?: unknown } | null;
  if (!d || typeof d !== "object" || d.__lab !== "record") return false;
  const port = e.ports[0];
  if (!port || e.ports.length !== 1) return true;
  const reply = (a: ToolRecordAnswer) => { try { port.postMessage(a); } catch { /* 頼んだページがもうない */ } port.close(); };
  if (!askRecord) { reply({ ok: false, reason: "unavailable" }); return true; }
  const op = toolRecordOpOf(d.op);
  if (!op) { reply({ ok: false, reason: "invalid" }); return true; }
  const src = e.source;
  if (!src || typeof src !== "object" || busy.has(src)) { reply({ ok: false, reason: "failed" }); return true; }
  busy.add(src);
  void askRecord(op).catch((): ToolRecordAnswer => ({ ok: false, reason: "failed" })).then(reply).finally(() => { busy.delete(src); });
  return true;
}
