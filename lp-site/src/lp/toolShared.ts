// みんなで共有する保存の窓口（window.labShared）の決まり。ダッシュボードと公開サイトの両方で使う（docs/design-tool-limits.md の ①）
// - できること（11/29 に運営者が決めた。訪問者が書いた自由な文は保存しない）
//   pick(番号): 決めた選択肢から1つ選ぶ（1つのツールの1つの版で、1ブラウザ1票。選び直せる）→ 選択肢ごとの人数
//   score(数): 数を入れる（1ブラウザの一番よい記録だけ残す）→ 何人中何位・上位何%
//   count(): これまでに遊んだ人数（今ある「使った」の記録から数える）
// - 選択肢とスコアの決まり（spec）は、ツールのコードには書かせず、ツールを入れるときに <script type="application/json" id="lab-shared"> で添える。
//   人が公開を承認したときに、そのツールのコードと一緒に承認する（ダッシュボードの src/lib/toolAi.ts と同じ仕組み）
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

export const TOOL_SHARED_CHOICES_MAX = 12;
export const TOOL_SHARED_CHOICE_LEN = 30;
// スコアとして受け付ける数の範囲の上限（絶対値）
export const TOOL_SHARED_SCORE_ABS_MAX = 1_000_000_000;

// 「みんなで共有する保存」を使えるようにしたか。false のあいだは、公開サイトのサーバー（/api/tool-shared）が、どんな頼みにも unavailable と答える
// 11/29 に、ダッシュボードの needs.ts の保存の場所の ready と一緒に true にした。急いで止めたいときは、ダッシュボードの緊急停止（公開サイトに伝わる）か、ここを false にして出し直す
export const TOOL_SHARED_LIVE = true;

export type ToolSharedSpec = {
  // pick で選べるもの（決めた選択肢の名前。1〜TOOL_SHARED_CHOICES_MAX 個）。なければ pick は使えない
  choices?: string[];
  // score の決まり。order: desc は大きいほどよい・asc は小さいほどよい。min・max は受け付ける数の範囲（整数でなくてよい）。なければ score は使えない
  score?: { order: "desc" | "asc"; min: number; max: number };
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const okNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= TOOL_SHARED_SCORE_ABS_MAX;

// 添えられた決まりを確かめる。正しければ決まり、だめなら理由（ツールを入れる人に返す）
export function toolSharedSpecOf(v: unknown): ToolSharedSpec | string {
  if (!isObj(v)) return "共有の保存の決まり（lab-shared）は、{\"choices\": […], \"score\": {…}} の形の JSON にしてください";
  const out: ToolSharedSpec = {};
  if (v.choices !== undefined) {
    const c = v.choices;
    if (!Array.isArray(c) || c.length < 2 || c.length > TOOL_SHARED_CHOICES_MAX) return `lab-shared の choices は、2〜${TOOL_SHARED_CHOICES_MAX}個の選択肢の名前の配列にしてください`;
    if (!c.every((x) => typeof x === "string" && x.trim() === x && x.length > 0 && x.length <= TOOL_SHARED_CHOICE_LEN)) return `lab-shared の choices の名前は、空でなく前後に空白のない${TOOL_SHARED_CHOICE_LEN}文字以内にしてください`;
    if (new Set(c).size !== c.length) return "lab-shared の choices に、同じ名前が2つあります";
    out.choices = c as string[];
  }
  if (v.score !== undefined) {
    const sc = v.score;
    if (!isObj(sc) || (sc.order !== "desc" && sc.order !== "asc") || !okNum(sc.min) || !okNum(sc.max) || sc.min >= sc.max) return `lab-shared の score は、{"order": "desc" か "asc", "min": 数, "max": 数}（min は max より小さく、絶対値は${TOOL_SHARED_SCORE_ABS_MAX.toLocaleString("en-US")}まで）にしてください`;
    out.score = { order: sc.order, min: sc.min, max: sc.max };
  }
  if (!out.choices && !out.score) return "lab-shared には、choices か score の少なくとも一方を書いてください";
  return out;
}

// ツールのコードが、共有の保存の窓口を使っているか
export const usesToolShared = (html: string): boolean => /\blabShared\b/.test(html);

// 枠の中の window.labShared の答え
// pick: { ok: true, counts: 選択肢ごとの人数, mine: 自分の選んだ番号 }
// score: { ok: true, rank: 何位（1から）, total: 記録のある人数, best: 自分の一番よい記録 }
// count: { ok: true, players: 遊んだ人数 }
// 失敗: { ok: false, reason }（unavailable: 使えない・limit: 今日はここまで・invalid: 入力がおかしい・failed: うまくいかなかった）
export const TOOL_SHARED_REASONS = ["unavailable", "limit", "invalid", "failed"] as const;
export type ToolSharedReason = (typeof TOOL_SHARED_REASONS)[number];
export type ToolSharedOp = { op: "pick"; choice: number } | { op: "score"; value: number } | { op: "count" };
export type ToolSharedAnswer =
  | { ok: true; op: "pick"; counts: number[]; mine: number }
  | { ok: true; op: "score"; rank: number; total: number; best: number }
  | { ok: true; op: "count"; players: number }
  | { ok: false; reason: ToolSharedReason };

const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// 頼みの形を確かめる（だめなら null）。決まり（spec）に合うかは、別に確かめる（sharedOpFits）
export function toolSharedOpOf(v: unknown): ToolSharedOp | null {
  if (!isObj(v)) return null;
  if (v.op === "pick" && nonNegInt(v.choice)) return { op: "pick", choice: v.choice };
  if (v.op === "score" && okNum(v.value)) return { op: "score", value: v.value };
  if (v.op === "count") return { op: "count" };
  return null;
}

// 頼みが、承認した決まりに合うか
export function sharedOpFits(op: ToolSharedOp, spec: ToolSharedSpec): boolean {
  if (op.op === "pick") return !!spec.choices && op.choice < spec.choices.length;
  if (op.op === "score") return !!spec.score && op.value >= spec.score.min && op.value <= spec.score.max;
  return true;
}

// 公開サイトのサーバーの答えを、枠に渡す形にそろえる（決まった形のときだけ受け取り、ほかは failed）
export function toolSharedAnswerOf(d: unknown, want: ToolSharedOp["op"]): ToolSharedAnswer {
  if (!isObj(d)) return { ok: false, reason: "failed" };
  if (d.ok === false) {
    const reason = TOOL_SHARED_REASONS.find((r) => r === d.reason);
    return { ok: false, reason: reason ?? "failed" };
  }
  if (d.ok !== true || d.op !== want) return { ok: false, reason: "failed" };
  if (want === "pick" && Array.isArray(d.counts) && d.counts.length <= TOOL_SHARED_CHOICES_MAX && d.counts.every(nonNegInt) && nonNegInt(d.mine) && d.mine < d.counts.length) {
    return { ok: true, op: "pick", counts: d.counts as number[], mine: d.mine };
  }
  if (want === "score" && nonNegInt(d.rank) && nonNegInt(d.total) && d.rank >= 1 && d.rank <= d.total && okNum(d.best)) return { ok: true, op: "score", rank: d.rank, total: d.total, best: d.best };
  if (want === "count" && nonNegInt(d.players)) return { ok: true, op: "count", players: d.players };
  return { ok: false, reason: "failed" };
}

// ページ（ToolFrame）が、枠の中の window.labShared の頼み（{ __lab: "shared", op } と専用のポート）を中継する。頼みを扱ったら true
// 答えは、頼んだページが渡した専用の通り道（MessageChannel のポート）でだけ返す（toolAi.ts の relayToolAiAsk と同じ）
// 同時に頼めるのは、1つの枠から1つまで（枠の window ごと）
export function relayToolShared(
  e: { data: unknown; ports: readonly { postMessage(m: unknown): void; close(): void }[]; source: unknown },
  askShared: ((op: ToolSharedOp) => Promise<ToolSharedAnswer>) | undefined,
  busy: WeakSet<object>,
): boolean {
  const d = e.data as { __lab?: unknown; op?: unknown } | null;
  if (!d || typeof d !== "object" || d.__lab !== "shared") return false;
  const port = e.ports[0];
  if (!port || e.ports.length !== 1) return true;
  const reply = (a: ToolSharedAnswer) => { try { port.postMessage(a); } catch { /* 頼んだページがもうない */ } port.close(); };
  if (!askShared) { reply({ ok: false, reason: "unavailable" }); return true; }
  const op = toolSharedOpOf(d.op);
  if (!op) { reply({ ok: false, reason: "invalid" }); return true; }
  const src = e.source;
  if (!src || typeof src !== "object" || busy.has(src)) { reply({ ok: false, reason: "failed" }); return true; }
  busy.add(src);
  void askShared(op).catch((): ToolSharedAnswer => ({ ok: false, reason: "failed" })).then(reply).finally(() => { busy.delete(src); });
  return true;
}

// 枠の中で答えを待つ長さ（ミリ秒）
export const TOOL_SHARED_WAIT_MS = 15_000;
