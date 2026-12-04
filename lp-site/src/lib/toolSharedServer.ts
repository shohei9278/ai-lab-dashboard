import { sharedOpFits, toolSharedOpOf, type ToolSharedAnswer, type ToolSharedReason, type ToolSharedSpec } from "../lp/toolShared";
import { jstDay } from "./toolAiServer";

// 公開サイトのサーバーで、ツールの「みんなで共有する保存」の頼み（window.labShared）に答える（/api/tool-shared。docs/design-tool-limits.md の ①）
// - 頼みのたびに、公開中の今の版か・人が承認した決まりがあるか・頼みが決まりに合うか（選択肢の番号・スコアの範囲）を確かめる（直接の呼び出しも来る前提）
// - 保存するのは、選んだ番号とスコアの数だけ（自由な文は保存しない）。書き込み（pick・score）は、ブラウザごと・接続元ごとに1日の回数を決める（Supabase の関数で数える）
// - 止めるスイッチ（ダッシュボードの緊急停止）が入っていたら、書き込みも読み出しも断る（Supabase の関数が tool_ai_settings.enabled を見る）
// Supabase への呼び出しは、引数で受け取る（テストで差し替えるため。実際の呼び出しは route.ts）

export type ToolSharedDeps = {
  live: boolean;
  // 接続元の印（日替わりの値で混ぜた IP のハッシュ）と、印を作った日本時間の日付。分からなければ null
  ip: { hash: string; day: string } | null;
  spec: (slug: string, version: number) => Promise<ToolSharedSpec | null>;
  // それぞれ、断られたら理由（limit: 今日の回数を使い切った・unavailable: 止めている／公開中でない・invalid: 決まりに合わない・failed: 予期しない失敗）
  // （断った理由を分けて返す。止めている・関数がないのを「今日はここまで」と伝えない。PR #244 の ai-review の指摘）
  pick: (r: { slug: string; version: number; visitorId: string; ipHash: string; ipDay: string; choice: number }) => Promise<{ counts: number[]; mine: number } | ToolSharedReason>;
  score: (r: { slug: string; version: number; visitorId: string; ipHash: string; ipDay: string; value: number }) => Promise<{ rank: number; total: number; best: number } | ToolSharedReason>;
  count: (r: { slug: string; version: number }) => Promise<number | ToolSharedReason>;
  // 設問ごとの答えをまとめて書き、設問ごと・選択肢ごとの人数を返す（1回の書き込みとして数える）。tally は読むだけ（12/4 に運営者が決めた）
  answers: (r: { slug: string; version: number; visitorId: string; ipHash: string; ipDay: string; picks: (number | null)[] }) => Promise<{ counts: number[][]; mine: (number | null)[] } | ToolSharedReason>;
  tally: (r: { slug: string; version: number }) => Promise<number[][] | ToolSharedReason>;
};

const VISITOR_ID = /^[A-Za-z0-9-]{1,64}$/;
const SLUG = /^[a-z0-9-]{1,40}$/;

export async function answerToolShared(body: unknown, deps: ToolSharedDeps): Promise<ToolSharedAnswer> {
  if (!deps.live) return { ok: false, reason: "unavailable" };
  if (!body || typeof body !== "object") return { ok: false, reason: "invalid" };
  const b = body as Record<string, unknown>;
  if (typeof b.slug !== "string" || !SLUG.test(b.slug) || typeof b.version !== "number" || !Number.isInteger(b.version)) return { ok: false, reason: "invalid" };
  if (typeof b.visitorId !== "string" || !VISITOR_ID.test(b.visitorId)) return { ok: false, reason: "invalid" };
  const op = toolSharedOpOf(b.op);
  if (!op) return { ok: false, reason: "invalid" };
  const spec = await deps.spec(b.slug, b.version);
  if (!spec) return { ok: false, reason: "unavailable" };
  if (!sharedOpFits(op, spec)) return { ok: false, reason: "invalid" };
  // 接続元が分からないときは、みんなで1つの枠を使う（数えずに通すことはしない）
  const ip = deps.ip ?? { hash: "unknown", day: jstDay() };
  const base = { slug: b.slug, version: b.version, visitorId: b.visitorId, ipHash: ip.hash, ipDay: ip.day };
  if (op.op === "pick") {
    const r = await deps.pick({ ...base, choice: op.choice });
    return typeof r === "string" ? { ok: false, reason: r } : { ok: true, op: "pick", counts: r.counts, mine: r.mine };
  }
  if (op.op === "score") {
    const r = await deps.score({ ...base, value: op.value });
    return typeof r === "string" ? { ok: false, reason: r } : { ok: true, op: "score", rank: r.rank, total: r.total, best: r.best };
  }
  // 人数の表が、承認した設問の数・選択肢の数とそろっているときだけ渡す（欠けた表を正しい集計として見せない。PR #311 の ai-review の指摘）
  const fitsPolls = (g: number[][]) => !!spec.polls && g.length === spec.polls.questions && g.every((row) => row.length === spec.polls!.choices);
  if (op.op === "answers") {
    const r = await deps.answers({ ...base, picks: op.picks });
    if (typeof r === "string") return { ok: false, reason: r };
    return fitsPolls(r.counts) ? { ok: true, op: "answers", counts: r.counts, mine: r.mine } : { ok: false, reason: "failed" };
  }
  if (op.op === "tally") {
    const r = await deps.tally({ slug: b.slug, version: b.version });
    if (typeof r === "string") return { ok: false, reason: r };
    return fitsPolls(r) ? { ok: true, op: "tally", counts: r } : { ok: false, reason: "failed" };
  }
  const players = await deps.count({ slug: b.slug, version: b.version });
  return typeof players === "string" ? { ok: false, reason: players } : { ok: true, op: "count", players };
}
