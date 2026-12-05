import { db, getSettings } from "./db";
import { toolApiSpecOf, type ToolApiSpec } from "../../lp-site/src/lp/toolApi";
import { TOOL_SHARED_CHOICES_MAX, TOOL_SHARED_POLL_QUESTIONS_MAX } from "../../lp-site/src/lp/toolShared";

// 人の作業待ち: 作るのに、人が許す仕組み（保存の場所・外部のAPI・その場でAIを呼ぶ など）や、人が用意するもの（素材など）が要るじっくり案件
// （保存の場所・その場で AI・URLで呼び出せる記録だけが要るものは、12/3 から止めずに作る。AUTO_START_KINDS）
// アイデアに「要るもの（needs）」を書かせ、選ばれたら案件にして、作り始める前に止める。人が用意したら（仕組みを作ったら）「済み」にして作り始める
// 何が要る案件が、どれだけ溜まっているかが、次にどの仕組みを作るかを決める材料になる

// ready: その仕組みが今あるか（人が用意すれば、ツールから使えるか）。false のものは「済み」にできない
// その場で AI（③）・みんなで共有する保存（①）・外部の API（②）は 11/29 に使えるようにした（toolAi.ts・toolApiApproval.ts・lp-site の /api/tool-ai・/api/tool-shared・/api/tool-api。docs/design-tool-limits.md）
// 仕組みを作るときに、ツールを作るときの決まり（toolRules・staticToolIssues）も一緒に変えて、ここを true にする
export const NEED_KINDS = {
  // 自由な文は保存しない（選んだ番号とスコアの数だけ。運営者が決めた）
  // 設問ごとの答えの人数（toolShared.ts の answers・tally）は 12/4 に足した。できることとして書く（できないことを強く書くと、比べる遊び自体を出さなくなるため。運営者が決めた）
  store: { label: "保存の場所", hint: `みんなの投票（選んだ人数）・設問ごとの答えの人数（${TOOL_SHARED_POLL_QUESTIONS_MAX}問・${TOOL_SHARED_CHOICES_MAX}択まで）・スコアの順位・遊んだ人数を、ほかの人に見せる（自由な文は保存できない）`, ready: true },
  // 外部の API は、案件ごとに AI が API の決まり（api）を書き、運営者が承認したら作る（toolApi.ts・toolApiApproval.ts。11/29 に運営者が決めた）
  // 承認と却下（第1段）・ツールから呼ぶ中継（第2段）を作り、第3段（11/29）で ready を true にした。承認していない API は「済み」にできない（loop.ts の markNeedsDone）
  api: { label: "外部のAPI", hint: "天気・地図・祝日・翻訳など、外のサービスのデータを呼ぶ。api に API の決まりを書き、運営者が承認したら作る。却下されたら案件は終わる", ready: true },
  // 絵を描くのは、まだできない（文だけ。運営者が決めた）
  ai: { label: "その場でAIを呼ぶ", hint: "訪問者の入力に、AIがその場で短い文で答える・名前を付ける（絵はまだ描けない）", ready: true },
  // 決めた項目の数（幅・高さ など20個まで）を保存し、URL の #k=番号 で呼び出す（提案箱 #134。lp-site の toolRecord.ts・/api/tool-record。自由な文は保存しない。1年開かれなければ消す）
  record: { label: "URLで呼び出せる記録", hint: "決めた項目の数（家の寸法など20個まで）を保存し、短いURLで次に開いたとき・家族のスマホでも呼び出す（自由な文は保存できない。1年開かれなければ消える）", ready: true },
  asset: { label: "素材", hint: "画像・音・フォントなど、人が用意する素材", ready: true },
  other: { label: "そのほか", hint: "上にない、人の作業や仕組み", ready: true },
} as const;
// 人が用意するものがなく、もう使える仕組み（保存の場所・その場で AI・URLで呼び出せる記録）は、作る前に人の作業待ちで止めない（12/3 に運営者が決めた）
// 何を保存するか・AI への指示などは、公開の前の承認で人が確かめる（toolAi.ts の決まりの承認・autoPublishBlocked）。止めていた頃は、人は「済み」を押すだけだった
// 外部の API（決まりを人が承認してから作る）・素材・そのほか（人が用意する）は、今までどおり止める
export const AUTO_START_KINDS: readonly NeedKind[] = ["store", "ai", "record"];
// 作り始める前に人を待つ要るもの（これが空なら、止めずに作り始める）
export const needsToWait = (needs: Need[]) => needs.filter((n) => !AUTO_START_KINDS.includes(n.kind) || !NEED_KINDS[n.kind].ready);
// まだない仕組み（作るまで「済み」にできない）
export const notReady = (needs: Need[]) => needs.filter((n) => !NEED_KINDS[n.kind].ready);
export type NeedKind = keyof typeof NEED_KINDS;
// api: 外部の API の決まり（kind が api のときだけ。toolApi.ts の toolApiSpecOf で確かめたもの）。api_error: 決まりが正しくなかったときの理由（承認の画面に出す）
export type Need = { kind: NeedKind; what: string; why: string; api?: ToolApiSpec; api_error?: string };
export const isNeedKind = (v: unknown): v is NeedKind => typeof v === "string" && Object.hasOwn(NEED_KINDS, v);

// アイデアに書かれた要るものを、決めた形にそろえる（3つまで。種類が違う・中身がないものは外す）
export function needsOf(v: unknown): Need[] {
  if (!Array.isArray(v)) return [];
  const out: Need[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    if (!isNeedKind(o.kind) || typeof o.what !== "string" || !o.what.trim()) continue;
    const n: Need = { kind: o.kind, what: o.what.trim().slice(0, 100), why: typeof o.why === "string" ? o.why.trim().slice(0, 160) : "" };
    if (o.kind === "api") {
      // アイデアのときは api（決まり）を確かめる。保存したものを読み直すときは、確かめた結果（api か api_error）をそのまま使う
      const r = o.api !== undefined ? toolApiSpecOf(o.api) : typeof o.api_error === "string" ? o.api_error.slice(0, 300) : "API の決まり（api）がありません";
      if (typeof r === "string") n.api_error = r;
      else n.api = r;
    }
    out.push(n);
    if (out.length >= 3) break;
  }
  return out;
}

// 人の作業待ちの案件（作り始める前に止めているもの）の条件（SQL）。案件の表を p として使う
export const NEEDS_WAIT_SQL = "p.needs IS NOT NULL AND p.needs_done = 0 AND p.stage = 'idea'";

// 人の作業待ちの案件の数
export function needsWaiting(): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM projects p WHERE p.demo = 0 AND ${NEEDS_WAIT_SQL}`).get() as { n: number }).n;
}

// 長く手が付いていない人の作業待ち（見送りの候補として知らせる）の日数
export const NEEDS_STALE_DAYS = 30;
// 人の作業待ちが、この日数を超えたら運営者に1回知らせる（12/5 に運営者が決めた。#63 が17日止まっていたのに、知らせが来ていなかったため。loop.ts の remindStaleNeeds）
export const NEEDS_REMIND_DAYS = 7;

export type NeedsProject = { id: number; title: string; needs: Need[]; createdAt: string; days: number; demo: boolean };
export type NeedsGroup = { kind: NeedKind; label: string; hint: string; projects: { id: number; title: string; what: string; why: string; days: number }[] };

// 人の作業待ちの案件の一覧（古い順）
export function needsProjects(): NeedsProject[] {
  const rows = db().prepare(`SELECT p.id, p.title, p.needs, p.created_at, p.demo FROM projects p WHERE ${NEEDS_WAIT_SQL} ORDER BY p.id`).all() as { id: number; title: string; needs: string; created_at: string; demo: number }[];
  return rows.map((r) => ({
    id: r.id, title: r.title, needs: needsOf(JSON.parse(r.needs)), createdAt: r.created_at, demo: !!r.demo,
    days: Math.floor((Date.now() - Date.parse(r.created_at.replace(" ", "T") + "Z")) / 86_400_000),
  }));
}

// 要るものの種類ごとにまとめる（「これを作れば、この3件が動く」が見えるように。件数の多い順）
export function needsGroups(list: NeedsProject[] = needsProjects()): NeedsGroup[] {
  const map = new Map<NeedKind, NeedsGroup>();
  for (const p of list) {
    for (const n of p.needs) {
      const g = map.get(n.kind) ?? { kind: n.kind, label: NEED_KINDS[n.kind].label, hint: NEED_KINDS[n.kind].hint, projects: [] };
      g.projects.push({ id: p.id, title: p.title, what: n.what, why: n.why, days: p.days });
      map.set(n.kind, g);
    }
  }
  return [...map.values()].sort((a, b) => b.projects.length - a.projects.length);
}

export const needsWaitMax = () => getSettings().needsWaitMax;
