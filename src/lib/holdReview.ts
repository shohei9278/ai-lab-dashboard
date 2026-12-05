import { GuardError, callJson, isObj, isStr } from "./ai";
import { AIMS, isAim } from "./aims";
import { db, getSettings, type ProjectRow } from "./db";
import { judgeBasis } from "./judgeBasis";
import { CONV, KIND_LABEL, buildingNow, concludeOrAsk, getProject, jstToday, logEvent, projectTotals, resumeProject, spreadResult, targetRate } from "./loop";

// 再開日のないお休みの見直し（12/5 に運営者が決めた）
// - 再開日を決めずに集客をお休みにした案件が、結論のないまま残り続けていた（撤退0件・教訓0件・お休み29件）
// - お休みから UNDECIDED_HOLD_DAYS 日たったら、必ず「集客に戻す」か「撤退（結論）」かを決める。お休みのままにはしない
// - AI が決める（季節もの・話題の時期待ちのように、数字だけでは決められないものがあるため）。1日に HOLD_REVIEWS_PER_DAY 件まで（教訓と合わせて1件 数円）
// - 決まりで決まるもの（AI を呼ばない）:
//   - 「広がる」の判定で外れだった案件は、撤退（今は外れたらすぐ撤退にしているが、それより前にお休みにしたもの）
//   - 前にこの見直しで集客に戻した案件が、またお休みのまま決まらなかったら、撤退（戻す・休むを繰り返さないため）
export const UNDECIDED_HOLD_DAYS = 14;
export const HOLD_REVIEWS_PER_DAY = 3;

type Review = { decision: "resume" | "kill"; reason: string };
const isReview = (v: unknown): v is Review => isObj(v) && (v.decision === "resume" || v.decision === "kill") && isStr(v.reason) && !!v.reason.trim();

type HeldRow = ProjectRow & { held_at: string | null };
const utcMs = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

// 見直しの時期が来たお休み（再開日がない・承認待ちがない・お休みにしてから UNDECIDED_HOLD_DAYS 日以上。古い順）
// お休みにした時は、最後の「hold」の記録（なければ案件の更新日時）
const HELD_SQL = `SELECT p.*, (SELECT MAX(e.at) FROM events e WHERE e.project_id = p.id AND e.kind = 'hold') AS held_at FROM projects p
     WHERE p.stage = 'hold' AND p.hold_until IS NULL AND p.demo = 0
       AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.project_id = p.id AND a.status = 'pending')`;

// AI の返事を待つ間に、人が戻した・再開日を決めた・お休みにし直した・承認待ちができたなどで、見直しを始めたときと同じお休みでなくなったか
// （PR #318 の ai-review の指摘。古い判断で撤退・再開しないため）
export function sameHold(p: Pick<HeldRow, "id" | "held_at" | "hold_reason">): boolean {
  const now = db().prepare(`${HELD_SQL} AND p.id = ?`).get(p.id) as HeldRow | undefined;
  if (!now) return false;
  return (now.held_at ?? now.updated_at) === p.held_at && now.hold_reason === p.hold_reason;
}

export function holdsToReview(now = Date.now()): HeldRow[] {
  const rows = db().prepare(HELD_SQL).all() as HeldRow[];
  return rows
    .map((r) => ({ ...r, held_at: r.held_at ?? r.updated_at }))
    .filter((r) => r.held_at && now - utcMs(r.held_at) >= UNDECIDED_HOLD_DAYS * 86_400_000)
    .sort((a, b) => utcMs(a.held_at!) - utcMs(b.held_at!) || a.id - b.id);
}

// 今日（日本時間）すでに見直した件数（AI の判断に失敗したものも数える。同じ案件で AI を呼び続けないため。PR #318 の ai-review の指摘）
export function reviewedToday(): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind IN ('hold-review', 'hold-review-error') AND date(at, '+9 hours') = ?").get(jstToday()) as { n: number }).n;
}
// 今日、AI の判断に失敗した案件（今日はもう見直さない。次の日にやり直す）
const failedToday = (projectId: number) => !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hold-review-error' AND date(at, '+9 hours') = ?").get(projectId, jstToday());

// 前にこの見直しで集客に戻したことがあるか
const resumedByReviewBefore = (projectId: number) => !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hold-review-resume'").get(projectId);

const daysHeld = (p: HeldRow, now: number) => Math.floor((now - utcMs(p.held_at!)) / 86_400_000);

// 決まりで決まるなら、その撤退の理由（AI を呼ばない）。決まらなければ null
export function ruleConclusion(p: Pick<ProjectRow, "id" | "spread_hit">, resumedBefore = resumedByReviewBefore(p.id)): string | null {
  if (p.spread_hit === 0) return "「広がる」の判定で外れ（当たりの基準に届かなかった）のまま、お休みで結論が出ていなかった";
  if (resumedBefore) return "前にお休みの見直しで集客に戻したが、またお休みのまま結論が出なかった";
  return null;
}

function reviewPrompt(p: HeldRow, now: number): { system: string; user: string } {
  const s = getSettings();
  const t = projectTotals(p.id);
  const basis = judgeBasis(p, s);
  const c = CONV[p.kind];
  const posts = (db().prepare("SELECT COUNT(*) AS n FROM sns_posts WHERE project_id = ? AND status = 'posted'").get(p.id) as { n: number }).n;
  const live = (db().prepare("SELECT COUNT(*) AS n FROM projects WHERE stage = 'live' AND demo = 0").get() as { n: number }).n;
  const spread = p.aim === "spread" ? spreadResult(p) : null;
  const aim = p.aim && isAim(p.aim) ? AIMS[p.aim].label : "（なし）";
  return {
    system: `あなたは、集客をお休みにしたまま${UNDECIDED_HOLD_DAYS}日以上たった案件について、「集客に戻す」か「撤退する」かを決める担当です。お休みのままにする選択肢はありません。
- resume: 集客に戻す。お休みにした理由がもう当てはまらず、戻せば結果が出る見込みが具体的にあるときだけ選ぶ（例: 季節や話題の時期が来た・来る、ほかの案件を優先するためのお休みで、数字はまだ判断できるほど集まっていない）
- kill: 撤退する。結論を付けて終わりにし、教訓を残す。数字が少ないままでも、戻す具体的な理由がなければ kill を選ぶ（「届かなかった」として記録され、需要がないという結論にはしない）
撤退しても、ブラウザの中だけで動くツールは公開のまま遊べる（宣伝・判断・改善だけを止める）。LP は受付を終える。
いま集客中の案件が多いほど、戻す案件は絞る（集客の手は限られている）。
形式: {"decision":"resume|kill","reason":"理由（数字やお休みの理由を引用して、1〜2文）"}`,
    user: `サービス: ${p.title}（対象: ${p.target}）
形: ${KIND_LABEL[p.kind]} / ねらい: ${aim}
お休みの理由: ${p.hold_reason ?? "（なし）"}
お休みにしてから: ${daysHeld(p, now)}日 / 今日: ${jstToday()}
公開してから: ${p.published_at ? `${Math.floor((now - utcMs(p.published_at)) / 86_400_000)}日` : "（公開していない）"}
訪問 ${t.visits}人（判断の基準 ${basis.visits}人） / ${c.noun} ${t.signups}人 / ${c.rate} ${(t.rate * 100).toFixed(1)}%（目標 ${(targetRate(p.kind, s) * 100).toFixed(1)}%）${spread ? ` / 遊んだ人 ${spread.plays}人・シェア ${spread.shares}件` : ""}
改善 ${p.improve_count}回 / 集客の見直し ${p.rethink_count}回 / SNSへの投稿 ${posts}件
いま集客中の案件: ${live}件`,
  };
}

// 1件を見直す（AI を呼ぶのは、決まりで決まらないときだけ）
// 撤退は、全自動の自動モードの案件だけ承認なしで行い、それ以外は撤退の判断を人に回す（concludeOrAsk。どちらにしても、お休みのままにはしない）
export async function reviewHold(p: HeldRow, now = Date.now(), ask: typeof callJson = callJson): Promise<"resume" | "kill" | "changed"> {
  const days = daysHeld(p, now);
  if (!sameHold(p)) return "changed";
  const rule = ruleConclusion(p);
  if (rule) {
    logEvent(p.id, "system", "hold-review", `お休みの見直し（${days}日）: ${rule}ので、撤退にします`);
    await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${rule}`);
    return "kill";
  }
  const prompt = reviewPrompt(p, now);
  const r = await ask<Review>({ purpose: "お休みの見直し", projectId: p.id, system: prompt.system, user: prompt.user, validate: isReview });
  const reason = r.reason.trim().slice(0, 300);
  // 返事を待つ間に、人が案件を変えていたら、この判断は使わない
  if (!sameHold(p)) {
    logEvent(p.id, "ai", "hold-review", `お休みの見直し（${days}日）: AIの判断（${r.decision === "resume" ? "集客に戻す" : "撤退する"}）を待つ間に案件が変わったので、判断を使いませんでした`);
    return "changed";
  }
  logEvent(p.id, "ai", "hold-review", `お休みの見直し（${days}日）: ${r.decision === "resume" ? "集客に戻す" : "撤退する"}と判断: ${reason}`);
  if (r.decision === "resume") {
    resumeProject(p.id, "ai", `お休みの見直しで、AIが集客に戻すと決めました: ${reason}`);
    logEvent(p.id, "system", "hold-review-resume", "お休みの見直しで集客に戻しました（またお休みのまま決まらなければ、次の見直しで撤退にします）");
    return "resume";
  }
  await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${reason}`, "", "ai");
  return "kill";
}

const g = globalThis as unknown as { __aiLabHoldReviewing?: boolean };

// 見直しの時期が来たお休みを、1日の上限まで見直す（スケジューラから呼ぶ。重ならないよう1つずつ）
// AI の予算・緊急停止で止まったら、残りは次に回す。1件の AI の判断に失敗したら、その案件だけ今日は飛ばし、次の案件へ進む（PR #318 の ai-review の指摘）
export async function reviewUndecidedHolds(now = Date.now(), ask: typeof callJson = callJson): Promise<{ resumed: number; killed: number }> {
  const out = { resumed: 0, killed: 0 };
  if (g.__aiLabHoldReviewing) return out;
  g.__aiLabHoldReviewing = true;
  try {
    let left = HOLD_REVIEWS_PER_DAY - reviewedToday();
    for (const row of holdsToReview(now)) {
      if (left <= 0) break;
      if (buildingNow(row.id) || failedToday(row.id)) continue;
      // 取り出したあとに段階が変わっていたら（人が戻した・撤退にした）飛ばす
      if (getProject(row.id)?.stage !== "hold") continue;
      left--;
      let r: Awaited<ReturnType<typeof reviewHold>>;
      try {
        r = await reviewHold(row, now, ask);
      } catch (e) {
        if (e instanceof GuardError) break; // 予算の上限・緊急停止は、全体を止める（数えない。止まっている間に AI は呼ばれない）
        logEvent(row.id, "system", "hold-review-error", `お休みの見直しで、AIの判断を取れませんでした（明日やり直します）: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
        continue;
      }
      if (r === "resume") out.resumed++;
      else if (r === "kill") out.killed++;
    }
  } finally {
    g.__aiLabHoldReviewing = false;
  }
  return out;
}
