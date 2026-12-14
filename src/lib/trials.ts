import { db } from "./db";
import { jstDateTime } from "./format";
import { logEvent } from "./loop";
import { modelInfo } from "./models";
import { jstDay } from "./sns";

// 試し: 朝会が決める「何を変えて、いつ・何の数字で判断するか」（運営者が決めた）
// - 投稿から1日では訪問がほとんどないので、翌朝のAIが少ない数字で勝ち負けを決めがちだった。判定日時と、判断に要る訪問の下限を先に決める
// - 判定日時が来るまでは結論を出さない（朝会の材料でも「まだ判断しない」と渡す）
// - 判定日時に訪問が下限に届いていなければ、判断を保留して1回だけ延ばす。延ばしても届かなければ「判断できなかった」で閉じる
// - focus: 新しい案件づくりを休んで、すでに利用が出た公開中の案件の紹介の仕方を変えて比べるもの（既存のツールの集客の実験）
// - 時計は「変更が届いた時」から動かす（運営者が決めた。12/1）: 試しは朝会が計画を保存した時に入るが、変えること（同じ朝会の、同じ案件の宣伝の投稿か直し）が
//   実際に済んだ時刻を started_at に残し、そこから数え始める。届くまでは「開始待ち」で、判定もしない。その朝会の予定がどれも届かずに終わったら、始めずに閉じる
//   数える日: 訪問・登録/利用は日ごとの集計なので、届いたのが昼より前ならその日から、昼以降なら翌日から、hours を日に切り上げた日数分（trialWindow）。
//   判定日時は、数える最後の日が終わった時（日本時間の0時）にする。翌朝の朝会が、そろった日の数字だけで判定する。延ばすときは同じ日数を足す
//   判定の数字は、この期間の中だけで数える（判定が遅れても、期間のあとの流入は入れない）
// - branches: 始めるときに、結果ごとの次の手（「訪問があり遊ぶところまで進めば、同じ見せ方を別の題材でも試す」など）を2〜3個決めて残す（運営者が決めた）。
//   判定の朝は、どの条件に当たったか（matched_branch）を選ばせ、その次の手を今日の予定に入れさせる。
//   結果を見てから、もっともらしい理由を付けて方針を変える余地を減らし、AIが何を根拠に方針を変えたかを、あとから追えるようにするため

export type TrialMetric = "visits" | "conversions";
export type TrialRow = {
  id: number; plan_id: number; project_id: number; created_at: string; question: string; change: string; metric: TrialMetric;
  judge_at: string; hours: number; min_visits: number; focus: number; extended: number; status: "open" | "decided" | "expired";
  verdict: "win" | "lose" | "unclear" | null; result: string | null; decided_at: string | null; decided_by: string | null;
  final_visits: number | null; final_conversions: number | null;
  final_post_visits: number | null; final_post_conversions: number | null; // 判定に回したとき（閉じたとき）の、この間の投稿の専用リンクからの訪問・利用（提案箱 #161）
  // 判定に回したとき（閉じたとき）の、数える日より前（投稿の当日）の投稿分（提案箱 #221）。空なら、final_post_* は当日も含む今までの累計で残した前の形
  final_same_visits: number | null; final_same_conversions: number | null;
  // 1: 判定に回したとき、日ごとの数がまだない投稿の今までの累計を投稿分に含めた（数える日の外も入りうるので、それ以外を出さない）。0: 含めていない。空: 残していない・前の形（PR #426 のレビューの指摘）
  final_post_cumulative: number | null;
  // 1: 宣伝の投稿を評価する試し（判定に回したときに、同じ朝会の同じ案件の宣伝の投稿が済んでいた）。0: 直しだけの試し。空: 判定に回していない・前からある試し
  // 判定に回したことの印も兼ねる（final_post_visits と一緒に入れる。PR #320 の ai-review の指摘）
  promo_trial: number | null;
  branches: string | null; matched_branch: number | null;
  started_at: string | null; // 変えたことが届いた（予定が済んだ）時刻（UTC）。空は開始待ち
  legacy_clock: number; // 1: 前からある試し（入れた時刻から数えていたもの。started_at を足したときに付けた）
};
export type TrialBranch = { if: string; then: string };
export const TRIAL_BRANCHES = { min: 2, max: 3 };
const BRANCH_MAX = 120;
// 結果ごとの次の手（保存したもの）。読めなければ空
export function trialBranches(t: Pick<TrialRow, "branches">): TrialBranch[] {
  try {
    const v = JSON.parse(t.branches ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((b): b is TrialBranch => !!b && typeof b.if === "string" && typeof b.then === "string") : [];
  } catch {
    return [];
  }
}
// 朝会が出した結果ごとの次の手を読む。2〜3個で、どれも条件と次の手の両方を書いたときだけ受け取り、それ以外は null（試しを入れない）
// 欠けたものや4個目を黙って落とすと、決めていなかった場合が「どの条件にも当たらなかった」と残るため（PR #190 の ai-review の指摘）
export function parseBranches(raw: unknown): TrialBranch[] | null {
  if (!Array.isArray(raw) || raw.length < TRIAL_BRANCHES.min || raw.length > TRIAL_BRANCHES.max) return null;
  const out: TrialBranch[] = [];
  for (const b of raw) {
    if (!b || typeof b !== "object") return null;
    const r = b as Record<string, unknown>;
    const c = typeof r.if === "string" ? r.if.trim() : "";
    const t = typeof r.then === "string" ? r.then.trim() : "";
    if (!c || !t) return null;
    out.push({ if: c.slice(0, BRANCH_MAX), then: t.slice(0, BRANCH_MAX) });
  }
  return out;
}
const branchesLine = (bs: TrialBranch[]) => bs.map((b, i) => `${i + 1}. ${b.if} → ${b.then}`).join(" / ");
export const TRIAL_MAX_OPEN = 3; // 同時に試すのは3件まで（多いと、どれも数字が足りなくなる）
export const TRIAL_MAX_NEW = 2; // 1回の朝会で始めるのは2件まで
export const TRIAL_HOURS = { min: 24, max: 168 };
// 判定日時の比べの余裕。試しは朝会のAIの呼び出しが終わったあと（始めて数分後）に入るので、hours が24の倍数だと、
// 判定の朝の朝会は判定日時の数分前に動き、翌朝まで判定されなかった（提案箱 #121）。この分だけ先の試しも、判定日時が来たとみなす
// （24時間の試しを23時間で判定しないよう、1時間より短くする）
export const TRIAL_DUE_GRACE_MS = 30 * 60_000;
// 前からある試し（入れた時刻から数えていたもの）か。届いた時から数える新しい試しとは、始まりの日と判定の余裕を分ける（PR #275 の ai-review の指摘）
// 時刻が同じかでは見分けない（新しい試しでも、入れた時刻と届いた時刻が同じ秒になりうるため）。started_at を足したときにだけ付けた印で見る
const isLegacy = (t: Pick<TrialRow, "legacy_clock">) => t.legacy_clock === 1;
// 判定日時がまだ来ていないか。余裕（TRIAL_DUE_GRACE_MS）は、判定日時が朝会の数分後になる前からある試しだけ。
// 新しい試しは判定日時が日の終わり（0時）なので、余裕を付けると、夜の作り直しで最後の日がそろう前に判定してしまう
const notYet = (t: Pick<TrialRow, "legacy_clock">, judgeAt: string, now: number) => ms(judgeAt) > now + (isLegacy(t) ? TRIAL_DUE_GRACE_MS : 0);
const isWaiting = (t: Pick<TrialRow, "judge_at" | "started_at" | "legacy_clock">, now: number) => !t.started_at || notYet(t, t.judge_at, now);
export const TRIAL_MIN_VISITS = { min: 5, max: 200, default: 20 };
export const VERDICT_LABEL: Record<NonNullable<TrialRow["verdict"]>, string> = { win: "効いた", lose: "効かなかった", unclear: "はっきりしない" };
export const METRIC_LABEL: Record<TrialMetric, string> = { visits: "訪問", conversions: "登録・利用" };

const utc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const ms = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);
const clamp = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

export function openTrials(): TrialRow[] {
  return db().prepare("SELECT * FROM plan_trials WHERE status = 'open' ORDER BY id").all() as TrialRow[];
}
export function listTrials(limit = 20): (TrialRow & { title: string })[] {
  return db().prepare("SELECT t.*, p.title FROM plan_trials t JOIN projects p ON p.id = t.project_id ORDER BY (t.status = 'open') DESC, t.id DESC LIMIT ?").all(limit) as (TrialRow & { title: string })[];
}

const DAY_MS = 86_400_000;
// 日本時間のその日の0時（UTC のミリ秒）と、n 日あとの日付
const jstMidnight = (day: string) => Date.parse(`${day}T00:00:00+09:00`);
const addDays = (day: string, n: number) => jstDay(new Date(jstMidnight(day) + n * DAY_MS));
// 数える日数（hours を日に切り上げる。24時間なら1日・48時間なら2日）
export const trialDays = (hours: number) => Math.max(1, Math.ceil(hours / 24));
// 数え始める日: 届いたのが昼より前ならその日、昼以降なら翌日（日ごとの集計なので、届く前の時間が半日より多く入らないように）
export function trialStartDay(startedAt: string): string {
  const at = ms(startedAt);
  const day = jstDay(new Date(at));
  return new Date(at + 9 * 3_600_000).getUTCHours() < 12 ? day : addDays(day, 1);
}
// 数える期間（日本時間の日付。両端を含む）。開始待ちは null。終わりの日は、判定日時の直前の日（判定日時を延ばせば、期間も延びる）
// 前からある試しは、これまでどおり入れた日から数える（昼の区切りは、届いた時から数える新しい試しだけ）
export function trialWindow(t: Pick<TrialRow, "started_at" | "judge_at" | "legacy_clock">): { from: string; to: string } | null {
  if (!t.started_at) return null;
  return { from: isLegacy(t) ? jstDay(new Date(ms(t.started_at))) : trialStartDay(t.started_at), to: jstDay(new Date(ms(t.judge_at) - 1)) };
}

// 数える期間の中の数字（訪問・登録/利用）と、試しを入れてから判定日時までの宣伝の投稿ごとの数字。開始待ちは 0
// 投稿分（postVisits・postConversions）: この間の投稿の専用リンクからの訪問・利用のうち、数える日の中の分。others: 全体から投稿分を引いた残り（0より下にしない）
// 全体の数字だけだと、投稿の効果と、ほかの流入（検索・別の紹介など）を分けられないため（提案箱 #161）
// 投稿の当日（sameDayVisits・sameDayConversions）: 数える日より前（昼以降に届いて翌日から数えるときの、投稿の当日）の投稿分。全体（数える日だけ）と期間をそろえるため、投稿分から外して別に出す（提案箱 #221）
// 投稿分は、全体（metrics）と同じ単位で数える: 訪問はリンクから来た訪問の行の数、利用は利用の行の数。同じ人の同じ日の利用は、複数の投稿のリンクを踏んでいても1回だけ数える（PR #426 のレビューの指摘）
// posts: 投稿ごとの、数える日の中の訪問・利用（cumulative: 日ごとの数がまだない投稿で、今までの累計）
// 日ごとの数（sns_post_hits）がまだない投稿（入れてから、まだ取り込んでいない）は、これまでどおり今までの累計を数える日の中として数える（NO_POST_WIN で投稿分が0にならないように）
// cumulative: そうした累計を投稿分に含めたか。含めたときは、数える日の中の投稿分を確定できないので、内訳に「それ以外」を出さない（PR #426 のレビューの指摘）
export type TrialPost = { platform: string; angle: string; visits: number; conversions: number; cumulative: boolean };
export type TrialStats = { visits: number; conversions: number; postVisits: number; postConversions: number; otherVisits: number; otherConversions: number; sameDayVisits: number; sameDayConversions: number; cumulative: boolean; posts: TrialPost[] };
export function trialStats(t: Pick<TrialRow, "project_id" | "created_at" | "started_at" | "judge_at" | "legacy_clock">): TrialStats {
  const w = trialWindow(t);
  if (!w) return { visits: 0, conversions: 0, postVisits: 0, postConversions: 0, otherVisits: 0, otherConversions: 0, sameDayVisits: 0, sameDayConversions: 0, cumulative: false, posts: [] };
  const m = db().prepare("SELECT COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(signups), 0) AS c FROM metrics WHERE project_id = ? AND day >= ? AND day <= ? AND source != 'simulated'").get(t.project_id, w.from, w.to) as { v: number; c: number };
  const rows = db().prepare("SELECT id, platform, COALESCE(angle, substr(text, 1, 30)) AS angle, COALESCE(visits, 0) AS visits, COALESCE(conversions, 0) AS conversions FROM sns_posts WHERE project_id = ? AND status = 'posted' AND posted_at >= ? AND posted_at < ? ORDER BY id")
    .all(t.project_id, t.created_at, t.judge_at) as { id: number; platform: string; angle: string; visits: number; conversions: number }[];
  const inWin = db().prepare("SELECT COUNT(*) AS n, COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(conv), 0) AS c FROM sns_post_hits WHERE post_id = ? AND day >= ? AND day <= ?");
  const hasHits = db().prepare("SELECT 1 FROM sns_post_hits WHERE post_id = ? LIMIT 1");
  const posts: TrialPost[] = [];
  const counted: number[] = [];
  let postVisits = 0, postConversions = 0;
  for (const p of rows) {
    if (!hasHits.get(p.id)) {
      posts.push({ platform: p.platform, angle: p.angle, visits: p.visits, conversions: p.conversions, cumulative: true });
      postVisits += p.visits;
      postConversions += p.conversions;
      continue;
    }
    counted.push(p.id);
    const r = inWin.get(p.id, w.from, w.to) as { v: number; c: number };
    posts.push({ platform: p.platform, angle: p.angle, visits: r.v, conversions: r.c, cumulative: false });
  }
  let sameDayVisits = 0, sameDayConversions = 0;
  if (counted.length) {
    const ids = counted.map(() => "?").join(", ");
    // 投稿の当日として別に出すのは、昼以降に届いて翌日から数えるルールで外した、届いた日だけ（それより前の日・昼より前に届いた試しの前の日は数えない。PR #426 のレビューの指摘）
    const startDay = jstDay(new Date(ms(t.started_at!)));
    const lo = !isLegacy(t) && startDay < w.from ? startDay : w.from;
    // 訪問の行は、どれか1つの投稿のリンクから来たものなので、足すだけで重ならない。利用は、同じ人の同じ日の分を投稿のあいだで1回だけ数える
    const days = db().prepare(`SELECT day, SUM(v) AS v, SUM(c) AS c FROM (SELECT day, visitor_id, SUM(visits) AS v, MAX(conv) AS c FROM sns_post_hits WHERE post_id IN (${ids}) AND day >= ? AND day <= ? GROUP BY day, visitor_id) GROUP BY day`)
      .all(...counted, lo, w.to) as { day: string; v: number; c: number }[];
    for (const d of days) {
      if (d.day < w.from) {
        sameDayVisits += d.v;
        sameDayConversions += d.c;
      } else {
        postVisits += d.v;
        postConversions += d.c;
      }
    }
  }
  return { visits: m.v, conversions: m.c, postVisits, postConversions, otherVisits: Math.max(0, m.v - postVisits), otherConversions: Math.max(0, m.c - postConversions), sameDayVisits, sameDayConversions, cumulative: posts.some((p) => p.cumulative), posts };
}
// 投稿分とそれ以外の内訳の文（判定に回した試し・終わった試しは、残した判定の時点の投稿分で書く）
// same: 投稿の当日（数える日の前）の投稿分。全体にも投稿分にも入れず、別に書く（0のときは書かない。昼より前に届いた試しは、当日も数える日の中のため。提案箱 #221）
// cumulative: 投稿分に、日ごとの数がまだない投稿の今までの累計を含むとき。そう書き、「それ以外」は出さない（数える日の外も入りうるため。PR #426 のレビューの指摘）
export function trialSplitText(total: { visits: number; conversions: number }, post: { visits: number; conversions: number }, at = "", same?: { visits: number; conversions: number }, cumulative = false): string {
  const others = cumulative ? "（日ごとの数がまだない投稿の今までの累計を含む。数える日の外も入りうるので、それ以外は出さない）" : `／それ以外: 訪問${Math.max(0, total.visits - post.visits)}・利用${Math.max(0, total.conversions - post.conversions)}`;
  return `うち、この間の投稿の専用リンクから: 訪問${post.visits}・利用${post.conversions}${at}${others}${same && (same.visits || same.conversions) ? `／投稿の当日（数える日の外）: 訪問${same.visits}・利用${same.conversions}` : ""}`;
}
// 宣伝の投稿を評価する試しか（同じ朝会の、同じ案件の宣伝の投稿が済んでいるか）。1 か 0
const promoDone = (t: Pick<TrialRow, "plan_id" | "project_id">): number =>
  db().prepare("SELECT 1 FROM plan_tasks WHERE plan_id = ? AND project_id = ? AND kind = 'promo' AND status = 'done'").get(t.plan_id, t.project_id) ? 1 : 0;
// 判定に回したとき・閉じたときの、下限を確かめた全体の数字・投稿分と、宣伝の投稿の試しかを残す（判定に回したまま結論が出ずに次の朝に持ち越しても、最初に残した数字を変えない）
// 全体の数字も一緒に残す（持ち越したあとに期間の数字が訂正されて下限を割っても、下限を確かめたときの数字で判定し、結果に残すため。PR #320 の ai-review の指摘）
// 投稿の当日の分も、同じ時点の数字を一緒に残す（持ち越すあいだの取り込みで当日の分が変わっても、判定・朝会・/plan で同じ数字を使うため。PR #426 のレビューの指摘）
// 当日の分は、投稿分をまだ残していないときだけ入れる（前の形で残した投稿分に、あとから今の当日の分を足して、時点や数え方を混ぜないため）
// 投稿分に累計を含めたか（final_post_cumulative）も、同じ時点で残す（取り込みのあとも、判定の時点の内訳を正しく書くため。PR #426 のレビューの指摘）
const SAME_SQL = "final_same_visits = CASE WHEN final_post_visits IS NULL THEN ? ELSE final_same_visits END, final_same_conversions = CASE WHEN final_post_visits IS NULL THEN ? ELSE final_same_conversions END, final_post_cumulative = CASE WHEN final_post_visits IS NULL THEN ? ELSE final_post_cumulative END";
const sameArgs = (s: Pick<TrialStats, "sameDayVisits" | "sameDayConversions" | "cumulative">) => [s.sameDayVisits, s.sameDayConversions, s.cumulative ? 1 : 0] as const;
const keepPostStats = (t: Pick<TrialRow, "id" | "plan_id" | "project_id">, s: Pick<TrialStats, "visits" | "conversions" | "postVisits" | "postConversions" | "sameDayVisits" | "sameDayConversions" | "cumulative">) =>
  db().prepare(`UPDATE plan_trials SET final_visits = COALESCE(final_visits, ?), final_conversions = COALESCE(final_conversions, ?), ${SAME_SQL}, final_post_visits = COALESCE(final_post_visits, ?), final_post_conversions = COALESCE(final_post_conversions, ?), promo_trial = COALESCE(promo_trial, ?) WHERE id = ?`).run(s.visits, s.conversions, ...sameArgs(s), s.postVisits, s.postConversions, promoDone(t), t.id);
// 判定に回した試しの、残した数字（全体と投稿分）。判定に回していなければ null
// legacy: 前の形（提案箱 #221 より前に残した）。投稿分は当日も含む今までの累計で、全体（数える日だけ）と期間がそろわない
// cumulative: 投稿分に、日ごとの数がまだない投稿の今までの累計を含めて残した
type KeptCols = "final_visits" | "final_conversions" | "final_post_visits" | "final_post_conversions" | "final_same_visits" | "final_same_conversions" | "final_post_cumulative";
export type KeptStats = { visits: number; conversions: number; postVisits: number; postConversions: number; sameDayVisits: number; sameDayConversions: number; legacy: boolean; cumulative: boolean };
export const keptStats = (t: Pick<TrialRow, KeptCols>): KeptStats | null =>
  t.final_visits !== null && t.final_post_visits !== null
    ? { visits: t.final_visits, conversions: t.final_conversions ?? 0, postVisits: t.final_post_visits, postConversions: t.final_post_conversions ?? 0,
      sameDayVisits: t.final_same_visits ?? 0, sameDayConversions: t.final_same_conversions ?? 0, legacy: t.final_same_visits === null, cumulative: t.final_post_cumulative === 1 }
    : null;
const readKept = (id: number) => db().prepare("SELECT final_visits, final_conversions, final_post_visits, final_post_conversions, final_same_visits, final_same_conversions, final_post_cumulative FROM plan_trials WHERE id = ?").get(id) as Pick<TrialRow, KeptCols> | undefined;
// 判定の時点に残した数字の、投稿分とそれ以外の内訳の文
// 前の形は、投稿分が当日も含む累計で、数える日だけの全体から引くと「それ以外」が小さく出るので、「それ以外」と当日の分は書かない（PR #426 のレビューの指摘）
const legacySplitText = (post: { visits: number; conversions: number }) =>
  `うち、この間の投稿の専用リンクから: 訪問${post.visits}・利用${post.conversions}（判定の時点の今までの累計。数える日の外も含むので、それ以外は出さない）`;
export const keptSplitText = (k: KeptStats): string =>
  k.legacy
    ? legacySplitText({ visits: k.postVisits, conversions: k.postConversions })
    : trialSplitText(k, { visits: k.postVisits, conversions: k.postConversions }, "（判定の時点）", { visits: k.sameDayVisits, conversions: k.sameDayConversions }, k.cumulative);
// 投稿分だけ残した前の形（提案箱 #161 の形。全体の数字 final_visits が空）の内訳の文。それ以外の形なら null
// keptStats は全体の数字がないと null になるので、投稿分は別に読む（「それ以外」と当日の分は書かない。PR #426 のレビューの指摘）
export const keptPostOnlyText = (t: Pick<TrialRow, KeptCols>): string | null =>
  t.final_visits === null && t.final_post_visits !== null ? legacySplitText({ visits: t.final_post_visits, conversions: t.final_post_conversions ?? 0 }) : null;
// 宣伝の投稿の試しで、見る数字の投稿分が0のときは、AIが win と答えても unclear にして残す（指示だけに頼らない。PR #320 の ai-review の指摘）
export const NO_POST_WIN = "（決まりで win を「はっきりしない」にした: 宣伝の投稿の試しで、見る数字のうち投稿の専用リンクから来た分が0）";

// 開始待ちの試しを見る。同じ朝会の、同じ案件の宣伝の投稿か直しが済んでいれば、いちばん早く済んだ時刻から数え始める（判定日時もここで決める）
// 済んだものがなく、まだ実行を待っている予定もなければ（見送り・失敗・承認待ちで止まった・取りやめ）、始めずに閉じる
// 前の日までの予定は、まだ pending でも次の朝会で見送りになるので、待っているものに数えない
export function startTrials(now = Date.now()): void {
  const today = jstDay(new Date(now));
  for (const t of openTrials()) {
    if (t.started_at) continue;
    const done = (db().prepare("SELECT MIN(done_at) AS at FROM plan_tasks WHERE plan_id = ? AND project_id = ? AND kind IN ('promo', 'improve') AND status = 'done' AND done_at IS NOT NULL").get(t.plan_id, t.project_id) as { at: string | null }).at;
    if (done) {
      const judge = utc(jstMidnight(addDays(trialStartDay(done), trialDays(t.hours))));
      db().prepare("UPDATE plan_trials SET started_at = ?, judge_at = ? WHERE id = ? AND started_at IS NULL").run(done, judge, t.id);
      const w = trialWindow({ started_at: done, judge_at: judge, legacy_clock: 0 })!;
      logEvent(t.project_id, "system", "trial", `試し「${t.question.slice(0, 60)}」の変更が届いたので、数え始めます（${w.from}〜${w.to}の数字で、${jstDateTime(judge)}に判定）`);
      continue;
    }
    // ルーティンに頼んだ直し（承認待ち held）で、その予定の開発待ちがまだあるか、入れている途中（開発待ちを閉じてから30分以内）なら、待っているに数える（提案箱 #184）
    // 公開できたら予定が「済み」になって数え始める（plan.ts の finishRoutineImprove）。人の承認に回った・入らなかったときは、30分を過ぎると閉じる
    // 公開できたのに完了の処理が残っている（開発待ちに公開した版の番号がある）ときも、見回りのやり直しを待つ（PR #353 のレビューの指摘）
    const waiting = db().prepare(`SELECT 1 FROM plan_tasks k JOIN daily_plans d ON d.id = k.plan_id WHERE k.plan_id = ? AND k.project_id = ? AND k.kind IN ('promo', 'improve')
      AND (k.status = 'running' OR (k.status = 'pending' AND d.day >= ?)
        OR (k.kind = 'improve' AND k.status = 'held' AND EXISTS (SELECT 1 FROM approvals a WHERE a.project_id = k.project_id AND a.kind = 'dev'
          AND json_extract(a.payload, '$.plan_task_id') = k.id AND (a.status = 'pending' OR json_extract(a.payload, '$.published_version') IS NOT NULL OR (a.status = 'approved' AND a.decided_at >= datetime(?, '-30 minutes'))))))`).get(t.plan_id, t.project_id, today, new Date(now).toISOString());
    if (waiting) continue;
    db().prepare("UPDATE plan_trials SET status = 'expired', result = ?, decided_at = datetime('now'), final_visits = 0, final_conversions = 0, final_post_visits = 0, final_post_conversions = 0, final_same_visits = 0, final_same_conversions = 0, final_post_cumulative = 0 WHERE id = ? AND status = 'open'")
      .run("変えること（宣伝の投稿・直し）が届かなかった（見送り・失敗・承認待ちのまま）ので、始めずに閉じた", t.id);
    logEvent(t.project_id, "system", "trial", `試し「${t.question.slice(0, 60)}」は、変えること（宣伝の投稿・直し）が届かなかったので、始めずに閉じました`);
  }
}

// 朝会が出した試しを入れる（決まりに合わないものは入れない）。入れた件数を返す
// tasks: その朝会で決まった予定（決まりで落とした後のもの）。同じ案件の投稿（promo）か直し（improve）がない試しは入れない（何も変えない期間の数字で判定しないため。PR #172 の ai-review の指摘）
// focusNeed: 既存の案件の集客の実験に要る予定。ネックが reach で新しい案件を休むなら promo、use で休むなら improve、それ以外は null（印のある試しも、ふつうの試しにする）
// spreadJudgeAt: 判定を待つ「広がる」の案件ごとの、判定の日時（UTC のミリ秒。loop.ts の spreadJudgeAtMs）。試しの判定日時がそれより後になる試しは入れない（提案箱 #105）
export function addTrials(planId: number, raw: unknown, opts: { live: Set<number>; model: string; tasks: { kind: string; project_id: number | null }[]; focusNeed: "promo" | "improve" | null; spreadJudgeAt?: Map<number, number>; now?: number }): number {
  if (!Array.isArray(raw)) return 0;
  const now = opts.now ?? Date.now();
  let room = Math.min(TRIAL_MAX_NEW, TRIAL_MAX_OPEN - openTrials().length);
  let n = 0;
  const ins = db().prepare("INSERT INTO plan_trials (plan_id, project_id, created_at, question, change, metric, judge_at, hours, min_visits, focus, branches) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const x of raw) {
    if (room <= 0) break;
    if (!x || typeof x !== "object") continue;
    const t = x as Record<string, unknown>;
    const pid = Number(t.project_id);
    const question = typeof t.question === "string" ? t.question.trim() : "";
    const change = typeof t.change === "string" ? t.change.trim() : "";
    // 結果ごとの次の手を、始める前に決めていない試しは入れない（結果を見てから理由を付けないため。運営者が決めた）
    const branches = parseBranches(t.branches);
    if (!opts.live.has(pid) || !question || !change || !branches) continue;
    const kinds = new Set(opts.tasks.filter((x) => x.project_id === pid && (x.kind === "promo" || x.kind === "improve")).map((x) => x.kind));
    if (!kinds.size) continue;
    // 同じ案件で、まだ判定日時を待っている試しがあれば重ねない（どちらの効果か分からなくなるため）
    if (db().prepare("SELECT 1 FROM plan_trials WHERE project_id = ? AND status = 'open'").get(pid)) continue;
    const metric: TrialMetric = t.metric === "conversions" ? "conversions" : "visits";
    const hours = clamp(t.judge_after_hours, TRIAL_HOURS.min, TRIAL_HOURS.max, 48);
    // 「広がる」の判定の日時より後に試しの判定日時が来る試しは入れない（判定を試しの分だけ延ばすことになり、試しのない案件と判定の日数がそろわないため）
    const spreadAt = opts.spreadJudgeAt?.get(pid);
    if (spreadAt !== undefined && now + hours * 3_600_000 > spreadAt) continue;
    const minVisits = clamp(t.min_visits, TRIAL_MIN_VISITS.min, TRIAL_MIN_VISITS.max, TRIAL_MIN_VISITS.default);
    // 既存の案件の集客の実験は、すでに登録・利用が出た案件だけ（利用が0の案件では、紹介の仕方の差が見えないため）
    const used = (db().prepare("SELECT COALESCE(SUM(signups), 0) AS c FROM metrics WHERE project_id = ? AND source != 'simulated'").get(pid) as { c: number }).c;
    const focus = t.focus === true && opts.focusNeed !== null && kinds.has(opts.focusNeed) && used > 0 ? 1 : 0;
    ins.run(planId, pid, utc(now), question.slice(0, 200), change.slice(0, 300), metric, utc(now + hours * 3_600_000), hours, minVisits, focus, JSON.stringify(branches));
    logEvent(pid, "ai", "trial", `試しを始めました（${modelInfo(opts.model).label}）: ${question.slice(0, 80)}。変えること（宣伝の投稿・直し）が届いてから${trialDays(hours)}日分の${METRIC_LABEL[metric]}で判断します（訪問${minVisits}人に届かなければ保留）${focus ? "。新しい案件を休んで、この案件の集客を試します" : ""}`);
    room--;
    n++;
  }
  return n;
}

// 判定日時が来た試しを見る。訪問が下限に届いていなければ、1回だけ延ばす（届かなければ「判断できなかった」で閉じる）
// 残ったもの（判定日時が来て、数字がそろったもの）を返す。朝会のAIが結論を出す
export function settleDueTrials(now = Date.now()): TrialRow[] {
  startTrials(now);
  const due: TrialRow[] = [];
  for (const t of openTrials()) {
    if (isWaiting(t, now)) continue;
    // 前の朝に判定に回したまま結論が出なかった試しは、下限や延長を見直さずに、そのまま判定に回す
    // （期間の数字が訂正されて下限を割っても、閉じたり延ばしたりして、残した投稿分を変えないため。PR #320 の ai-review の指摘）
    if (t.final_post_visits !== null) {
      due.push(t);
      continue;
    }
    let s = trialStats(t);
    if (s.visits >= t.min_visits) {
      keepPostStats(t, s);
      due.push(t);
      continue;
    }
    // 延ばすのは1回だけ、同じ日数分（数える期間も同じだけ延びる）
    if (!t.extended) {
      const next = utc(ms(t.judge_at) + trialDays(t.hours) * DAY_MS);
      db().prepare("UPDATE plan_trials SET judge_at = ?, extended = 1 WHERE id = ?").run(next, t.id);
      if (notYet(t, next, now)) {
        logEvent(t.project_id, "system", "trial", `試し「${t.question.slice(0, 60)}」は、訪問が${s.visits}人で下限（${t.min_visits}人）に届かないので、判断を保留して${jstDateTime(next)}まで延ばしました`);
        continue;
      }
      // 延ばした先ももう過ぎている（朝会が止まっていたなど）: 延ばした期間で数え直し、届いていれば判定に回す（期間で区切って数えるので、
      // 延ばした分は数え直さないと入らない。PR #275 の ai-review の指摘）。届いていなければ、下で閉じる
      const ext = { ...t, judge_at: next, extended: 1 };
      s = trialStats(ext);
      if (s.visits >= t.min_visits) {
        logEvent(t.project_id, "system", "trial", `試し「${t.question.slice(0, 60)}」は、下限に届かなかったので延ばしました。延ばした期間ももう終わっているので、数え直して判定に回します（訪問${s.visits}人）`);
        keepPostStats(t, s);
        due.push(ext);
        continue;
      }
    }
    {
      db().prepare(`UPDATE plan_trials SET status = 'expired', result = ?, decided_at = datetime('now'), final_visits = ?, final_conversions = ?, ${SAME_SQL}, final_post_visits = COALESCE(final_post_visits, ?), final_post_conversions = COALESCE(final_post_conversions, ?) WHERE id = ? AND status = 'open'`)
        .run(`延ばしても訪問が${s.visits}人で、下限（${t.min_visits}人）に届かなかったので、判断できなかった`, s.visits, s.conversions, ...sameArgs(s), s.postVisits, s.postConversions, t.id);
      logEvent(t.project_id, "system", "trial", `試し「${t.question.slice(0, 60)}」は、延ばしても訪問が下限に届かなかったので、判断せずに閉じました（訪問${s.visits}人）`);
    }
  }
  return due;
}

// 朝会が出した、判定日時が来た試しの結論を入れる（判定日時が来ていない試し・知らない番号の結論は入れない）
export function applyTrialResults(raw: unknown, due: TrialRow[], model: string): number {
  if (!Array.isArray(raw)) return 0;
  const ids = new Set(due.map((t) => t.id));
  let n = 0;
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    const id = Number(r.id);
    let verdict: TrialRow["verdict"] = r.verdict === "win" || r.verdict === "lose" || r.verdict === "unclear" ? r.verdict : null;
    let result = typeof r.result === "string" ? r.result.trim() : "";
    if (!ids.has(id) || !verdict || !result) continue;
    const t = due.find((d) => d.id === id)!;
    // 判定に回したときに残した値で見る（due は残す前に読んだ行なので、読み直す）。残していなければ今の数字
    const kept = db().prepare("SELECT metric, final_visits, final_conversions, final_post_visits, final_post_conversions, final_same_visits, final_same_conversions, final_post_cumulative, promo_trial FROM plan_trials WHERE id = ?").get(id) as Pick<TrialRow, "metric" | KeptCols | "promo_trial">;
    const k = keptStats(kept);
    const s = k ?? trialStats(t);
    // 投稿の当日（数える日の前）の投稿分も足して見る（数える日の中だけにして、勝ちの判定を前より厳しくしないため。提案箱 #221）
    // 当日の分も判定に回した時点に残した値で見る（持ち越すあいだの取り込みで変わらないように。PR #426 のレビューの指摘）
    // 投稿分が残してあれば、全体の数字を残していない前の形でも、残した投稿分で見る（前の形は当日の分を足さない。投稿分を残していないときだけ今の数字。PR #426 のレビューの指摘）
    const keptPost = kept.metric === "conversions" ? kept.final_post_conversions : kept.final_post_visits;
    const post = kept.final_post_visits !== null
      ? (keptPost ?? 0) + (kept.final_same_visits === null ? 0 : (kept.metric === "conversions" ? kept.final_same_conversions : kept.final_same_visits) ?? 0)
      : kept.metric === "conversions" ? s.postConversions + s.sameDayConversions : s.postVisits + s.sameDayVisits;
    const promo = kept.promo_trial ?? promoDone(t);
    if (verdict === "win" && promo === 1 && post === 0) {
      verdict = "unclear";
      result = `${NO_POST_WIN}${result}`;
    }
    // 当たった条件（1始まり。0 はどれにも当たらなかった）。先に決めた次の手がない古い試し・範囲の外の番号・数でない答え（null・空の文字・true など）は、空のまま
    // （Number() で読むと、null や空の文字が 0、true が 1 になり、選んでいないのに選んだと残るため。PR #190 の ai-review の指摘）
    const bs = trialBranches(t);
    const b = r.branch;
    const matched = bs.length && typeof b === "number" && Number.isInteger(b) && b >= 0 && b <= bs.length ? b : null;
    db().prepare(`UPDATE plan_trials SET status = 'decided', verdict = ?, result = ?, decided_at = datetime('now'), decided_by = ?, final_visits = COALESCE(final_visits, ?), final_conversions = COALESCE(final_conversions, ?), ${SAME_SQL}, final_post_visits = COALESCE(final_post_visits, ?), final_post_conversions = COALESCE(final_post_conversions, ?), promo_trial = COALESCE(promo_trial, ?), matched_branch = ? WHERE id = ? AND status = 'open'`)
      .run(verdict, result.slice(0, 400), model, s.visits, s.conversions, ...sameArgs(s), s.postVisits, s.postConversions, promo, matched, id);
    const hit = matched ? `。当たった条件: ${bs[matched - 1].if} → 次の手: ${bs[matched - 1].then}` : matched === 0 ? "。先に決めた条件のどれにも当たらなかった" : "";
    logEvent(t.project_id, "ai", "trial", `試し「${t.question.slice(0, 60)}」の結論（${modelInfo(model).label}）: ${VERDICT_LABEL[verdict]}。${result.slice(0, 160)}${hit}`);
    ids.delete(id);
    n++;
  }
  return n;
}

// 朝会の材料: 判定日時が来た試し（結論を出す）・まだの試し（結論を出さない）・最近終わった試し
export function trialsText(due: TrialRow[], now = Date.now()): string {
  const title = (pid: number) => (db().prepare("SELECT title FROM projects WHERE id = ?").get(pid) as { title: string } | undefined)?.title ?? `#${pid}`;
  const dueIds = new Set(due.map((d) => d.id));
  const line = (t: TrialRow) => {
    const s = trialStats(t);
    // 投稿ごとの訪問・成果は、判定日時のあとも増える累計なので、判定に回した試しには渡さない。どの投稿をしたかだけを渡す（PR #275 の ai-review の指摘）
    // 時刻ではなく判定に回したかで見る（前からある試しは、判定日時の少し前から判定に回すため）
    const ended = dueIds.has(t.id);
    // まだ判定に回していない試しの投稿ごとの数字も、数える日の中の分で渡す（日ごとの数がまだない投稿だけ、今までの累計と書く。PR #426 のレビューの指摘）
    const posts = s.posts.map((p) => `${p.platform}「${p.angle.slice(0, 30)}」${ended ? "" : `訪問${p.visits}・成果${p.conversions}${p.cumulative ? "（今までの累計）" : "（数える日の中）"}`}`).join(" / ");
    // 判定に回した試しは、判定に回した時点の投稿分で、投稿から来た分とそれ以外を分けて渡す（投稿ごとの累計は出さないまま。提案箱 #161）
    // 全体の数字も、判定に回した時点（下限を確かめたとき）に残した値で渡す（持ち越したあとの訂正で、全体と投稿分の時点がずれないように。PR #320 の ai-review の指摘）
    const row = ended ? readKept(t.id) ?? t : null;
    const kept = row ? keptStats(row) : null;
    const nums = kept ?? s;
    // 投稿の当日の分も、判定に回した時点に残した値で書く（前の形で残した試しは、それ以外と当日の分を書かない。PR #426 のレビューの指摘）
    // 投稿分だけ残した前の形（提案箱 #161）も、残した投稿分で書く
    const split = ended ? `（${kept ? keptSplitText(kept) : (row && keptPostOnlyText(row)) ?? trialSplitText(s, { visits: s.postVisits, conversions: s.postConversions }, "", { visits: s.sameDayVisits, conversions: s.sameDayConversions }, s.cumulative)}）` : "";
    const bs = trialBranches(t);
    return `【${t.id}】#${t.project_id} ${title(t.project_id)}: ${t.question}（変えたこと: ${t.change}・見る数字: ${METRIC_LABEL[t.metric]}・${t.started_at ? `数える日 ${trialWindow(t)!.from}〜${trialWindow(t)!.to}・判定 ${jstDateTime(t.judge_at)}${t.extended ? "（延長済み）" : ""}` : "開始待ち（変えることがまだ届いていない）"}・下限 訪問${t.min_visits}人）${bs.length ? `先に決めた次の手: ${branchesLine(bs)}。` : ""}${t.started_at ? `今の数字: 訪問${nums.visits}・登録/利用${nums.conversions}${split}` : "今の数字: まだ数えていない（0ではない）"}${posts ? `／この間の投稿: ${posts}` : ""}`;
  };
  const waiting = openTrials().filter((t) => isWaiting(t, now));
  const done = db().prepare("SELECT * FROM plan_trials WHERE status != 'open' ORDER BY id DESC LIMIT 5").all() as TrialRow[];
  return [
    `判定日時が来た試し（数字はそろっている。trial_results で、それぞれ win / lose / unclear と理由を必ず返す。先に決めた次の手があれば、どの条件に当たったかを branch で返し、その次の手を今日の tasks か trials に入れる）:\n${due.map(line).join("\n") || "（なし）"}`,
    `判定日時が来ていない試し（まだ結論を出さない。この案件の数字だけで勝ち負けを決めず、振り返りでは「判断保留」と書く。同じ案件に新しい試しを重ねない）:\n${waiting.map(line).join("\n") || "（なし）"}`,
    `最近終わった試し:\n${done.map((t) => { const bs = trialBranches(t); const m = t.matched_branch; return `- #${t.project_id} ${title(t.project_id)}: ${t.question} → ${t.verdict ? VERDICT_LABEL[t.verdict] : "判断できなかった"}（${t.result ?? ""}）${m && bs[m - 1] ? `・当たった条件: ${bs[m - 1].if} → 決めていた次の手: ${bs[m - 1].then}` : m === 0 ? "・先に決めた条件のどれにも当たらなかった" : ""}`; }).join("\n") || "（なし）"}`,
  ].join("\n\n");
}
