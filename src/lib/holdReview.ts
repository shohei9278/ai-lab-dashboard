import { GuardError, callJson, isObj, isStr } from "./ai";
import { AIMS, isAim } from "./aims";
import { db, getSettings, type ProjectRow } from "./db";
import { judgeBasis } from "./judgeBasis";
import { CONV, KIND_LABEL, UNDECIDED_HOLD_DAYS, buildingNow, concludeOrAsk, getProject, jstToday, logEvent, projectTotals, rateOf, rateVerdict, resumeProject, slotCounts, spreadResult, targetRate } from "./loop";

// 再開日のないお休みの見直し（12/5 に運営者が決めた）
// - 再開日を決めずに集客をお休みにした案件が、結論のないまま残り続けていた（撤退0件・教訓0件・お休み29件）
// - お休みから UNDECIDED_HOLD_DAYS 日たったら、必ず「集客に戻す」か「撤退（結論）」かを決める。お休みのままにはしない
// - AI が決める（季節もの・話題の時期待ちのように、数字だけでは決められないものがあるため）。AI を呼ぶのは1日に HOLD_REVIEWS_PER_DAY 件まで（教訓と合わせて1件 数円）
// - 決まりで決まるもの（AI を呼ばない。1日の件数にも数えない。利用率で見る。loop.ts の rateVerdict）:
//   - 利用が0、または利用率が目標の半分未満と数字ではっきりしたら、日数を待たずに撤退（12/5 に運営者が決めた。明らかに0が続くものを待つのはもったいないため）
//   - お休みから UNDECIDED_HOLD_DAYS 日たって、利用率が目標以上なら、集客に戻す（12/5 に運営者が決めた。利用率が高いのにお休みのままだったため。お休みにした理由を尊重して、日数は待つ）
//   - 前にこの見直しで集客に戻した案件が、またお休みのまま決まらなかったら、利用率が目標以上でなければ撤退（戻す・休むを繰り返さないため。目標以上なら AI が決める）
// - 14日から7日にした（12/5 に運営者が決めた。休む理由の多くが、もう当てはまらなくなっていたため）。数は loop.ts に置く（loop.ts の記録の文でも使うため）
export { UNDECIDED_HOLD_DAYS };
// 3件から10件にした（12/5 に運営者が決めた。結論の付いていないお休みが22件残っていて、3件では片付くまで1週間ほどかかるため）
export const HOLD_REVIEWS_PER_DAY = 10;

// wait: 集客中に空きがないので、空きができたら戻す（空きがないときだけ選べる。12/6 に運営者が決めた）
type Review = { decision: "resume" | "kill" | "wait"; reason: string };
const isReview = (v: unknown): v is Review => isObj(v) && (v.decision === "resume" || v.decision === "kill" || v.decision === "wait") && isStr(v.reason) && !!v.reason.trim();

// 集客中の空き（12/6 に運営者が決めた。お休みの見直しで1日に8件を戻し、集客中が19件に増えて、流入が分散していたため）
// 戻すのは、「広がる」以外の案件の集客中の上限（設定の maxLive）に空きがあるときだけ
// 作っている途中・公開待ちの案件も数える（公開されたときに上限を超えないように。12/6 に運営者が決めた。loop.ts の slotCounts）
// 「広がる」には上限がない（12/20 に運営者が決めた。1日に作る数の上限と、集客に出てから7日での撤退で、集客中の数は収まるため）
export function liveRoom(p: Pick<ProjectRow, "aim">): { room: number; note: string } {
  if (p.aim === "spread") return { room: Number.POSITIVE_INFINITY, note: "「広がる」の案件は、集客中の上限なし" };
  const s = getSettings();
  const c = slotCounts();
  const n = c.normal;
  const making = c.making.normal;
  return { room: s.maxLive - n, note: `集客中の「広がる」以外の案件 ${n - making}件${making ? `・作っている途中・判断待ち ${making}件` : ""}・上限 ${s.maxLive}件` };
}

// 「広がる」の自動のお休みをやめた日（12/20 に運営者が決めた）。日本時間の 12/20 0時（DB の時刻は UTC）より前からある「広がる」の再開日のないお休みは、
// 見直しの日数を待たずに撤退にする（AI を呼ばない。撤退しても公開を残した作品は、眠っている作品の宣伝に入り、伸びたら自動で集客に戻る）。
// 12/20 からあとに運営者が手でお休みにしたものは、ふだんの見直しのまま（PR #492 の ai-review の指摘）
export const SPREAD_REST_ENDED_AT = "2026-12-19 15:00:00";
const oldSpreadRest = (p: Pick<HeldRow, "aim" | "held_at">) => p.aim === "spread" && !!p.held_at && p.held_at < SPREAD_REST_ENDED_AT;
// 空き待ちの期限（12/6 に運営者が決めた。お休み中は宣伝しないので数字が動かず、空きが出ないと空き待ちのまま残り続けるため）
// 空き待ちになってから WAIT_MAX_DAYS 日たっても空きが出なければ、決まりで撤退にする（AI を呼ばない。撤退してもツールは公開のまま）
export const WAIT_MAX_DAYS = 7;
// 空き待ちになった時刻（このお休みのあとの最初の「空き待ち」の記録。なければ null）
const waitingSince = (p: Pick<HeldRow, "id" | "held_at">): string | null =>
  (db().prepare("SELECT MIN(at) AS at FROM events WHERE project_id = ? AND kind = 'hold-review-wait' AND at >= ?").get(p.id, p.held_at) as { at: string | null }).at;
// 空きを待っているお休み（このお休みのあとに「空き待ち」にしたもの）
const waitingRoom = (p: Pick<HeldRow, "id" | "held_at">) => !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hold-review-wait' AND at >= ?").get(p.id, p.held_at);
// 空き待ちにする（同じお休みで2回は記録しない）
function markWaiting(p: Pick<HeldRow, "id" | "held_at">, actor: "system" | "ai", why: string) {
  if (waitingRoom(p)) return;
  logEvent(p.id, actor, "hold-review-wait", `お休みの見直し: ${why}。集客中に空きがないので、空きができたら集客に戻します`.slice(0, 500));
}
function resumeFromHold(p: Pick<HeldRow, "id">, by: "system" | "ai", why: string) {
  resumeProject(p.id, by, why);
  logEvent(p.id, "system", "hold-review-resume", "お休みの見直しで集客に戻しました（またお休みのまま決まらなければ、次の見直しで撤退にします）");
}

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

// 再開日のないお休み（古い順）
export function undecidedHolds(): HeldRow[] {
  const rows = db().prepare(HELD_SQL).all() as HeldRow[];
  return rows
    .map((r) => ({ ...r, held_at: r.held_at ?? r.updated_at }))
    .filter((r) => !!r.held_at)
    .sort((a, b) => utcMs(a.held_at!) - utcMs(b.held_at!) || a.id - b.id);
}
// お休みから UNDECIDED_HOLD_DAYS 日以上たったか
export const holdDue = (p: Pick<HeldRow, "held_at">, now = Date.now()) => !!p.held_at && now - utcMs(p.held_at) >= UNDECIDED_HOLD_DAYS * 86_400_000;
// 見直しの時期が来たお休み（UNDECIDED_HOLD_DAYS 日以上。古い順）
export function holdsToReview(now = Date.now()): HeldRow[] {
  return undecidedHolds().filter((r) => holdDue(r, now));
}

// 今日（日本時間）すでに AI で見直した件数（AI の判断に失敗したものも数える。同じ案件で AI を呼び続けないため。PR #318 の ai-review の指摘）
// 決まりで決めたもの（hold-review-rule）は数えない（AI を呼ばないため）
export function reviewedToday(): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind IN ('hold-review', 'hold-review-error') AND date(at, '+9 hours') = ?").get(jstToday()) as { n: number }).n;
}
// 今日、AI の判断・決まりの適用に失敗した案件（今日はもう見直さない。次の日にやり直す）
const failedToday = (projectId: number) => !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind IN ('hold-review-error', 'hold-rule-error') AND date(at, '+9 hours') = ?").get(projectId, jstToday());

// 前にこの見直しで集客に戻したことがあるか
const resumedByReviewBefore = (projectId: number) => !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = 'hold-review-resume'").get(projectId);

const daysHeld = (p: HeldRow, now: number) => Math.floor((now - utcMs(p.held_at!)) / 86_400_000);

// 決まりで決まるなら、その決定と理由（AI を呼ばない）。決まらなければ null
// due: お休みから UNDECIDED_HOLD_DAYS 日たったか（撤退は日数を待たない。戻すのと、繰り返しの撤退は待つ）
export function ruleDecision(p: Pick<ProjectRow, "id" | "kind"> & { aim?: string | null }, due: boolean, resumedBefore = resumedByReviewBefore(p.id)): { decision: "resume" | "kill"; reason: string } | null {
  const t = projectTotals(p.id);
  const target = targetRate(p.kind, getSettings());
  const c = CONV[p.kind];
  const nums = `訪問${t.visits}人・${c.noun}${t.signups}人・${c.rate}${(rateOf(t.visits, t.signups) * 100).toFixed(0)}%（目標${(target * 100).toFixed(0)}%）`;
  const v = rateVerdict(t.visits, t.signups, target);
  if (v === "zero") return { decision: "kill", reason: `${nums}で、${c.noun}が0のまま、お休みで結論が出ていなかった` };
  if (v === "low") return { decision: "kill", reason: `${nums}で、${c.rate}が目標の半分に届かないまま、お休みで結論が出ていなかった` };
  if (!due) return null;
  // 繰り返しのお休みは、訪問が少なくても実際の利用率で比べる（目標以上なら AI に任せ、少ない訪問だけを理由に撤退にしない。PR #319 の ai-review の指摘）
  if (resumedBefore) return rateOf(t.visits, t.signups) >= target ? null : { decision: "kill", reason: `前にお休みの見直しで集客に戻したが、またお休みのまま結論が出なかった（${nums}）` };
  // 「広がる」は、利用率だけを理由に決まりで戻さない（12/15 に運営者が決めた。来た人の多くが遊ぶので、訪問が少なくても利用率は高くなりやすく、
  // 枠を絞るためにお休みにした作品が、空いた枠に戻って、また埋まっていた）。届いたか（訪問・遊んだ人・シェア）を見て、AI が戻すか撤退かを決める
  if (v === "high" && p.aim !== "spread") return { decision: "resume", reason: `${nums}で、${c.rate}が目標以上あるので、集客に戻す` };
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
  const room = liveRoom(p);
  return {
    system: `あなたは、集客をお休みにしたまま${UNDECIDED_HOLD_DAYS}日以上たった案件について、「集客に戻す」か「撤退する」かを決める担当です。お休みのままにする選択肢はありません。
- resume: 集客に戻す。お休みにした理由がもう当てはまらず、戻せば結果が出る見込みが具体的にあるときだけ選ぶ（例: 季節や話題の時期が来た・来る、ほかの案件を優先するためのお休みで、数字はまだ判断できるほど集まっていない）
- kill: 撤退する。結論を付けて終わりにし、教訓を残す。数字が少ないままでも、戻す具体的な理由がなければ kill を選ぶ（「届かなかった」として記録され、需要がないという結論にはしない）
撤退しても、ツールは公開のまま遊べる（外部の API・記録を使うものを除く。宣伝・判断・改善だけを止める）。LP は受付を終える。
いま集客中の案件が多いほど、戻す案件は絞る（集客の手は限られている）。${room.room === Number.POSITIVE_INFINITY ? `${room.note}。` : room.room > 0 ? `集客中の空きは${room.room}件（${room.note}）。` : `いまは集客中に空きがない（${room.note}）ので、resume は選べない。戻す具体的な理由がはっきりあるときだけ wait（空きができたら戻す）を選び、なければ kill を選ぶ。`}
形式: {"decision":"${room.room > 0 ? "resume|kill" : "wait|kill"}","reason":"理由（数字やお休みの理由を引用して、1〜2文）"}`,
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

// 決まりで決まるお休みを、決まりのとおりにする（AI を呼ばない）。決まらなければ null
// 撤退は、全自動の自動モードの案件だけ承認なしで行い、それ以外は撤退の判断を人に回す（concludeOrAsk）
// 集客に戻すのは、集客中に空きがあるときだけ。空きがなければ「空き待ち」にして、空きができたら戻す（waiting。AI を呼ばない）
export async function applyHoldRule(p: HeldRow, now = Date.now()): Promise<"resume" | "kill" | "changed" | "waiting" | null> {
  if (!sameHold(p)) return "changed";
  const days = daysHeld(p, now);
  if (oldSpreadRest(p)) {
    const reason = "「広がる」の作品を集客お休みにする決まりをやめた（届かないときは撤退にし、公開を残した作品は眠っている作品の宣伝で拾う）";
    logEvent(p.id, "system", "hold-review-rule", `お休みの見直し（${days}日）: ${reason}ので、撤退にします`);
    await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${reason}`);
    return "kill";
  }
  const rule = ruleDecision(p, holdDue(p, now));
  // 撤退の決まりは、空き待ちのものにも効かせる（数字がはっきり悪くなったら終わりにする）
  if (rule?.decision !== "kill" && waitingRoom(p)) {
    const r = liveRoom(p);
    if (r.room <= 0) {
      const since = waitingSince(p);
      const waited = since ? Math.floor((now - utcMs(since)) / 86_400_000) : 0;
      if (waited < WAIT_MAX_DAYS) return "waiting";
      const reason = `集客に戻すと決まってから${waited}日、空きを待ったが、集客中に空きが出なかった（${r.note}）`;
      logEvent(p.id, "system", "hold-review-rule", `お休みの見直し（${days}日）: ${reason}ので、撤退にします`);
      await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${reason}`);
      return "kill";
    }
    resumeFromHold(p, "system", `お休みの見直しで、空きができたので集客に戻しました（${r.note}）`);
    return "resume";
  }
  if (!rule) return null;
  if (rule.decision === "resume") {
    const r = liveRoom(p);
    if (r.room <= 0) {
      markWaiting(p, "system", `${rule.reason}が、${r.note}`);
      return "waiting";
    }
    logEvent(p.id, "system", "hold-review-rule", `お休みの見直し（${days}日）: ${rule.reason}`);
    resumeFromHold(p, "system", `お休みの見直しで、集客に戻しました: ${rule.reason}`);
    return "resume";
  }
  logEvent(p.id, "system", "hold-review-rule", `お休みの見直し（${days}日）: ${rule.reason}ので、撤退にします`);
  await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${rule.reason}`);
  return "kill";
}

// 1件を見直す（決まりで決まるものは決まりで。決まらなければ AI が決める）
// 撤退は、全自動の自動モードの案件だけ承認なしで行い、それ以外は撤退の判断を人に回す（concludeOrAsk。どちらにしても、お休みのままにはしない）
export async function reviewHold(p: HeldRow, now = Date.now(), ask: typeof callJson = callJson): Promise<"resume" | "kill" | "changed" | "waiting"> {
  const days = daysHeld(p, now);
  const ruled = await applyHoldRule(p, now);
  if (ruled) return ruled;
  const prompt = reviewPrompt(p, now);
  const r = await ask<Review>({ purpose: "お休みの見直し", projectId: p.id, system: prompt.system, user: prompt.user, validate: isReview });
  const reason = r.reason.trim().slice(0, 300);
  // 返事を待つ間に、人が案件を変えていたら、この判断は使わない
  if (!sameHold(p)) {
    logEvent(p.id, "ai", "hold-review", `お休みの見直し（${days}日）: AIの判断（${r.decision === "resume" ? "集客に戻す" : "撤退する"}）を待つ間に案件が変わったので、判断を使いませんでした`);
    return "changed";
  }
  logEvent(p.id, "ai", "hold-review", `お休みの見直し（${days}日）: ${r.decision === "kill" ? "撤退する" : r.decision === "wait" ? "空きができたら集客に戻す" : "集客に戻す"}と判断: ${reason}`);
  if (r.decision !== "kill") {
    // 戻す・空き待ちのどちらでも、戻すのは空きがあるときだけ（返事を待つ間に空きが埋まることもある）
    const room = liveRoom(p);
    if (room.room <= 0) {
      markWaiting(p, "ai", `AIが戻すと決めた（${reason.slice(0, 120)}）が、${room.note}`);
      return "waiting";
    }
    resumeFromHold(p, "ai", `お休みの見直しで、AIが集客に戻すと決めました: ${reason}`);
    return "resume";
  }
  await concludeOrAsk(p.id, `お休みの見直し（${days}日）: ${reason}`, "", "ai");
  return "kill";
}

const g = globalThis as unknown as { __aiLabHoldReviewing?: boolean };

// 再開日のないお休みを見直す（スケジューラから呼ぶ。重ならないよう1つずつ）
// - 決まりで決まるものは、日数・1日の上限を待たずに決める（AI を呼ばない）
// - それ以外は、UNDECIDED_HOLD_DAYS 日たったものを、1日の上限まで AI が決める
// AI の予算・緊急停止で止まったら、残りは次に回す。1件の AI の判断に失敗したら、その案件だけ今日は飛ばし、次の案件へ進む（PR #318 の ai-review の指摘）
export async function reviewUndecidedHolds(now = Date.now(), ask: typeof callJson = callJson): Promise<{ resumed: number; killed: number }> {
  const out = { resumed: 0, killed: 0 };
  if (g.__aiLabHoldReviewing) return out;
  g.__aiLabHoldReviewing = true;
  try {
    let left = HOLD_REVIEWS_PER_DAY - reviewedToday();
    // 空き待ちは、利用率の高いものから先に戻す（空きは少ないので、よく使われているものに回す。12/6 に運営者が決めた）
    const rows = undecidedHolds();
    const waiting = rows.filter((r) => waitingRoom(r)).map((r) => { const t = projectTotals(r.id); return { r, rate: rateOf(t.visits, t.signups) }; })
      .sort((a, b) => b.rate - a.rate || a.r.id - b.r.id).map((x) => x.r);
    for (const row of [...waiting, ...rows.filter((r) => !waitingRoom(r))]) {
      if (buildingNow(row.id)) continue;
      // 取り出したあとに段階が変わっていたら（人が戻した・撤退にした）飛ばす
      if (getProject(row.id)?.stage !== "hold") continue;
      if (failedToday(row.id)) continue;
      // 決まりで決まるもの（AI を呼ばない。1日の上限にも数えない）
      // 失敗したら、その案件だけ今日は飛ばして次へ進む。AI の見直しの枠には数えない（hold-rule-error。PR #319 の ai-review の指摘）
      let ruled: Awaited<ReturnType<typeof applyHoldRule>>;
      try {
        ruled = await applyHoldRule(row, now);
      } catch (e) {
        logEvent(row.id, "system", "hold-rule-error", `お休みの見直しで、決まりのとおりにできませんでした（明日やり直します）: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
        continue;
      }
      if (ruled === "resume") out.resumed++;
      else if (ruled === "kill") out.killed++;
      // 空き待ち（waiting）は、AI を呼ばずに、空きができるのを待つ
      if (ruled) continue;
      // AI で決めるもの（日数がたったものだけ。1日の上限まで）
      if (left <= 0 || !holdDue(row, now)) continue;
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
