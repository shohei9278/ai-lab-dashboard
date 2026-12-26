import { sliceText } from "./wellFormed";
import { callJson, isObj, isStr } from "./ai";
import { markSeen } from "./materials";
import { limitTags } from "./hashtags";
import { db, getSettings, monthSpendUsd, type ProjectRow } from "./db";
import { addTrials, applyTrialResults, settleDueTrials, startTrials, trialsText, type TrialRow } from "./trials";
import { CERTAINTY_LABEL, CONV, IMPROVE_APPROVAL_WAITING, KIND_LABEL, activeLessons, expectedPublishes, type ExpectedPublish, improveApprovalWaiting, spreadStockLine, improveBlocked, lessonLine, liveEnd, liveSay, liveStep, logEvent, planImprove, projectTotals, rateOf, rateVerdict, spreadJudgeAtMs, spreadResult, targetRate, trafficCapacity, UNDECIDED_HOLD_DAYS, withActivity } from "./loop";
import { endReasons, headline } from "./experiment";
import { SPIKE_RATIO, channelCompareLine, channelDayLine, channelDaysText, funnelText } from "./funnel";
import { promoObserveLeft, promoStops, promoStopsText } from "./promoStop";
import { AUTO_PLATFORMS, X_PLAY_PROMO_PER_WEEK, autoPlatforms, postAllowed, xPlayPromoLeft, xPlayPromoOn, type AutoPlatform } from "./snsApi";
import { unsupportedNumbers } from "./numberCheck";
import { jstDay, postPromo, postVideoPromo, promoVideo, safetyQuota, wantsMedia, wantsVideo } from "./sns";
import { DORMANT_REASON, dormantPick, isDormantDay } from "./dormant";
import { LAUNCH_ONLY, NO_NEWS, promoLaunchOnly, promoNews } from "./promoNews";
import { makePlayVideo } from "./playVideo";
import { bufferConfigured } from "./bufferPost";
import { autopilotLevel } from "./autopilot";
import { viralHints } from "./viralPosts";
import { budgetState } from "./budget";
import { jstDateTime } from "./format";
import { ANGLE_TYPES, BOT_VISIT_NOTE, badPostsText, classifyUntyped, isAngleType, pairedPlayText, postStatsText } from "./postStats";
import { countByCurrent, hasKey, isOwnerIdea, modelInfo } from "./models";
import { seriesDue, seriesDuePlanText } from "./hitSeries";
import { AIMS, AIM_KEYS, isAim, type Aim } from "./aims";
import { addProposal, addVoice, type ProposalSource } from "./voices";
import { outsideText, recordVoiceEffects } from "./outside";
import { addResearch, researchText, runResearch } from "./research";
import { maskHandles } from "./viewer";
import { doneEffectsText } from "./effects";
import { LESSON_USE_RULE, lessonsJson, recordLessonUses } from "./lessons";
import { aimJudgeLine, spreadHitLine } from "./judgeBasis";
import { CHECK_METRICS, checkJson, checkRule, improveChecksText, metricsFor, saveCheck, type ImproveCheck } from "./improveCheck";
import { waitsText } from "./waits";
import { decisionsText } from "./meetings";
import { projectType } from "./aims";
import { dayContextText, tokyoWeather, type DayWeather } from "./dayContext";
import { hotPauseReason, hotScan, hotText, recordHot, type HotProject, type RoamingProject } from "./hot";
import { scoreProvisional } from "./provisionalScore";
import { PUBLISH_POST_GAP_MIN, fromDbTime, jstLabel, parseJstTime, shiftPostAroundPublishes, spreadStockHours, toDbTime } from "./publishSchedule";

// 毎日の計画: 毎朝AIが全案件を振り返り、今のネック（届かない・使われない など）を1つ決めて、今日やることを決める
// - やること: 案件の宣伝の投稿 / 宣伝ではない普通の投稿 / ページを直す / 新しい案件づくりを休む / 次のアイデア出しに課題を伝える
// - 回数・時刻・場所・切り口はAIが決める。安全装置（場所ごとの1日の投稿数・月の予算・緊急停止）は計画より優先する
// - 5分ごとの見回りで、時刻が来た予定から1件ずつ実行する。翌朝、目標と結果を見比べて振り返る
// - 返信・フォロー・いいねなど、他人への働きかけはしない
// - 朝会は短い会議: 担当（議長）以外の社員が先に意見を出し、担当はそれを読んでから計画を書く（意見が出せなくても計画は作る）

export type Bottleneck = "reach" | "use" | "spread" | "pace" | "other";
export const BOTTLENECK_LABEL: Record<Bottleneck, string> = {
  reach: "届かない（訪問が少ない）",
  use: "使われない（訪問はあるが、登録・利用されない）",
  spread: "広まらない（使われるが、シェアされない）",
  pace: "作るペース（案件が多すぎる・少なすぎる）",
  other: "その他",
};
export type GoalMetric = "visits" | "conversions";
export const GOAL_LABEL: Record<GoalMetric, string> = { visits: "訪問", conversions: "登録・利用" };

export type PlanContent = {
  bottleneck: Bottleneck;
  evidence: string; // 根拠の数字
  certainty: "low" | "mid" | "high";
  review: string; // 昨日（までの計画）の振り返り
  focus: string; // 今日の方針を1文で
  goals: { metric: GoalMetric; target: number; why: string }[];
  pause_reason: string;
  // 当たりの兆しで休むと決めたか（朝会がその案件に集中する日。毎日の自動実行は、この日は「広がる」も作らない。PR #289 の ai-review の指摘）
  pause_hot?: boolean;
  // 当たりの兆しの案件の番号（12/4 から残す）。宣伝も直しも予定にない兆しの案件が1件でもある日は、「広がる」は休まない（hotPauseCoversSpread。12/4 に運営者が決めた）
  hot_ids?: number[];
  // 目標とは別の「実際にこうなると思う」予想（控えめな目標を立てるAIが有利にならないよう、実測と並べて答え合わせする）
  prediction?: { visits: number; conversions: number; why: string };
  // 朝会で、担当より先に出たほかの社員の意見（今いちばんのネックと、今日やるべきこと）
  opinions?: PlanOpinion[];
  // 場所ごとの投稿の数と、その数にした理由（数はAIが成績から決める。運営者が決めた）
  post_mix?: string;
  // 次のアイデア出しで優先するねらい（今のネックに効くもの）と理由。優先しないときは書かない（planIdeaAim。11/30 に運営者が決めた）
  idea_aim?: { aim: Aim; why: string };
};
export type PlanOpinion = { modelId: string; text: string };
export type PlanRow = { id: number; day: string; created_at: string; model_id: string; content: string; pause_new: number; idea_note: string | null };
export type TaskKind = "promo" | "plain" | "improve";
export type TaskStatus = "pending" | "running" | "done" | "held" | "failed" | "skipped" | "cancelled"; // held = ページを直したが、チェックで問題が残り承認待ちにした（公開していない）
export type TaskRow = {
  id: number; plan_id: number; at_time: string; kind: TaskKind; platform: string | null; project_id: number | null;
  angle: string | null; reason: string | null; status: TaskStatus; result: string | null; result_url: string | null; done_at: string | null;
  angle_type: string | null; likes: number | null; replies: number | null; reposts: number | null; reactions_at: string | null;
  human_review: string | null; human_note: string | null; plain_facts: string | null; improve_check: string | null; lessons: string | null;
  text_only_reason: string | null; // 朝会で確かめた、遊ぶツールの X の宣伝を文字だけで出す例外（JSON。TextOnly）。表示用の reason とは別に持つ
};
export const TASK_KIND_LABEL: Record<TaskKind, string> = { promo: "宣伝の投稿", plain: "普通の投稿", improve: "ページを直す" };

// 計画を書くAI。3社で日ごとに交代し、どのAIの計画が目標に届いたかを比べる（使える候補のうち、担当した日が少ないものに任せる）
export const PLAN_MODELS = ["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-carbon"];

function planModelFor(): string {
  const usable = PLAN_MODELS.filter((id) => hasKey(modelInfo(id).provider));
  if (!usable.length) return getSettings().loopModel;
  const counts = countByCurrent(db().prepare("SELECT model_id AS m, COUNT(*) AS n FROM daily_plans GROUP BY model_id").all() as { m: string; n: number }[]);
  return [...usable].sort((a, b) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0) || Math.random() - 0.5)[0];
}

// 予想の答え合わせ: 終わった日の計画ごとの、訪問の予想と実測のずれ（AIごと）
// bias がプラスなら実際の方が多い（慎重な予想）、マイナスなら実際の方が少ない（楽観的な予想）
// 予想が当たったか（/plan の「予想→実測」で緑にする条件と同じ。PlanView.tsx）
export const predictionHit = (predicted: number, actual: number) => Math.abs(actual - predicted) <= Math.max(2, predicted * 0.2);
// 日ごとのずれは、人数の差ではなく倍率で数える（max(a+1,p+1)/min(a+1,p+1)）。値はその中央値
// 人数の差の平均だと、急に伸びた1日（12/14 の予想8→実測1524）がずれのほとんどを占め、予想の上手さでなく担当した日の規模で順位が決まる（提案箱 #253）
export function predictionStats(): { modelId: string; days: number; ratio: number; hits: number; over: number; under: number; rows: { day: string; predicted: number; actual: number }[] }[] {
  const today = jstNow().day;
  const by = new Map<string, { day: string; predicted: number; actual: number }[]>();
  for (const p of db().prepare("SELECT * FROM daily_plans WHERE day < ? ORDER BY day").all(today) as PlanRow[]) {
    const c = JSON.parse(p.content) as PlanContent;
    if (!c.prediction) continue;
    by.set(p.model_id, [...(by.get(p.model_id) ?? []), { day: p.day, predicted: c.prediction.visits, actual: dayActuals(p.day).visits }]);
  }
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  return [...by].map(([modelId, rows]) => ({
    modelId, days: rows.length, rows,
    ratio: median(rows.map((r) => Math.max(r.actual + 1, r.predicted + 1) / Math.min(r.actual + 1, r.predicted + 1))),
    hits: rows.filter((r) => predictionHit(r.predicted, r.actual)).length,
    over: rows.filter((r) => r.actual > r.predicted).length, // 実際が予想より多い日（慎重め）
    under: rows.filter((r) => r.actual < r.predicted).length, // 実際が予想より少ない日（楽観的）
  }));
}

// 計画のAIの成績: 終わった日の計画ごとの、目標の達成度と予定の消化（今日の分は数えない）
export function planModelStats(): { modelId: string; days: number; goalRate: number | null; taskRate: number }[] {
  const today = jstNow().day;
  const by = new Map<string, { days: number; goal: number[]; task: number[] }>();
  for (const p of db().prepare("SELECT * FROM daily_plans WHERE day < ?").all(today) as PlanRow[]) {
    const g = planProgress(p);
    const m = by.get(p.model_id) ?? { days: 0, goal: [], task: [] };
    m.days++;
    if (g.goalRate !== null) m.goal.push(g.goalRate);
    m.task.push(g.taskRate);
    by.set(p.model_id, m);
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return [...by].map(([modelId, m]) => ({ modelId, days: m.days, goalRate: avg(m.goal), taskRate: avg(m.task) ?? 0 }));
}

// ---- 提案箱（AIからのお願い・定例会議の提案） ----

export type RequestRow = {
  id: number; plan_id: number | null; created_at: string; title: string; how: string | null; why: string | null; status: "open" | "done" | "declined"; note: string | null; decided_at: string | null;
  source: ProposalSource; proposer: string | null; target: "human" | "system"; score: number | null; score_provisional: number; urgent: number; meeting_id: number | null;
  scene: string | null; project_id: number | null; ref_id: number | null; ai_reply: string | null;
  ai_fix_at: string | null; ai_fix_url: string | null; ai_fix_note: string | null; ai_fix_pr: number | null; ai_fix_pr_state: "open" | "merged" | "closed" | null;
  repeats: number;
};

const REQUEST_SOURCE: Record<string, string> = {
  outside: "外の調べもの", similar: "似た話題作", plan: "朝会", meeting: "週の定例会議", scene: "作業の途中で", error: "エラーの見張り", revival: "敗者復活", human: "あなた", voice: "社員の声から", review: "コードの見直し（Claude Code）", missing: "アイデアの実験枠（足りない仕組み）",
};
// どこで出た提案か。臨時会議の提案も source は meeting なので、場面の名前で見分ける
export const sourceLabel = (r: { source: string; scene: string | null }) => (r.source === "meeting" && r.scene?.startsWith("臨時会議") ? r.scene : REQUEST_SOURCE[r.source] ?? r.source);

export function openRequests(target?: RequestRow["target"]): RequestRow[] {
  return db().prepare(`SELECT * FROM plan_requests WHERE status = 'open' ${target ? "AND target = ?" : ""} ORDER BY id DESC`).all(...(target ? [target] : [])) as RequestRow[];
}
export function recentRequests(limit = 20): RequestRow[] {
  return db().prepare("SELECT * FROM plan_requests ORDER BY id DESC LIMIT ?").all(limit) as RequestRow[];
}
export function answerRequest(id: number, status: "done" | "declined", note: string) {
  const r = db().prepare("SELECT * FROM plan_requests WHERE id = ?").get(id) as RequestRow | undefined;
  if (!r || r.status !== "open") throw new Error("まだ答えていないお願いだけ答えられます");
  db().prepare("UPDATE plan_requests SET status = ?, note = ?, decided_at = datetime('now') WHERE id = ?").run(status, note.trim().slice(0, 300) || null, id);
  logEvent(null, "human", "plan-request", `提案箱の「${r.title}」: ${status === "done" ? "やった" : "やらない"}${note.trim() ? `（${note.trim().slice(0, 80)}）` : ""}`);
}
// 答えたあとで、やった・見送りとひとことを直す（答えた日時はそのまま）
export function editAnswer(id: number, status: "done" | "declined", note: string) {
  const r = db().prepare("SELECT * FROM plan_requests WHERE id = ?").get(id) as RequestRow | undefined;
  if (!r || r.status === "open") throw new Error("答えたお願いだけ直せます");
  db().prepare("UPDATE plan_requests SET status = ?, note = ? WHERE id = ?").run(status, note.trim().slice(0, 300) || null, id);
}

const POST_START = 8; // 投稿してよい時間（日本時間）
const POST_END = 22;

// その日（日本時間）の公開の予約（作成のまま、時刻を待っている案件）。公開した直後に各場所へ宣伝を1件ずつ出すので、計画の投稿と重ねない（12/5 に運営者が決めた）
// 予約の時刻ではなく、2日に1件の枠を当てた、実際に出る見込みの時刻で数える（loop.ts の expectedPublishes。12/18 に運営者が決めた）
const jstDayOfMs = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date(ms));
export function scheduledPublishesOn(day: string): { at: number; label: string }[] {
  return expectedPublishes()
    .filter((x) => jstDayOfMs(x.at) === day)
    .map((x) => ({ at: x.at, label: `${jstLabel(x.at).split(" ")[1]} #${x.id} ${x.title}${x.why ? `（予約は${jstLabel(x.booked)}だが、${x.why}、ここに回る見込み）` : ""}` }));
}
// その日（日本時間）の予約だが、2日に1件の枠のため、ほかの日に回る見込みのもの（計画に、今日は出ないと伝える）
export function publishesMovedFrom(day: string): string[] {
  return expectedPublishes()
    .filter((x) => x.why && jstDayOfMs(x.booked) === day && jstDayOfMs(x.at) !== day)
    .map((x) => `#${x.id} ${x.title}（予約は${jstLabel(x.booked)}だが、${x.why}、${jstLabel(x.at)}に回る見込み。今日は出ない）`);
}

// 計画を作ったあとに入った公開の予約（承認で19時に予約・運営者が時刻を決めた・予約を回した）に合わせて、今日の計画の待ちの投稿の予定を見直す。
// 決まりは createPlan と同じ（公開の前後 PUBLISH_POST_GAP_MIN 分にある投稿の予定は、公開の60分あとにずらす。その日の投稿してよい時間を過ぎるなら外す）。
// 前は計画を作るときだけ当てていて、12/23 に #108 を19:00に予約し直したあと、19:45 の計画の投稿がそのまま出た（提案箱 #290）。AIは呼ばない
export function reshiftTodayTasks(nowMs = Date.now()): number {
  const day = jstDay(new Date(nowMs));
  const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(nowMs));
  const plan = planFor(day);
  if (!plan) return 0;
  // scheduledPublishesOn と同じ数え方（2日に1件の枠を当てた、実際に出る見込みの時刻）
  const pubs = expectedPublishes().filter((x) => jstDayOfMs(x.at) === day);
  if (!pubs.length) return 0;
  // いまと同じ分の予定も見る（19:45の待ちの投稿があるときに19:45に予約しても、ずらせるように。PR #551 のレビューの指摘）。過ぎた時刻の予定は一括では変えない（実行する直前に runPlanTasks が見る）
  const tasks = db().prepare("SELECT * FROM plan_tasks WHERE plan_id = ? AND status = 'pending' AND kind IN ('promo', 'plain') AND at_time >= ? ORDER BY at_time, id").all(plan.id, hm) as TaskRow[];
  let n = 0;
  for (const t of tasks) if (reshiftTask(day, t, t.at_time, pubs)) n++;
  return n;
}

// 1件の待ちの投稿の予定を、from（予定の時刻か、実行する時刻）から見て公開の前後 PUBLISH_POST_GAP_MIN 分に入るなら、公開の60分あとにずらす（その日の投稿してよい時間を過ぎるなら見送り）。変えたら true
function reshiftTask(day: string, t: TaskRow, from: string, pubs: ExpectedPublish[]): boolean {
  const gapMs = PUBLISH_POST_GAP_MIN * 60_000;
  const r = shiftPostAroundPublishes(day, from, pubs.map((x) => x.at), gapMs);
  if (!r.moved) return false;
  const at = parseJstTime(`${day} ${from}`);
  const hit = at === null ? undefined : pubs.filter((x) => Math.abs(at - x.at) < gapMs).sort((a, b) => a.at - b.at)[0];
  const pub = hit ? `#${hit.id} ${jstLabel(hit.at).split(" ")[1]}` : "";
  const note = `公開の予約（${pub}）と重ならないよう、${t.at_time}から${r.hm ?? "今日の予定の外"}にずらした`;
  // 見ている間に実行が始まった予定は変えない（status と時刻が読んだときのままのときだけ）
  const changed = r.hm
    ? db().prepare("UPDATE plan_tasks SET at_time = ?, reason = ? WHERE id = ? AND status = 'pending' AND at_time = ?").run(r.hm, `${t.reason ?? ""}（${note}）`, t.id, t.at_time).changes
    : db().prepare("UPDATE plan_tasks SET status = 'skipped', reason = ?, result = ?, done_at = datetime('now') WHERE id = ? AND status = 'pending' AND at_time = ?")
      .run(`${t.reason ?? ""}（${note}）`, `公開の予約（${pub}）の前後${PUBLISH_POST_GAP_MIN}分と重なり、ずらすと投稿してよい時間を過ぎるため見送り`, t.id, t.at_time).changes;
  if (!changed) return false;
  logEvent(t.project_id, "system", "plan-reshift", `今日の計画の${TASK_KIND_LABEL[t.kind]}（${t.platform ?? "—"}）: ${note}`);
  return true;
}

// 実行する直前に、いまの時刻で公開の予約と重ならないかを見る（予定の時刻を過ぎてから実行する投稿も、予約の直後の見回りより先に動く投稿も、ここで止める。PR #551 のレビューの指摘）。ずらした・見送ったら true
// earlier は、同じ見回りで公開する前に読んだ公開の見込み（公開できて予約が消えたあとも、その公開と重ならないかを見る。PR #551 のレビューの指摘）
// 直近 PUBLISH_POST_GAP_MIN 分に実際に公開した案件も見る（前の見回りで公開して予約も見込みも残っていない公開と、残りの期限を過ぎた投稿が重ならないように。PR #551 のレビューの指摘）
export function reshiftBeforeRun(t: TaskRow, day: string, hm: string, earlier: ExpectedPublish[] = [], nowMs = Date.now()): boolean {
  if (t.kind !== "promo" && t.kind !== "plain") return false;
  const seen = new Set<string>();
  const pubs = [...earlier, ...recentPublishes(nowMs), ...expectedPublishes()].filter((x) => jstDayOfMs(x.at) === day && !seen.has(`${x.id}:${x.at}`) && !!seen.add(`${x.id}:${x.at}`));
  if (!pubs.length) return false;
  return reshiftTask(day, t, t.at_time > hm ? t.at_time : hm, pubs);
}

// 直近 PUBLISH_POST_GAP_MIN 分に実際に公開した案件（published_at。公開の見込みと同じ形にする）
function recentPublishes(nowMs: number): ExpectedPublish[] {
  const rows = db().prepare("SELECT id, title, published_at FROM projects WHERE demo = 0 AND published_at IS NOT NULL AND published_at >= ? AND published_at <= ?")
    .all(toDbTime(nowMs - PUBLISH_POST_GAP_MIN * 60_000), toDbTime(nowMs)) as { id: number; title: string; published_at: string }[];
  return rows.map((r) => ({ id: r.id, title: r.title, at: fromDbTime(r.published_at), booked: fromDbTime(r.published_at), why: null }));
}

function jstNow(): { day: string; hm: string; hour: number } {
  const d = new Date();
  const hm = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
  return { day: jstDay(d), hm, hour: Number(hm.slice(0, 2)) };
}

export function planFor(day: string): PlanRow | undefined {
  return db().prepare("SELECT * FROM daily_plans WHERE day = ?").get(day) as PlanRow | undefined;
}
export function todayPlan(): PlanRow | undefined {
  return planFor(jstNow().day);
}
export function planTasks(planId: number): TaskRow[] {
  return db().prepare("SELECT * FROM plan_tasks WHERE plan_id = ? ORDER BY at_time, id").all(planId) as TaskRow[];
}
export function recentPlans(limit = 14): PlanRow[] {
  return db().prepare("SELECT * FROM daily_plans ORDER BY day DESC LIMIT ?").all(limit) as PlanRow[];
}

// その日の実際の数字（デモ・仮の数字は除く）
export function dayActuals(day: string): Record<GoalMetric, number> {
  const r = db().prepare(
    "SELECT COALESCE(SUM(m.visits), 0) AS v, COALESCE(SUM(m.signups), 0) AS c FROM metrics m JOIN projects p ON p.id = m.project_id WHERE p.demo = 0 AND m.source != 'simulated' AND m.day = ?",
  ).get(day) as { v: number; c: number };
  return { visits: r.v, conversions: r.c };
}

// その日の訪問の大半（半分以上）が1つの作品から来たときの内訳（合計が DAY_TOP_MIN_VISITS 人未満の日は出さない）
// 合計だけだと、1つの作品が当たった日を「全体が伸びた」と読んでしまう（12/14、#101 だけで訪問1000人超の日。提案箱 #232）
// 運営者の企画も合計から外さない（作って磨いたのは AI で、朝会がどこに力を入れるかを決めるのに要る。アイデアの成績からは外している。12/14 に運営者が決めた）
export const DAY_TOP_MIN_VISITS = 20;
export function dayTopProject(day: string): { id: number; title: string; visits: number; owner: boolean } | null {
  const total = dayActuals(day).visits;
  if (total < DAY_TOP_MIN_VISITS) return null;
  const r = db().prepare(
    "SELECT p.id, p.title, p.idea_model, SUM(m.visits) AS v FROM metrics m JOIN projects p ON p.id = m.project_id WHERE p.demo = 0 AND m.source != 'simulated' AND m.day = ? GROUP BY p.id ORDER BY v DESC, p.id LIMIT 1",
  ).get(day) as { id: number; title: string; idea_model: string | null; v: number } | undefined;
  if (!r || r.v * 2 < total) return null;
  return { id: r.id, title: r.title.split(" ― ")[0].slice(0, 20), visits: r.v, owner: isOwnerIdea(r.idea_model) };
}
export const dayTopText = (day: string): string => {
  const t = dayTopProject(day);
  return t ? `（訪問のうち #${t.id}「${t.title}」${t.visits}人${t.owner ? "・運営者の企画" : ""}）` : "";
};

// どこまで達成したか（予定の消化と、目標の数字）
export function planProgress(plan: PlanRow) {
  const c = JSON.parse(plan.content) as PlanContent;
  const tasks = planTasks(plan.id);
  const counted = tasks.filter((t) => t.status !== "cancelled");
  const done = counted.filter((t) => t.status === "done").length;
  const actual = dayActuals(plan.day);
  const goals = c.goals.map((g) => ({ ...g, actual: actual[g.metric], rate: g.target > 0 ? Math.min(1, actual[g.metric] / g.target) : 1 }));
  return {
    content: c, tasks, done, total: counted.length,
    failed: counted.filter((t) => t.status === "failed").length,
    held: counted.filter((t) => t.status === "held").length,
    skipped: counted.filter((t) => t.status === "skipped").length,
    goals,
    taskRate: counted.length ? done / counted.length : 1,
    goalRate: goals.length ? goals.reduce((n, g) => n + g.rate, 0) / goals.length : null,
    prediction: c.prediction ?? null,
    actual,
    postCounts: postCountsText(counted),
  };
}

// 予定に入った投稿の、場所ごとの数（AIが post_mix に書いた数ではなく、決まりで落とした予定を除いた実際の予定から数える。PR #175 の ai-review の指摘）
export function postCountsText(tasks: Pick<TaskRow, "kind" | "platform">[]): string {
  const by = new Map<string, { promo: number; plain: number }>();
  for (const t of tasks) {
    if ((t.kind !== "promo" && t.kind !== "plain") || !t.platform) continue;
    const c = by.get(t.platform) ?? { promo: 0, plain: 0 };
    c[t.kind]++;
    by.set(t.platform, c);
  }
  return [...by].map(([pl, c]) => `${AUTO_PLATFORMS[pl as AutoPlatform]?.label ?? pl} ${[c.promo ? `宣伝${c.promo}` : "", c.plain ? `普通${c.plain}` : ""].filter(Boolean).join("・")}`).join(" / ");
}

// 朝会の答えの、優先するねらい。ねらいが決めたもので、理由が空でない文字のときだけ受け付ける（ほかは優先しない。PR #267 の ai-review の指摘）
export function ideaAimOf(v: unknown): { aim: Aim; why: string } | null {
  if (!isObj(v) || !isAim(v.aim) || !isStr(v.why) || !v.why.trim()) return null;
  return { aim: v.aim, why: v.why.trim().slice(0, 200) };
}

// 次のアイデア出しで優先するねらい（今日の朝会が、今のネックから決めたもの。なければ null）
// アイデア出しの1件目を、このねらいの点のいちばん高い案から選ぶ（loop.ts の gatherAndScoreIdeas・aims.ts の pickByAims）
export function planIdeaAim(): { aim: Aim; why: string; bottleneck: Bottleneck } | null {
  const p = todayPlan();
  if (!p) return null;
  try {
    const c = JSON.parse(p.content) as Partial<PlanContent>;
    const a = ideaAimOf(c.idea_aim);
    return a ? { ...a, bottleneck: c.bottleneck ?? "other" } : null;
  } catch {
    return null;
  }
}

// アイデア出し・毎日の自動実行から読む
export function planIdeaNote(): string {
  const p = todayPlan();
  return p?.idea_note ? `\n\n今の課題（今日の計画で、全案件を振り返ってAIが決めたもの。踏まえて考えること）: ${p.idea_note}` : "";
}
// 今日の朝会が、当たりの兆しで新しい案件づくりを休むと決めたか（朝会の時点の判断を使う。自動実行の時点で兆しが消えていても、朝会の方針のまま）
// 印のない前の計画は、休む理由が当たりの兆しから始まるかで見る
// 宣伝も直しも予定にない兆しの案件がある日は、集中しきれていないので「広がる」までは休まない（12/4 に運営者が決めた。
// 兆しの案件の入口が分からず、計画が何もしなかった日に、「広がる」も作られずに1日が空いたため）
export function planPausedForHot(): boolean {
  const p = todayPlan();
  return !!p?.pause_new && hotPauseCoversSpread(p);
}
// 当たりの兆しで休む日が、「広がる」も休む日か（兆しがない・兆しの案件に宣伝も直しもない日は false）
export function hotPauseCoversSpread(p: PlanRow): boolean {
  const c = JSON.parse(p.content) as PlanContent;
  if (!(c.pause_hot ?? (c.pause_reason ?? "").startsWith("当たりの兆し（"))) return false;
  // 兆しの案件を残していない前の計画は、今までどおり「広がる」も休む
  return !c.hot_ids || hotFocused(c.hot_ids, planTasks(p.id));
}
// 兆しの案件のどれにも、宣伝か直しが取りやめずに予定に入っているか（1件でも何もしない案件があれば false。
// 12/4 は #64 に宣伝が1件あっても、いちばん跳ねた #78 には何もしなかった。12/4 に運営者が決めた）
export const hotFocused = (hotIds: readonly number[], tasks: Pick<TaskRow, "kind" | "project_id" | "status">[]) =>
  hotIds.length > 0 && hotIds.every((id) => tasks.some((t) => (t.kind === "promo" || t.kind === "improve") && t.status !== "cancelled" && t.project_id === id));

// 毎日の自動実行が、案件づくりの可否を決めた時点で使った休む理由と決まり（日報がこれを読む。PR #339 の ai-review の指摘）
// reason: 休む理由（null は休まない日として動いた）。spread_on_pause: 設定「休む日も『広がる』は作る」がオンだったか。hot: 当たりの兆しで集中する日として「広がる」も休んだか
// 朝の計画は作り直せる（中身が置き換わる）ので、計画ではなく設定の表に日付ごとに残す。日報を書く時点の設定や計画で書き換えないため
export type PauseRule = { reason: string | null; spread_on_pause: boolean; hot: boolean };
// passed: 休む判断で止まらずに先へ進んだ実行か。projects: その日に作った案件ごとの、作った実行で使った決まり
export type DayPauseRule = PauseRule & { passed: boolean; projects?: Record<string, PauseRule> };
const PAUSE_RULES_KEY = "pauseRules";
const PAUSE_RULES_KEEP = 14;
function pauseRules(): Record<string, DayPauseRule> {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(PAUSE_RULES_KEY) as { value: string } | undefined;
  try {
    return row ? (JSON.parse(row.value) as Record<string, DayPauseRule>) : {};
  } catch {
    return {};
  }
}
function savePauseRules(all: Record<string, DayPauseRule>) {
  const kept = Object.fromEntries(Object.entries(all).sort(([a], [b]) => b.localeCompare(a)).slice(0, PAUSE_RULES_KEEP));
  db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(PAUSE_RULES_KEY, JSON.stringify(kept));
}
// 同じ日の記録の強さ: 休まずに進んだ実行 > 休む日の決まりで進んだ実行 > 休む判断で止まった実行
// 弱い記録では上書きしない（作ったあとに設定や計画が変わって、あとの実行が止まっても、作ったときの決まりを残す。同じ強さなら、あとの記録で上書きする）
const pauseRank = (r: Pick<DayPauseRule, "passed" | "reason">) => (!r.passed ? 0 : r.reason === null ? 2 : 1);
// loop.ts の runDaily から呼ぶ（古い日付は14日分だけ残す）
export function recordPauseRule(rule: PauseRule & { passed: boolean }, day = jstNow().day) {
  const all = pauseRules();
  const prev = all[day];
  if (prev && pauseRank(rule) < pauseRank(prev)) return;
  all[day] = { reason: rule.reason, spread_on_pause: rule.spread_on_pause, hot: rule.hot, passed: rule.passed, ...(prev?.projects ? { projects: prev.projects } : {}) };
  savePauseRules(all);
}
// 案件を作った実行で使った決まりを、案件ごとに残す（日報は、その案件の作成時の決まりを渡す）
export function recordPauseProjects(ids: readonly number[], rule: PauseRule, day = jstNow().day) {
  if (!ids.length) return;
  const all = pauseRules();
  const prev: DayPauseRule = all[day] ?? { ...rule, passed: true };
  all[day] = { ...prev, projects: { ...prev.projects, ...Object.fromEntries(ids.map((id) => [String(id), rule])) } };
  savePauseRules(all);
}
export function pauseRuleFor(day: string): DayPauseRule | null {
  return pauseRules()[day] ?? null;
}

export function planPausesNew(): string | null {
  const p = todayPlan();
  if (!p?.pause_new) return null;
  return (JSON.parse(p.content) as PlanContent).pause_reason || "今ある案件の集客を優先";
}

// ---- 計画を作る ----

// 宣伝を集中する「上位3案件」から外す案件か（12/6 に運営者が決めた。訪問は多いのに使われていない #40 を、朝の計画が上位3案件として集中して宣伝していた）
// 判断と同じ決まり（loop.ts の rateVerdict）で、利用が0か、利用率が目標の半分未満と言える量の訪問があるときだけ外す。理由を返す（外さないなら null）
export const PROMO_TOP_BLOCKED = "宣伝の上位に入れない";
export function promoTopBlocked(kind: ProjectRow["kind"], visits: number, uses: number, s = getSettings()): string | null {
  const v = rateVerdict(visits, uses, targetRate(kind, s));
  const c = CONV[kind];
  if (v === "zero") return `訪問${visits}人で${c.noun}が0`;
  if (v === "low") return `${c.rate}が目標の半分未満`;
  return null;
}

type LivePj = ProjectRow & { v7: number; c7: number };

function liveProjects(): LivePj[] {
  const since = jstDay(new Date(Date.now() - 7 * 86_400_000));
  return (db().prepare("SELECT * FROM projects WHERE stage = 'live' AND demo = 0 AND public_slug IS NOT NULL ORDER BY id").all() as ProjectRow[]).map((p) => {
    const r = db().prepare("SELECT COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(signups), 0) AS c FROM metrics WHERE project_id = ? AND day >= ? AND source != 'simulated'").get(p.id, since) as { v: number; c: number };
    return { ...p, v7: r.v, c7: r.c };
  });
}

type Reacts = { reactions_at: string | null; likes: number | null; replies: number | null; reposts: number | null };
const reactText = (x: Reacts) => (x.reactions_at ? ` 反応: いいね${x.likes ?? 0} 返信${x.replies ?? 0} リポスト${x.reposts ?? 0}` : " 反応: まだ未集計");

// 場所ごとの、宣伝の投稿の数・1投稿あたりの訪問と成果・1成果あたりの費用（直近14日と、これまで）
// 費用を1訪問あたりだけで見ると、訪問は少ないが成果の多い場所（X）を避けてしまうので、成果あたりでも出す（運営者が決めた）
export function platformCostText(): string {
  const s = getSettings();
  const rows = (since: string | null) => db().prepare(`SELECT platform, COUNT(*) AS n, COALESCE(SUM(visits), 0) AS v, COALESCE(SUM(conversions), 0) AS c FROM sns_posts WHERE status = 'posted' AND author = 'ai'${since ? " AND posted_at >= datetime('now', ?)" : ""} GROUP BY platform`).all(...(since ? [since] : [])) as { platform: string; n: number; v: number; c: number }[];
  const line = (r: { platform: string; n: number; v: number; c: number }) => {
    const cost = (AUTO_PLATFORMS[r.platform as AutoPlatform]?.costUsd ?? 0) * r.n * s.usdJpy;
    const perConv = cost === 0 ? "無料" : r.c ? `1成果 約${Math.round(cost / r.c)}円` : `成果0で約${Math.round(cost)}円`;
    return `${AUTO_PLATFORMS[r.platform as AutoPlatform]?.label ?? r.platform} ${r.n}件・訪問${r.v}人（1投稿あたり${(r.v / r.n).toFixed(1)}人）・成果${r.c}人（1投稿あたり${(r.c / r.n).toFixed(2)}人）・${perConv}`;
  };
  const recent = rows("-14 days");
  const all = rows(null);
  if (!all.length) return "場所ごとの宣伝の投稿の成績: まだ投稿がない";
  return `場所ごとの宣伝の投稿の成績（成果 = 投稿のリンクから来て、登録・利用した人）:\n- 直近14日: ${recent.map(line).join(" / ") || "なし"}\n- これまで: ${all.map(line).join(" / ")}\n${BOT_VISIT_NOTE}`;
}

// 判定を待つ「広がる」の案件ごとの、判定の日時（UTC のミリ秒）。試しを始めるかの決まりと、朝会の材料に使う（提案箱 #105）
function spreadJudgeTimes(live: ProjectRow[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const p of live) {
    const at = spreadJudgeAtMs(p);
    if (at !== null) m.set(p.id, at);
  }
  return m;
}
const utcText = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
// 朝会の材料: 判定を待つ「広がる」の案件の、判定の日時と今の遊んだ人・シェアの数（判定の前に終わらない試しを始めないため）
export function spreadWaitText(live: ProjectRow[]): string {
  const s = getSettings();
  const times = spreadJudgeTimes(live);
  const lines = live.filter((p) => times.has(p.id)).map((p) => {
    const r = spreadResult(p);
    return `- #${p.id} ${p.title}: 判定 ${jstDateTime(utcText(times.get(p.id)!))}・今 遊んだ人${r.plays}人・シェア${r.shares}件`;
  });
  return `判定を待つ「広がる」の案件（判定の日時に、判定の起点からの${spreadHitLine(s, true)}なら当たり。届かなければ集客お休み。試しが開いている間は、試しの判定日時まで待つ）:\n${lines.join("\n") || "（なし）"}`;
}

function planMaterial(weather: DayWeather[] = [], due: TrialRow[] = [], hot: HotProject[] = [], startedAt = Date.now(), roaming: RoamingProject[] = []): string {
  const s = getSettings();
  const now = jstNow();
  const live = liveProjects();
  const platforms = s.autoPost ? autoPlatforms() : [];
  const h = headline();
  const ends = endReasons();
  const b = budgetState();
  const projectLines = live.map((p) => {
    const t = projectTotals(p.id);
    const posts = db().prepare("SELECT platform, COUNT(*) AS n, SUM(visits) AS v, MAX(posted_at) AS last FROM sns_posts WHERE project_id = ? AND status = 'posted' GROUP BY platform").all(p.id) as { platform: string; n: number; v: number; last: string }[];
    const pub = p.published_at ? Math.floor((Date.now() - Date.parse(p.published_at.replace(" ", "T") + "Z")) / 86_400_000) : null;
    // 直しを止める承認待ち（当たった芯の確認は除く。planImprove と同じ決まり。提案箱 #272）があれば、AI が直せない予定を立てないよう「できない」と書く
    const gate = improveApprovalWaiting(p.id) ? { reason: IMPROVE_APPROVAL_WAITING } : improveBlocked(p);
    const blocked = promoTopBlocked(p.kind, t.visits, t.signups, s);
    // 宣伝を公開したときだけにしているときは、新しい話を調べない（設定は上で読んだ s を使う。PR #529 の ai-review の指摘）
    const news = s.promoLaunchOnly ? null : promoNews(p.id);
    return `- #${p.id} ${p.title}（宣伝: ${news ? `してよい（${news.why}）` : s.promoLaunchOnly ? "しない（宣伝は公開したときだけ）" : "しない（新しい話がない）"}・${KIND_LABEL[p.kind]}${projectType(p) === "play" ? "・遊ぶツール" : ""}・対象: ${p.target}${pub !== null ? `・公開${pub}日目` : ""}・ページの自動改善: ${gate ? `できない（${gate.reason}）` : "できる"}）直近7日: 訪問${p.v7} ${CONV[p.kind].noun}${p.c7} / 累計: 訪問${t.visits} ${CONV[p.kind].noun}${t.signups}（${CONV[p.kind].rate}${(rateOf(t.visits, t.signups) * 100).toFixed(0)}%・目標${(targetRate(p.kind, s) * 100).toFixed(0)}%）${blocked ? `・${PROMO_TOP_BLOCKED}（${blocked}）` : ""}
  投稿: ${posts.map((x) => `${AUTO_PLATFORMS[x.platform as AutoPlatform]?.label ?? x.platform} ${x.n}件（そこからの訪問${x.v ?? 0}）`).join("・") || "まだなし"}${p.growth_focus ? `\n  集客の方針: ${p.growth_focus}` : ""}${funnelText(p) ? `\n  ${funnelText(p).replace(/\n/g, "\n  ")}` : ""}`;
  });
  const recentPosts = (db().prepare(
    `SELECT s.platform, s.angle, s.text, s.visits, s.conversions, s.posted_at, p.title, s.reactions_at, s.likes, s.replies, s.reposts FROM sns_posts s JOIN projects p ON p.id = s.project_id
     WHERE s.status = 'posted' AND s.author = 'ai' AND s.posted_at >= datetime('now', '-10 days') ORDER BY s.id DESC LIMIT 25`,
  ).all() as ({ platform: string; angle: string | null; text: string; visits: number; conversions: number; posted_at: string; title: string } & Reacts)[])
    .map((x) => `- ${jstDateTime(x.posted_at)} ${x.platform} ${x.title}「${x.angle ?? x.text.slice(0, 30)}」訪問${x.visits} 成果${x.conversions}${reactText(x)}`);
  const past = recentPlans(7).map((pl) => {
    const g = planProgress(pl);
    return `- ${pl.day}: ネック「${BOTTLENECK_LABEL[g.content.bottleneck]}」方針「${g.content.focus}」予定 ${g.done}/${g.total}件 済み${g.held ? `・改善したが承認待ちで未公開${g.held}` : ""}${g.failed ? `・失敗${g.failed}` : ""}${g.skipped ? `・見送り${g.skipped}` : ""}${pl.pause_new ? "・新しい案件は休み" : ""}
  目標: ${g.goals.map((x) => `${GOAL_LABEL[x.metric]} ${x.actual}/${x.target}`).join("・") || "なし"}${g.prediction ? ` / 予想（${modelInfo(pl.model_id).label}）: 訪問${g.prediction.visits}→実測${g.actual.visits}・登録/利用${g.prediction.conversions}→実測${g.actual.conversions}` : ""}${dayTopText(pl.day)}
  やったこと: ${g.tasks.map((t) => `${t.at_time} ${TASK_KIND_LABEL[t.kind]}${t.platform ? `(${t.platform})` : ""}${t.project_id ? ` #${t.project_id}` : ""}「${(t.angle ?? "").slice(0, 30)}」→${t.status}`).join(" / ") || "なし"}`;
  });
  const plains = (db().prepare("SELECT t.platform, t.angle, t.result, t.done_at, t.reactions_at, t.likes, t.replies, t.reposts FROM plan_tasks t WHERE t.kind = 'plain' AND t.status = 'done' ORDER BY t.id DESC LIMIT 10").all() as ({ platform: string; angle: string; result: string; done_at: string } & Reacts)[])
    .map((x) => `- ${jstDateTime(x.done_at)} ${x.platform}「${(x.result ?? x.angle).slice(0, 50)}」${reactText(x)}`);
  const days = Array.from({ length: 7 }, (_, i) => jstDay(new Date(Date.now() - (6 - i) * 86_400_000)));
  const daily = days.map((d) => { const a = dayActuals(d); return `${d.slice(5)} 訪問${a.visits} 成果${a.conversions}${dayTopText(d)}`; }).join(" / ");
  return [
    `今: ${now.day} ${now.hm}（日本時間。以下の日時もすべて日本時間）`,
    dayContextText(now.day, weather),
    `実験の累計: 案件${h.projects}件・公開${h.published}件・育てる段階${h.continued}件・撤退${h.killed}件 / 撤退の理由: ${ends.map((e) => `${e.label}${e.n}件`).join("・") || "まだなし"}`,
    `全案件の1日ごとの数字（直近7日）: ${daily}${(() => { const t = seriesDuePlanText(seriesDue(now.day)); return t ? `\n${t}` : ""; })()}`,
    channelDaysText(),
    outsideText(undefined, "朝の計画"),
    researchText(undefined, "朝の計画") || "調べたこと: まだない",
    `公開中の案件:\n${projectLines.join("\n") || "（なし）"}`,
    "宣伝の決まり: 宣伝の投稿は、上の「宣伝: してよい」の案件だけに入れる（新作を公開した日・大きめの更新を出した・人が急に増えた）。新しい話のない案件のくり返しの宣伝は予定に入れない（入れても見送る）",
    hotText(hot, roaming),
    `自動で投稿できる場所: ${platforms.map((p) => `${AUTO_PLATFORMS[p].label}（宣伝は${postAllowed(p, "promo") ? `1件 約${Math.round(AUTO_PLATFORMS[p].costUsd * s.usdJpy)}円` : p === "x" && xPlayPromoOn() ? `運営者が止めている。ただし遊ぶツール（ねらいが 広がる・また来てもらう）の案件に限り、直近7日で${X_PLAY_PROMO_PER_WEEK}件まで入れてよい（いま あと${xPlayPromoLeft()}件・1件 約${Math.round(AUTO_PLATFORMS[p].costUsd * s.usdJpy)}円）` : "運営者が止めている（予定に入れない）"}・普通の投稿は${postAllowed(p, "plain") ? `約${Math.round(AUTO_PLATFORMS[p].plainCostUsd * s.usdJpy)}円` : "運営者が止めている（予定に入れない）"}。直近24時間の投稿 ${safetyQuota(p).used}件・安全装置 ${s.postSafetyPerDay}件）`).join(" / ") || "なし（自動投稿がオフ、またはキーがない。投稿の予定は入れない）"}`,
    promoStopsText(),
    `投稿してよい時間: ${POST_START}〜${POST_END}時`,
    `今日の公開の予約（公開した直後に、各場所へ宣伝を1件ずつ自動で出す。この前後${PUBLISH_POST_GAP_MIN}分には投稿の予定を入れない）: ${scheduledPublishesOn(now.day).map((x) => x.label).join("、") || "なし"}${publishesMovedFrom(now.day).length ? `\n今日の予約だが、ほかの日に回る見込みの公開（今日の計画に入れない）: ${publishesMovedFrom(now.day).join("、")}` : ""}`,
    `「広がる」の在庫（初めての公開は毎日19時に1件。${spreadStockHours(s.dailyHour) ? `まだ公開していない作品が目安より少なければ、${spreadStockHours(s.dailyHour)}に「広がる」だけのアイデア出しで自動で足す` : "毎日の自動実行の時刻が14時以降なので、自動では足さない"}。計画で作る指示は要らない）: ${spreadStockLine()}`,
    `予算: 今月の残り 約${Math.max(0, Math.round(s.monthlyBudgetJpy - monthSpendUsd() * s.usdJpy))}円（月${s.monthlyBudgetJpy}円）・新しい案件1件 約${Math.round(b.perProject)}円・今日の予算のペースで作れる新しい案件 ${b.newToday}件`,
    `最近のAIの宣伝の投稿と、そこからの訪問・成果:\n${recentPosts.join("\n") || "（なし）"}`,
    `最近の普通の投稿（リンクがないので、訪問の数は分からない。反応は投稿の翌日と3日後に取り込む）:\n${plains.join("\n") || "（なし）"}`,
    `最近の計画と結果:\n${past.join("\n") || "（まだなし。今日が最初の計画）"}`,
    trialsText(due, startedAt), // 判定対象を選んだのと同じ時刻で、判定待ちの一覧を作る（PR #262 のレビューの指摘）
    spreadWaitText(live),
    `公開サイトの一覧から来た人（投稿のリンクとは別。累計）: ${(() => { const r = db().prepare("SELECT COALESCE(SUM(index_visits), 0) AS v, COALESCE(SUM(index_uses), 0) AS u FROM projects WHERE demo = 0").get() as { v: number; u: number }; return `訪問${r.v}人・登録/利用${r.u}人`; })()}`,
    postStatsText() || "効いた手の集計: まだ投稿がない",
    pairedPlayText(),
    platformCostText(),
    (() => { const c = trafficCapacity(); return `今の流入で育てられる案件の数: 直近7日の訪問は1日あたり約${c.perDay}人。判断の基準（ねらいの配分で重み付けして1件${c.visits}人。ねらいごとは ${aimJudgeLine(s)}）まで${c.days * 2}日で届けられるのは${c.projects}件くらい（公開中の案件がこれより多いと、1件あたりの訪問が薄まって、どれも判断できない。宣伝の投稿は、見込みのある少数の案件に集める）`; })(),
    `運営者からの提案（提案箱にあなたが入れたもの。返事待ち）:\n${(db().prepare("SELECT id, title, how FROM plan_requests WHERE source = 'human' AND status = 'open' ORDER BY id DESC LIMIT 10").all() as { id: number; title: string; how: string | null }[]).map((r) => `- 【${r.id}】${r.title}${r.how ? `: ${r.how}` : ""}`).join("\n") || "（なし）"}`,
    `提案箱（あなたたちAIからのお願い・定例会議の提案。直近30日）:\n${(db().prepare("SELECT * FROM plan_requests WHERE created_at >= datetime('now', '-30 days') ORDER BY id DESC").all() as RequestRow[]).map((r) => `- 「${r.title}」→ ${r.status === "open" ? "まだ返事なし" : r.status === "done" ? `やった${r.decided_at ? `（${jstDateTime(r.decided_at)}）` : ""}` : "見送り"}${r.note ? `・運営者のひとこと: ${r.note}` : ""}`).join("\n") || "（まだなし）"}`,
    doneEffectsText(),
    improveChecksText(null, 8) || "ページの直しの答え合わせ: まだない",
    waitsText(),
    decisionsText(),
    `教訓（${LESSON_USE_RULE}。変えた予定の lessons に書く。試しには書かない）:\n${(() => { const shown = activeLessons().slice(0, 10); markSeen("lesson", shown.map((l) => l.id), "朝の計画"); return shown.map(lessonLine).join("\n"); })() || "（まだなし）"}`,
    heldProjectsText(),
  ].join("\n\n") + viralHints("sns") + badPostsText();
}

// 朝の計画の材料: 集客お休みの案件（提案箱 #203。決まりで休ませたものも多いので「人が決めたもの」とは書かず、理由を添える）
const HOLD_REASON_SHOWN = 60; // 計画の材料に添えるお休みの理由の長さ
export function heldProjectsText(): string {
  const rows = db().prepare("SELECT id, title, hold_until, hold_reason FROM projects WHERE stage = 'hold' AND demo = 0 ORDER BY id").all() as { id: number; title: string; hold_until: string | null; hold_reason: string | null }[];
  const lines = rows.map((p) => {
    const why = sliceText((p.hold_reason ?? "").trim(), HOLD_REASON_SHOWN);
    return `- #${p.id} ${p.title}（${p.hold_until ? `${p.hold_until}に再開` : "再開日なし"}${why ? `・理由: ${why}` : ""}）`;
  });
  return `集客お休みの案件（宣伝も改善も予定に入れない。再開日がなければ、お休みから${UNDECIDED_HOLD_DAYS}日を目安にお休みの見直しが戻すか撤退かを決める。利用が0か利用率が目標の半分未満なら早めに撤退し、見直しの順番待ちで遅れることもある）:\n${lines.join("\n") || "（なし）"}`;
}
type PlanOut = PlanContent & {
  pause_new: boolean;
  post_mix?: unknown;
  idea_note: string;
  idea_aim?: { aim?: unknown; why?: unknown } | null;
  requests?: { title: string; how: string; why: string }[];
  voice?: string;
  replies?: { id: number; reply: string }[];
  voice_effects?: unknown;
  research?: { question?: unknown; why?: unknown; how?: unknown; project_id?: unknown } | null;
  trials?: unknown; // 試し（trials.ts の addTrials）
  trial_results?: unknown; // 判定日時が来た試しの結論（trials.ts の applyTrialResults）
  tasks: { time: string; kind: TaskKind; platform?: string; project_id?: number; type?: string; angle: string; reason: string; text_only_reason?: unknown; check?: unknown; lessons?: unknown }[];
};

const isPlanOut = (v: unknown): v is PlanOut =>
  isObj(v) && isStr(v.bottleneck) && isStr(v.focus) && Array.isArray(v.goals) && Array.isArray(v.tasks) &&
  v.tasks.every((t) => isObj(t) && isStr(t.time) && isStr(t.kind));

// AIを呼ぶ関数（テストでは仮の応答に差し替える）
type Ask = typeof callJson;

// 朝会に出る、担当（議長）以外の社員。キーがない会社と、担当と同じ会社は飛ばす
export function standupMembers(chair: string): string[] {
  const own = modelInfo(chair).provider;
  return PLAN_MODELS.filter((id) => modelInfo(id).provider !== own && hasKey(modelInfo(id).provider));
}

// 朝会の意見: 担当以外の社員が、同じ材料を見て、今いちばんのネックと今日やるべきことを短く言う
// 1社が失敗しても止めない。進み具合はライブ（オフィスの社員の吹き出し）にも流す
export async function collectOpinions(chair: string, material: string, opts: { ask?: Ask; live?: { key: string; title: string } } = {}): Promise<PlanOpinion[]> {
  const ask = opts.ask ?? callJson;
  const list = standupMembers(chair);
  const label = (id: string) => modelInfo(id).label;
  const step = (id: string, status: string) => { if (opts.live) liveStep(opts.live.key, opts.live.title, label(id), status); };
  list.forEach((m) => step(m, "意見を考えています"));
  const got = await Promise.allSettled(list.map((modelId) => ask<{ opinion: string }>({
    purpose: "朝会（意見）",
    modelId,
    system: `あなたは「AIが自動でプロダクトを作る実験」をしている会社の社員（AI）です。今は毎朝の朝会です。今日の計画は担当の${label(chair)}が書きます。担当が計画を書く前に、あなたの意見を短く伝えます。
- 今いちばんのネック（届かない・使われない・広まらない・作るペース など）と、その根拠の数字
- 今日やるべきこと（どの案件に・どの場所で・どう変えるか）
- 次のアイデア出しで優先するねらい（${AIM_KEYS.map((a) => AIMS[a].label).join("・")}のどれか。決めにくければ「なし」）と、その理由を数字から1文で（ねらいは担当が決める。担当1社だけで決めないよう、ほかの社員の見方も伝える。12/4 に運営者が決めた）
4〜6文で書く。担当と違う見方があれば、遠慮せずに書く。
守ること: 材料にある数字・出来事だけを根拠にする（件数が少ないときは「まだ偶然の可能性が高い」と書く）。体験談は作らない。スパムになる案は出さない（広告や有料のサービスは、運営者に頼むこととしてなら出してよい）。SNSのコメントや外の声の本文は引用せず、要点だけを書く。人やアカウントの名前は書かない
形式: {"opinion":"意見"}`,
    user: material,
    validate: (v): v is { opinion: string } => isObj(v) && isStr(v.opinion) && v.opinion.trim().length > 0,
  })));
  return list.flatMap((modelId, i) => {
    const r = got[i];
    if (r.status !== "fulfilled") {
      step(modelId, "意見を出せませんでした");
      logEvent(null, "system", "plan-opinion-error", `朝会で${label(modelId)}の意見を取れませんでした: ${(r.reason instanceof Error ? r.reason.message : String(r.reason)).slice(0, 200)}`);
      return [];
    }
    const text = maskHandles(r.value.opinion.trim()).slice(0, 800);
    if (opts.live) liveSay({ who: label(modelId), provider: modelInfo(modelId).provider, kind: "朝会で意見", text, batch: opts.live.key });
    step(modelId, "意見を出しました");
    return [{ modelId, text }];
  });
}

// 担当に渡す、ほかの社員の意見
export function opinionsText(opinions: PlanOpinion[]): string {
  if (!opinions.length) return "";
  return `\n\n朝会での、ほかの社員の意見（あなたが計画を書く前に出たもの。取り入れるかはあなたが決める。review に、どの意見を取り入れ、どれを取り入れなかったかと、その理由を一言ずつ書く。意見に書かれた優先するねらいと違う idea_aim を選ぶとき（null にするときも）は、その意見を取り入れなかった理由も review に書く）:\n${opinions.map((o) => `- ${modelInfo(o.modelId).label}: ${o.text.replace(/\n/g, " ")}`).join("\n")}`;
}

// 宣伝の予定のうち、いちばん遅い1件（文字だけの例外を確かめた予定は除く）を、眠っている作品の宣伝に替える。替えたら、その作品と時刻を返す
// verified: 文字だけの例外を確かめた予定か（保存するときと同じ判定。PR #453 の ai-review の指摘）
export function swapDormant(tasks: PlanOut["tasks"], verified: (t: PlanOut["tasks"][number]) => boolean = () => false): { id: number; time: string; platform: string } | null {
  // 宣伝を公開したときだけにしているときは、眠っている作品の枠も使わない（12/24 に運営者が決めた）
  if (promoLaunchOnly()) return null;
  const promos = tasks.filter((t) => t.kind === "promo" && t.platform && !verified(t)).sort((a, b) => b.time.localeCompare(a.time));
  const t = promos[0];
  if (!t) return null;
  const pick = dormantPick((id) => !tasks.some((x) => Number(x.project_id) === id) && postAllowed(t.platform!, "promo", id));
  if (!pick) return null;
  t.project_id = pick.id;
  t.type = "other";
  t.angle = `しばらく宣伝していなかった作品をもう一度届ける。前の投稿とは違う切り口にする${promoVideo(pick.id) ? "。遊ぶ様子の動画を付ける" : ""}`;
  t.reason = `${DORMANT_REASON}（週2回。お休み・撤退にした「広がる」の作品にも、たまに宣伝を出して、遅れて広がる機会を残す。12/16 に運営者が決めた）`;
  return { id: pick.id, time: t.time, platform: t.platform! };
}

export async function createPlan({ force = false, ask = callJson, weather = tokyoWeather }: { force?: boolean; ask?: Ask; weather?: (today: string) => Promise<DayWeather[]> } = {}): Promise<number> {
  const startedAt = Date.now();
  const s = getSettings();
  const now = jstNow();
  const existing = planFor(now.day);
  if (existing && !force) return existing.id;
  // 集計の前に、型がまだない投稿に型を付けておく（失敗しても計画は作る）
  await classifyUntyped(ask).catch((e) => logEvent(null, "system", "classify-error", `投稿の切り口の分類でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
  // 作り直すときは、同じAIに作り直させる（比べ合いを公平にするため）
  const model = existing && PLAN_MODELS.includes(existing.model_id) && hasKey(modelInfo(existing.model_id).provider) ? existing.model_id : planModelFor();
  // 朝会: 先にほかの社員の意見を聞き、担当はそれを読んでから計画を書く
  // 東京の天気（1日1回だけ読む。読めなければ省く）
  // 判定日時が来た試しを先に見る（下限に届かないものは保留して延ばし、残りは朝会のAIが結論を出す）
  // 判定日時は朝会を始めた時刻から決める（試しを入れるのはAIの呼び出しのあとなので、その時刻から決めると、判定の朝の朝会より数分後になるため。提案箱 #121）
  const due = settleDueTrials(startedAt);
  // 当たりの兆し（昨日、普段より跳ねた案件）。見つけたら、新しい案件づくりを休んでその案件に集中する
  const { hot, roaming } = hotScan();
  // 見つけた時点で記録する（朝会のAIが失敗しても、次のアイデア出しに派生の候補として渡るように。同じ日・同じ案件は1件だけ。PR #174 の ai-review の指摘）
  recordHot(hot, now.day);
  const material = planMaterial(await weather(now.day).catch(() => []), due, hot, startedAt, roaming);
  // 朝会が見た数字を、普通の投稿の予定に残す（投稿までに数字が変わっても、朝会のときの正しい数字を書いた投稿を止めないため。PR #197 の ai-review の指摘）
  const numbersAtPlan = `朝会が見た数字（${now.day} ${now.hm} の時点）:\n${plainNumbersText()}`;
  const standup = { key: `standup-${Date.now()}`, title: `${now.day.slice(5).replace("-", "/")}の朝会` };
  let opinions: PlanOpinion[] = [];
  let out: PlanOut;
  try {
    opinions = await collectOpinions(model, material, { ask, live: standup });
    liveStep(standup.key, standup.title, modelInfo(model).label, opinions.length ? `${opinions.length}社の意見を読んで、計画を書いています` : "計画を書いています");
    out = await ask<PlanOut>({
      purpose: "毎日の計画",
      modelId: model,
      system: `あなたは「AIが自動でプロダクトを作る実験」の運営責任者です。毎朝、公開中の全案件と最近の結果を振り返り、今いちばんのネックを1つ決めて、今日1日にやることを決めます。決めたことは、そのまま自動で実行されます。
ネック（bottleneck）は次から1つ: reach（届かない・訪問が少ない）/ use（訪問はあるが登録・利用されない）/ spread（使われるがシェアされない）/ pace（作るペースが合っていない）/ other
今日できること（tasks）:
- promo: ${promoLaunchOnly() ? "今は入れない（宣伝の投稿は、作品を公開したときの1件だけにしている。12/24 に運営者が決めた）。以下は、この決まりを外したときの説明: " : ""}公開中の案件の宣伝の投稿（リンク付き）。project_id・platform・angle（切り口）を決める。宣伝は、直近7日の利用（事前登録LPなら登録）が多い上位3案件に集中する（薄く広く投稿すると、どの案件も判断できる量に届かないため。利用が同じくらいなら訪問が多いほう）。訪問が多くても使われていない案件は、宣伝を増やしても成果にならないので、材料に「${PROMO_TOP_BLOCKED}」とある案件は上位3案件に入れない（ページかツールの直しを先にする）。それ以外の案件は週1件まで。ただし公開7日未満の案件は、まだ数字がないので例外として1〜2件出してよい。材料の「今日と明日がどんな日か」（曜日・祝日・天気）も宣伝する案件の選び方に使う: 雨・雪の日や土日・祝日など、家にいる人が多い日は、すでに公開している遊ぶツール（材料に「遊ぶツール」とある案件）の宣伝を優先する（新しく作るためではなく、今あるものの宣伝の選び方に使う。天気がない日は曜日・祝日だけで考える）。上位3案件は、反応が出ている場所を中心に、まだ試していない切り口を混ぜる。「すぐ使える文例・チェックリスト」（freebie）は、投稿の中で対象の人がそのまま使える文例・チェックリストを見せ、続きはツールやページで、とつなぐ切り口
- plain: 宣伝ではない普通の投稿（リンクなし。運営アカウント「Hitoride」の投稿）。platform と angle（話題）を決める。話題は次のどれか: 実験の記録（本物の数字）/ 作る裏側（実際にあった出来事）/ 案件の対象の人に役立つ小ネタ / そのまま使える文例・チェックリスト / 気軽な問いかけ
- promo と plain には、切り口の型（type）も付ける: ${Object.entries(ANGLE_TYPES).map(([k, v]) => `${k}（${v}）`).join(" / ")}
- improve: 集客中の案件のページ（ツールなら画面）を直す。project_id と angle（何をどう直すか、具体的に）を決める。1日1件まで。訪問がある程度あるのに登録・利用されない案件で、材料に「ページの自動改善: できる」とある案件だけ。結果が「held」（直したが承認待ちで未公開）の改善は、公開ページは変わっていないので、改善の効果として数字を読まない
- improve の ${checkRule("tool")}。LP の案件の metric は ${metricsFor("lp").map((k) => `${k}=${CHECK_METRICS[k].label}`).join(" / ")} から選ぶ。材料の各案件の「ページの自動改善: できない」に答え合わせ待ちとある案件は直さない
決めること:
- 投稿の回数・時刻・場所・宣伝と普通の投稿の割合は、あなたが決める。数に決まりはない。材料の「場所ごとの宣伝の投稿の成績」から、場所ごとに決める: 1投稿あたりの成果が高い場所は増やし、投稿を増やしても1投稿あたりの訪問・成果が落ちている場所（同じ人に何度も見せている・宣伝ばかりに見える）は減らす。無料でも成果が出ない場所に数を積んでも効かない。数字が少ない場所は、少しずつ試す。宣伝ばかりのアカウントに見えないよう、普通の投稿も混ぜる。同じ時刻に固めず、間をあける
- post_mix: 今日の場所ごとの投稿の数（宣伝・普通）と、その数にした理由を、場所ごとに1文で。tasks と同じ数にする（画面には、実際に予定に入った数と並べて出す）（例: "X 宣伝3（1投稿あたりの成果がいちばん高いので増やす）/ Threads 宣伝2・普通1（訪問は多いが成果が少ないので減らす）"）
- 時刻は今より後で、投稿は${POST_START}〜${POST_END}時の間（"HH:MM"）。使える場所（自動で投稿できる場所）以外には予定を入れない
- 材料の「今日の公開の予約」の前後${PUBLISH_POST_GAP_MIN}分には、投稿の予定を入れない（公開した直後の宣伝と重なるため。重なった予定は、公開の${PUBLISH_POST_GAP_MIN}分あとにずらすか、外す）
- 安全装置（場所ごとの1日の投稿数）を超える予定は入れない。安全装置は異常を止めるための値で、目標ではない
- 費用は、1訪問あたりではなく1成果あたりで比べる（お金のかかる場所でも、1成果あたりが安ければ増やしてよい）。今月の予算の残りは超えない
- pause_new: ネックが「届かない」なのに新しい案件を増やしても届かない案件が増えるだけ、のようなときは true にして、今日は新しい案件づくりを休む${s.spreadOnPause ? "（「広がる」の案件はほかと別の枠で数えるので、休む日も枠が空いていれば作られる。休むのは「広がる」以外。当たりの兆しがある日に、兆しの案件それぞれの宣伝か直し（promo・improve）を tasks に入れたときは、「広がる」も休む。どれか1件でも入れなければ「広がる」は作られる）" : ""}
- 当たりの兆し: 材料の「当たりの兆し」に案件があるときは、新しい案件づくりを休み（pause_new は自動で true になる）、その案件に集中する。集中するときは、兆しの案件それぞれの宣伝か直しを tasks に入れる（どれか1件でも入れない日は、集中しきれていないので${s.spreadOnPause ? "「広がる」の案件は作られる" : "休むだけになる"}）。宣伝は、跳ねた場所・切り口を残しつつ、別の切り口・場所も混ぜる（数はほかの投稿と同じく、成績と予算から決める。上の「上位3案件」の決まりより優先する）。ツールで「ページの自動改善: できる」なら、来た人が次も使いたくなる直し（機能を1つ足す・結果のあとに次の一手を出す・最初の画面を分かりやすくする）を improve で1件。同じ仕組みを別の対象者に向けた派生のアイデアは、次のアイデア出しに自動で渡すので、idea_note には書かなくてよい。数字が少ないので、review では「まだ偶然の可能性がある」ことも書く
- idea_note: 次のアイデア出しに伝えたい、今の課題（例: 最初の利用者に届けやすい場所がはっきりした案を優先する）。なければ空
- idea_aim: 次のアイデア出しで、どのねらいの案を優先して案件にするか（今のネックに効くもの）。aim は spread（広がる: 見た人が触ってシェアし、広げる）・useful（役に立つ: 困りごとの道具。検索などで来る）・return（また来てもらう）・demand（需要を確かめる: 事前登録LP）のどれか、why に理由（ネックと数字から）。選ぶと、次のアイデア出しでは各社がそのねらいの案だけを出し（実験枠の案を除く）、1件目はその中で点のいちばん高い案になる（2件目からも点の高い順）。選ばなければ、設定のねらいの配分で出して、全部点の高い順。例外として、spread を作れる回（spread に絞った日と、ねらいを選ばない日）は、2回に1回、挑戦枠（回ごとに空気を変えて頼む尖った案）を、他社1社が8点以上を付けたときに1件目にする。spread 以外に絞った日は、挑戦枠を頼まない。新しい案件を休む日・今ある案件に集中する日も決める（その日に運営者が手でアイデアを出すことがあり、そのときに使う。12/2 に運営者が決めた）。null は、どのねらいが今のネックに効くか決めにくいときだけ
- goals: 今日の目標の数字（visits = 全案件の訪問の合計、conversions = 登録・利用の合計）。直近の数字から、背伸びすれば届く値にする
- prediction: 目標とは別に、この計画を実行したら、今日の訪問と登録・利用は実際にいくつになると思うか（願望ではなく予想。目標と同じでなくてよい）と、その理由。最近の計画の「予想→実測」のずれを見て、楽観・悲観に偏っていたら直す
- review: 最近の計画の予定と目標が、実際どうだったか。効いた手・効かなかった手と、今日それをどう変えるか（最初の計画なら、今の状況のまとめ）。運営者に頼んだことをやってもらえた場合は、その前後で数字がどう変わったかも見る。材料の「昨日と一昨日の流入元」に、昨日の訪問が前の7日の平均の${SPIKE_RATIO}倍を超えた（または平均0件から増えた）とあるときは、「前の7日の流入元ごとの1日平均との差」を見て、どの流入元で増えたかを書く。訪問の件数（ページを開いた回数）と流入元の人数（同じ人を1人と数える）は別の数字。名前を挙げるのは、差がプラスの流入元だけで、名前と人数（昨日と平均）を書く（投稿のリンク以外で増えたなら、それがどこか）。差がプラスの流入元がないときは、人数の内訳からは訪問の件数がどこで増えたかを特定できない（同じ人が何度も開いた可能性がある）と書く。差が「比べられる流入元の記録がない」ときは、増えた流入元は特定できないと書く。どちらのときも、推測で名前を挙げない。朝会でほかの社員の意見が出ていれば、取り入れたもの・取り入れなかったものと理由も一言ずつ
- voice: 社員としてのひとこと（つぶやき程度、60文字以内）。感想・気づき・心配・ダメ出し・試したいことなど何でもよい。数字や出来事は材料にあるものだけを使い、体験談は作らない
- research: 今の判断に効くのに分からないことがあれば、Webの公開情報で調べてもらう問いを1件だけ（例: 「#35 が使われない原因が分からない。類似の無料ツールを調べ、すでに無料でできることと、#35 に足りないことを確かめる」）。{"question":"分からないこと","why":"分かるとどの判断が変わるか","how":"どう調べるか","project_id":案件の番号（全体についてなら null）}。調べなくても決められる日・Webでは分からないこと（自社の利用者の気持ちなど）・最近調べたことと同じ問いは null。結果は翌朝の材料に出典つきで入る
- voice_effects: 外の声（実際の人の反応）や調べたことを根拠に、今日の計画で何かを変えたときだけ。[{"voice_ids":[声の番号],"research_ids":[調べものの番号],"project_id":案件の番号,"change":"何をどう変えたか"}]。外の声はAIどうしの解釈より優先する
- trials: 何かを変えて効果を見るとき（切り口・見せ方・場所・ページの直し）は、試しとして、何時間分の数字で判定するか（judge_after_hours: 24〜168。今日の tasks の、同じ案件の投稿か直しが実際に済んだ時から数え、日に切り上げた日数分を数える。届かなければ試しは始まらない）と見る数字（metric: visits か conversions）と、判断に要る訪問の下限（min_visits: 5〜200）を決める。投稿から1日では訪問がほとんどないので、少ない数字で勝ち負けを決めないため。[{"project_id":番号,"question":"何を確かめるか","change":"何を変えるか（比べるものがあれば両方。例: 同じツールを静止画と短い動画で紹介する）","metric":"conversions","judge_after_hours":48,"min_visits":20,"focus":false,"branches":[{"if":"登録・利用が3以上","then":"同じ見せ方を別の題材でも試す"},{"if":"登録・利用が1〜2","then":"同じ見せ方をもう一度出して、数を増やしてから判断する"},{"if":"登録・利用が0","then":"次は最初の画面を見直す"}]}]。branches には、結果ごとの次の手を2〜3個、始める前に決めて書く（結果を見てから理由を付けないため。branches がない試しは入らない）。if は、判定のときに渡す数字（変えたことが届いてから数えた日の訪問・登録/利用）としきい値で書き、互いに重ならないようにする（同じ数字で2つに当たらない。全部の場合をおおう）。訪問が下限に届かないときは、決まりで保留になるので、branches に書かなくてよい。then は次にすること。同時に3件まで・今日始めるのは2件まで。判定日時を待っている試しの案件には重ねない。材料の「判定を待つ「広がる」の案件」で、判定の日時より後に試しの判定日時が来る案件には、試しを始めない（入らない）。変えることは、今日の tasks にも入れる（同じ案件の promo か improve が tasks にない試しは、何も変えないので入らない）。なければ空の配列
- 既存のツールの集客の実験（focus）: ネックが reach か use で、すでに登録・利用が出た公開中の案件があるときは、新しい案件を増やすより、その1件の紹介の仕方を変えて比べる試しを focus: true で作ってよい（そのときは pause_new も true にして、新しい案件づくりを休む）。訪問が少ない（reach）なら投稿の切り口・場所・見せ方を、訪問はあるが使われない（use）なら improve でツールの最初の画面を変える。比べる投稿は、場所と時間帯をそろえる
- trial_results: 材料の「判定日時が来た試し」それぞれの結論。[{"id":試しの番号,"verdict":"win|lose|unclear","branch":当たった条件の番号,"result":"数字を根拠にした理由（件数が少なければそう書く）"}]。branch は、試しを始めるときに決めた次の手（材料の「先に決めた次の手」）のうち、今の数字が当たる条件の番号（1始まり。どれにも当たらなければ 0 にして、result にわけを書く）。当たった条件の次の手は、今日の tasks か trials に入れる（入れないなら、そのわけを result に書く）。判定日時が来ていない試しには、結論を出さない。変えたことが宣伝の投稿の試しは、見る数字のうち投稿から来た分（材料の「この間の投稿の専用リンクから」）が0なら、全体の数字で条件に当たっても win にせず、そう result に書く
- replies: 運営者が提案箱に入れた提案（材料の「運営者からの提案」）それぞれへの返事。どう受け止め、今日の計画にどう反映したか（反映できないなら理由）を1〜2文で
- ${mediaPromoRule()}
- requests: あなた（AI）は自分ではできないが、運営者（人）がやると効きそうなことを0〜2件頼める。季節が合わず今は集客しても届かない案件があれば「#番号を○月まで集客お休みにしてほしい」と頼んでもよい（お休みにできるのは運営者だけ）。例: 対象の人が集まるコミュニティに参加して自分の言葉で紹介する / アカウントのプロフィールの文や固定の投稿を変える / 知り合いに見てもらって感想を聞く。有料のサービス・ツール・広告などの契約が効きそうなら、それも頼んでよい（決めるのは運営者。how に、月にいくらかかるか・何の数字がどう変わる見込みか・やめる条件を書く。料金や規約が確かでなければ「要確認」と書く）。title は短く、how は具体的な手順、why は数字の根拠。返事がまだのお願い・断られたお願いと同じものは出さない。なければ空の配列
守ること:
- 材料にある数字だけを使う。件数が少ないときは certainty を low にし、「まだ偶然の可能性が高い」と書く
- 判定日時が来ていない試しの案件は、少ない数字で勝ち負けを決めない。review では「判断保留（判定は◯日◯時）」と書く
- 効かなかった手を同じように繰り返さない。回数を増やすより、切り口・場所・時刻を変えることを先に試す
- 切り口どうしを比べるときは、場所と時間帯をそろえる（例: 同じ場所・同じ時間帯で、完成見本の切り口と共感の切り口を別の日に出す）。場所も時間帯も切り口も同時に変えると、どれが効いたか分からなくなる
- 「効いた手の集計」で訪問・反応が多い組み合わせ（場所・時間帯・切り口の型）を多めに使う。ただし件数が少ないうちは決めつけず、まだ試していない組み合わせも毎日少し混ぜる（1日の投稿の3割くらい）
- 宣伝先の配分（どの場所に、どの型の案件の宣伝を出すか）は、訪問の平均ではなく、「宣伝の投稿の成績（場所×案件の型）」の直近14日の利用数（事前登録LPなら登録数）と利用率で決める。直近14日で登録・利用が2件以上出た場所×型は、週の件数を決めずに増やしてよい（1成果あたりの費用と、増やしたあとの1投稿あたりの成果を見て決める。運営者が止めている場所は、材料に許しが書いてある分だけ）。件数が少ないので偶然の可能性も高く、決めつけない。材料に「自動の宣伝を止めている場所×案件の型」があれば、その組には観測の1件（直近7日で1件まで）より多く入れない（超えた予定は外れる）
- 返信・フォロー・いいねなど、他人への働きかけの予定は入れない
形式: {"bottleneck":"reach","evidence":"根拠の数字","certainty":"low|mid|high","review":"振り返り","focus":"今日の方針を1文で","goals":[{"metric":"visits","target":数,"why":"理由"}],"prediction":{"visits":数,"conversions":数,"why":"理由"},"post_mix":"場所ごとの投稿の数と理由","pause_new":false,"pause_reason":"休む理由（休まないなら空）","idea_note":"","idea_aim":{"aim":"spread","why":"理由"} または null,"requests":[{"title":"短い題","how":"具体的な手順","why":"根拠"}],"voice":"ひとこと","voice_effects":[],"research":{"question":"","why":"","how":"","project_id":null} または null,"replies":[{"id":提案の番号,"reply":"返事"}],"trials":[],"trial_results":[],"tasks":[{"time":"HH:MM","kind":"promo|plain|improve","platform":"x|threads|bluesky","project_id":番号,"type":"切り口の型","angle":"切り口・話題・直す内容","reason":"理由","text_only_reason":{"kind":"video_failed|video_cap","note":"遊ぶツールの X の宣伝を動画なしで出す理由（そのときだけ）"},"check":{"why":"予想","metric":"見る数字","min_visits":30,"days":7}（improve のときだけ）,"lessons":[{"id":教訓の番号,"change":"その教訓を見て、この予定をどう変えたか"}]（教訓を見て変えたときだけ）}]}`,
      user: material + opinionsText(opinions),
      validate: isPlanOut,
    });
  } finally {
    liveEnd(standup.key);
  }

  // 当たりの兆しがあれば、AIが休むと書かなくても、新しい案件づくりを休む（理由は当たりの兆しにする）
  if (hot.length) {
    out.pause_reason = out.pause_new && isStr(out.pause_reason) && out.pause_reason.trim() ? `${hotPauseReason(hot)}。${out.pause_reason.trim()}` : hotPauseReason(hot);
    out.pause_new = true;
  }

  // 決まりに合わない予定は落とす（時刻・場所・案件・安全装置・1日1件まで）
  const platforms = new Set<string>(s.autoPost ? autoPlatforms() : []);
  const liveList = liveProjects();
  const live = new Set(liveList.map((p) => p.id));
  const perPlatform = new Map<string, number>();
  let improves = 0;
  // X の宣伝を止めているときの、遊ぶツールに限った例外の残り（同じ計画に何件も入れて、週の上限を超えないように）
  const xPlayExempt = !postAllowed("x", "promo");
  let xPlayLeft = xPlayPromoLeft();
  const stops = promoStops();
  const observeLeft = new Map<string, number>();
  // 公開の予約の前後60分にある投稿の予定は、公開の60分あとにずらす（その日の投稿してよい時間を過ぎるなら外す。12/5 に運営者が決めた）
  const publishes = scheduledPublishesOn(now.day).map((x) => x.at);
  // 文字だけの例外を確かめた予定（表示用の reason とは別に、plan_tasks.text_only_reason に残す）
  const verifiedTextOnly = new Map<object, string>();
  // angle は、保存するときと同じ形（先頭300文字）に先にそろえる（動画の予定の数え方・文字だけの判定・保存で、同じ値を見るように。PR #429 のレビューの指摘）
  for (const t of out.tasks) t.angle = String(t.angle ?? "").slice(0, 300);
  for (const t of out.tasks) {
    if ((t.kind !== "promo" && t.kind !== "plain") || !isStr(t.time) || !/^\d{2}:\d{2}$/.test(t.time)) continue;
    // もう過ぎた時刻の予定は、ずらさない（下の決まりで外れる。ずらして残さないように。PR #316 の ai-review の指摘）
    if (t.time <= now.hm) continue;
    const r = shiftPostAroundPublishes(now.day, t.time, publishes);
    if (!r.moved) continue;
    t.reason = `${String(t.reason ?? "")}（公開の予約と重ならないよう、${t.time}から${r.hm ?? "今日の予定の外"}にずらした）`;
    t.time = r.hm ?? "";
  }
  // 予定に入れてよいか（時刻・場所・案件・文字だけの例外の種別など）。枠（改善の回数・X の例外の残り・安全装置・30件）はここでは取らない
  const allowed = (t: PlanOut["tasks"][number]): boolean => {
    if (!/^\d{2}:\d{2}$/.test(t.time) || t.time <= now.hm) return false;
    if (t.kind === "improve") {
      // 判断からの改善と同じ条件（承認モード・ツールの変更・改善の回数・予算など）に合わない案件は、予定に入れない
      const lp = liveProjects().find((x) => x.id === Number(t.project_id));
      return !!lp && !improveBlocked(lp);
    }
    if (t.kind !== "promo" && t.kind !== "plain") return false;
    const h = Number(t.time.slice(0, 2));
    if (h < POST_START || h >= POST_END || !t.platform || !platforms.has(t.platform)) return false;
    if (t.kind === "promo" && !live.has(Number(t.project_id))) return false;
    // 新しい話のない案件の宣伝は、予定に入れない（promoNews.ts）
    if (t.kind === "promo" && !promoNews(Number(t.project_id))) return false;
    if (!postAllowed(t.platform, t.kind, t.kind === "promo" ? Number(t.project_id) : null)) return false;
    // 利用0が続いて自動の宣伝を止めている場所×案件の型は、観測の1件まで（同じ計画に何件も入れないように。提案箱 #228）
    if (t.kind === "promo") {
      const pj = liveList.find((x) => x.id === Number(t.project_id));
      const type = pj ? projectType(pj) : null;
      if (type && stops.some((x) => x.platform === t.platform && x.type === type)) {
        const k = `${t.platform}:${type}`;
        const left = observeLeft.get(k) ?? promoObserveLeft(t.platform, type);
        if (left <= 0) return false;
        observeLeft.set(k, left - 1);
      }
    }
    // 遊ぶツールの X の宣伝を動画なしで出すときは、例外の種別が要り、その根拠を記録と数字で確かめる。確かめられなければ差し戻す（予定から外す。提案箱 #227）
    if (xPlayTextOnly(t)) {
      // 作る本数の上限（video_cap）は、ほかの予定の枠が決まってから下で確かめる（ここで外れる動画の予定を数えないように。PR #429 のレビューの指摘）
      const v = checkTextOnly(Number(t.project_id), t.text_only_reason, null);
      if (!v.ok) {
        rejectTextOnly(t, v.why);
        return false;
      }
      // 確かめた例外は、表示用の reason とは別に持つ（出したときの記録は、こちらだけを見る。runTask）
      verifiedTextOnly.set(t, v.value);
    }
    return true;
  };
  // 枠を取る（取れなければ予定に入れない）
  let keptCount = 0;
  const takeSlot = (t: PlanOut["tasks"][number]): boolean => {
    if (keptCount >= 30) return false;
    if (t.kind === "improve") {
      if (improves >= 1) return false;
      improves++;
      keptCount++;
      return true;
    }
    const platform = t.platform!;
    const exempt = t.kind === "promo" && platform === "x" && xPlayExempt;
    if (exempt && xPlayLeft <= 0) return false;
    const n = (perPlatform.get(platform) ?? 0) + 1;
    const q = safetyQuota(platform);
    if (q.used + n > q.cap) return false;
    if (exempt) xPlayLeft--;
    perPlatform.set(platform, n);
    keptCount++;
    return true;
  };
  // 上限（video_cap）の文字だけの例外は、まだ確かめ終わっていないので、ほかの予定（動画の予定を含む）に先に枠を渡す。
  // 先に並んだ例外が枠を取り、あとで例外も外れて、動画付きで出せた枠が空くのを防ぐ（PR #429 のレビューの指摘）
  const isCapException = (t: PlanOut["tasks"][number]) => parseTextOnly(verifiedTextOnly.get(t) ?? null)?.kind === "video_cap";
  const candidates = out.tasks.filter(allowed);
  const kept = new Set(candidates.filter((t) => !isCapException(t) && takeSlot(t)));
  // 上限の例外は、実際に予定に残った、その場で動画を作る予定の数（＋今日作った本数）で確かめる。届かなければ外し、届けば残りの枠に入れる
  const plannedVideos = [...kept].filter(isOnDemandVideo).length;
  for (const t of candidates) {
    if (!isCapException(t)) continue;
    const v = checkTextOnly(Number(t.project_id), t.text_only_reason, plannedVideos);
    if (!v.ok) {
      verifiedTextOnly.delete(t);
      rejectTextOnly(t, v.why);
      continue;
    }
    if (takeSlot(t)) kept.add(t);
  }
  const tasks = out.tasks.filter((t) => kept.has(t));
  // 眠っている作品の枠（週2回。dormant.ts。12/16 に運営者が決めた）: その日の宣伝の予定のうち、いちばん遅い1件を、眠っている作品の宣伝に替える
  const dormant = isDormantDay(now.day) ? swapDormant(tasks, (t) => verifiedTextOnly.has(t)) : null;

  const bottleneck = (Object.keys(BOTTLENECK_LABEL) as Bottleneck[]).includes(out.bottleneck) ? out.bottleneck : "other";
  const content: PlanContent = {
    bottleneck,
    evidence: String(out.evidence ?? "").slice(0, 600),
    certainty: ["low", "mid", "high"].includes(out.certainty) ? out.certainty : "low",
    review: String(out.review ?? "").slice(0, 1200),
    focus: String(out.focus ?? "").slice(0, 200),
    goals: out.goals.filter((g) => isObj(g) && (g.metric === "visits" || g.metric === "conversions") && Number(g.target) > 0)
      .slice(0, 2).map((g) => ({ metric: g.metric, target: Math.round(Number(g.target)), why: String(g.why ?? "").slice(0, 200) })),
    pause_reason: out.pause_new ? String(out.pause_reason ?? "").slice(0, 400) : "",
    pause_hot: hot.length > 0, // 新しい計画には、兆しがない日も印を残す（前の計画だけを、休む理由の書き出しで見分ける。PR #289 の ai-review の指摘）
    hot_ids: hot.map((h) => h.id),
    ...(isStr(out.post_mix) && out.post_mix.trim() ? { post_mix: out.post_mix.trim().slice(0, 400) } : {}),
    prediction: isObj(out.prediction) && Number.isFinite(Number(out.prediction.visits))
      ? { visits: Math.max(0, Math.round(Number(out.prediction.visits))), conversions: Math.max(0, Math.round(Number(out.prediction.conversions) || 0)), why: String(out.prediction.why ?? "").slice(0, 200) }
      : undefined,
    ...(opinions.length ? { opinions } : {}),
    ...(ideaAimOf(out.idea_aim) ? { idea_aim: ideaAimOf(out.idea_aim)! } : {}),
  };
  const conn = db();
  const id = conn.transaction(() => {
    if (existing) {
      // 作り直すとき: まだ実行していない予定は、取りやめにする
      conn.prepare("UPDATE plan_tasks SET status = 'cancelled', result = '計画を作り直したため取りやめ' WHERE plan_id = ? AND status = 'pending'").run(existing.id);
      conn.prepare("UPDATE daily_plans SET content = ?, pause_new = ?, idea_note = ?, model_id = ?, created_at = datetime('now') WHERE id = ?")
        .run(JSON.stringify(content), out.pause_new ? 1 : 0, out.idea_note?.trim().slice(0, 300) || null, model, existing.id);
      return existing.id;
    }
    return Number(conn.prepare("INSERT INTO daily_plans (day, model_id, content, pause_new, idea_note) VALUES (?, ?, ?, ?, ?)")
      .run(now.day, model, JSON.stringify(content), out.pause_new ? 1 : 0, out.idea_note?.trim().slice(0, 300) || null).lastInsertRowid);
  })();
  // 朝会に渡した教訓の番号だけを受け付ける（PR #211 の ai-review の指摘）
  const shownLessons = new Set(activeLessons().slice(0, 10).map((l) => l.id));
  const ins = conn.prepare("INSERT INTO plan_tasks (plan_id, at_time, kind, platform, project_id, angle, reason, angle_type, plain_facts, improve_check, lessons, text_only_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const t of tasks) {
    const type = t.kind === "improve" ? null : isAngleType(t.type) ? t.type : "other";
    ins.run(id, t.time, t.kind, t.kind === "improve" ? null : t.platform, t.kind === "plain" ? null : Number(t.project_id), t.angle, String(t.reason ?? "").slice(0, 300), type, t.kind === "plain" ? numbersAtPlan : null, t.kind === "improve" ? checkJson(t.check) : null, lessonsJson(t.lessons, shownLessons), verifiedTextOnly.get(t) ?? null);
  }
  if (dormant) logEvent(dormant.id, "system", "dormant-promo", `眠っている作品の枠（週2回）で、今日の${dormant.time}の宣伝（${AUTO_PLATFORMS[dormant.platform as AutoPlatform]?.label ?? dormant.platform}）を、この作品にしました（伸びたら集客に戻します）`);
  // 試し（判定日時と見る数字・下限）と、判定日時が来た試しの結論
  applyTrialResults(out.trial_results, due, model);
  const focusNeed = out.pause_new !== true ? null : bottleneck === "reach" ? "promo" : bottleneck === "use" ? "improve" : null;
  const trialsAdded = addTrials(id, out.trials, { live, model, tasks: tasks.map((t) => ({ kind: t.kind, project_id: t.kind === "plain" ? null : Number(t.project_id) })), focusNeed, spreadJudgeAt: spreadJudgeTimes(liveProjects()), now: startedAt });
  // お願い（返事がまだのものと同じ題は入れない）
  const reqs = (Array.isArray(out.requests) ? out.requests : []).filter((r) => isObj(r) && isStr(r.title)).slice(0, 2)
    .filter((r) => addProposal({ title: r.title, how: String(r.how ?? ""), why: String(r.why ?? ""), target: "human", source: "plan", proposer: model, scene: "朝会", planId: id }));
  if (isStr(out.voice)) addVoice({ modelId: model, scene: "朝会", text: out.voice });
  recordVoiceEffects(out.voice_effects, { scene: "朝会", modelId: model });
  // 調べもの（1件だけ）。画面を待たせないよう、裏で調べる
  const rq = out.research;
  if (rq && isStr(rq.question)) {
    const pid = Number(rq.project_id);
    const researchProject = Number.isFinite(pid) && pid > 0 ? pid : null;
    const rid = addResearch({ planId: id, projectId: researchProject, question: rq.question, why: isStr(rq.why) ? rq.why : "", how: isStr(rq.how) ? rq.how : "", askedBy: model });
    // 調べている間は「いまAIがやっていること」に出す（右下の表示・オフィス・マージ前の確認に出るように。調べるのは research.ts の Claude）
    // 案件についての調べものは、案件も渡す（オフィスとライブに案件名を出し、ライブから案件へ移れるように。PR #168 の ai-review の指摘）
    const researchTitle = researchProject ? db().prepare("SELECT title FROM projects WHERE id = ?").pluck().get(researchProject) as string | undefined : undefined;
    void withActivity({ key: `research-${rid}`, title: researchTitle ? `調べもの「${researchTitle}」` : "調べもの", models: ["claude-sonnet-5-5"], room: "meeting", doing: "調べもの", projectId: researchTitle ? researchProject : null }, () => runResearch(rid)).catch((e) => console.error("調べものに失敗しました", e));
  }
  for (const r of Array.isArray(out.replies) ? out.replies : []) {
    if (isObj(r) && isStr(r.reply)) conn.prepare("UPDATE plan_requests SET ai_reply = ? WHERE id = ? AND source = 'human'").run(`${modelInfo(model).label}（${now.day}の朝会）: ${r.reply.slice(0, 400)}`, Number(r.id));
  }
  // 前の日までの、実行されずに残った予定は見送りにする
  conn.prepare("UPDATE plan_tasks SET status = 'skipped', result = '時間内に実行できなかった' WHERE status = 'pending' AND plan_id IN (SELECT id FROM daily_plans WHERE day < ?)").run(now.day);
  logEvent(null, "ai", "plan", `今日の計画${existing ? "を作り直しました" : ""}: ネック「${BOTTLENECK_LABEL[bottleneck]}」${content.focus}（担当 ${modelInfo(model).label}${opinions.length ? `・意見 ${opinions.map((o) => modelInfo(o.modelId).label).join("・")}` : ""}・予定${tasks.length}件${trialsAdded ? `・試し${trialsAdded}件` : ""}${out.pause_new ? "・新しい案件は休み" : ""}${reqs.length ? `・あなたへのお願い${reqs.length}件` : ""}）`);
  // 朝会のあとに、点のない提案に仮の点を付ける（その日の最初の計画のときだけ。作り直しでは付け直さない。provisionalScore.ts）
  // 失敗しても計画は作ったままにする
  if (!existing) await scoreProvisional({ material, ask }).catch((e) => logEvent(null, "system", "provisional-score-error", `提案の仮の採点でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
  return id;
}

// 毎朝（毎日の自動実行の時刻以降）に1回だけ作る
export async function maybeCreatePlan() {
  const s = getSettings();
  if (!s.dailyPlan || s.killSwitch) return;
  if (jstNow().hour < Math.min(s.dailyHour, POST_START)) return;
  if (todayPlan()) return;
  // 失敗した直後は、1時間あけてから試す（5分ごとに失敗し続けないように）
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'plan-error' AND at >= datetime('now', '-1 hours')").get()) return;
  try {
    await createPlan();
  } catch (e) {
    logEvent(null, "system", "plan-error", `今日の計画を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
  }
}

// ---- 予定を実行する ----

// 普通の投稿の材料で、数字を照らすときの本物の材料にもなるもの（実験の累計・公開中の案件・直近7日の数字・宣伝の投稿の成績・最近の出来事。numberCheck.ts）
// 普通の投稿の材料のうち、時間で変わる数字（直近7日の日ごとの数字・昨日と一昨日の流入元・宣伝の投稿の成績）。基準の時刻は1回だけ取る（途中で日付をまたいでも、7日がずれないように。PR #197 の ai-review の指摘）
export function plainNumbersText(now = Date.now()): string {
  const days = Array.from({ length: 7 }, (_, i) => jstDay(new Date(now - (i + 1) * 86_400_000))).reverse();
  const daily = days.map((d) => { const a = dayActuals(d); return `${d.slice(5)} 訪問${a.visits}人・登録/利用${a.conversions}人${dayTopText(d)}`; }).join(" / ");
  return `直近7日の全案件の数字（日ごと）: ${daily}\n\n${plainChannelText(now)}\n\n${postStatsText() || "宣伝の投稿の成績: まだ投稿がない"}`;
}

// 朝会に渡している流入元の内訳（channelDaysText）と同じ数字。振り返りへの指示は除き、数字だけを入れる
// 朝会が話題に「Xの動画から来てくれた1179人のうち1115人」と書いても、材料にない数字として投稿を止めないため（提案箱 #285）
export function plainChannelText(now = Date.now()): string {
  const day = (back: number) => jstDay(new Date(now - back * 86_400_000));
  const compare = channelCompareLine(now);
  return `昨日と一昨日の流入元（全案件の合計。1日ごとに、その日に最初に来た元で1人と数える。利用・登録は、その日に来て同じ日に利用・登録した人）: 昨日（${day(1)}）: ${channelDayLine(day(1))} / 一昨日（${day(2)}）: ${channelDayLine(day(2))}${compare ? `\n昨日と、その前の7日の流入元ごとの1日平均との差: ${compare}` : ""}`;
}

// atPlan: 朝会が見た数字（plan_tasks.plain_facts）。今の数字と一緒に材料にする
export function plainFacts(atPlan: string | null = null): string {
  const h = headline();
  const live = liveProjects();
  const events = (db().prepare("SELECT at, message FROM events WHERE actor IN ('ai', 'system') AND kind NOT LIKE '%error%' AND at >= datetime('now', '-3 days') ORDER BY id DESC LIMIT 40").all() as { at: string; message: string }[])
    .map((e) => `- ${e.message.slice(0, 120)}`).join("\n");
  // 朝会が見ている数字（宣伝の投稿の成績・直近7日の日ごとの訪問と登録/利用）も材料に入れる。朝会が決めた話題（angle）にそれらの数字が入っていても、
  // 材料にない数字として投稿を止めないため（11/26 に、朝会の見立てにある場所ごとの数字を書いた実験の記録の投稿が止まった）
  const facts = `実験の累計: 案件${h.projects}件・公開${h.published}件・撤退${h.killed}件\n公開中の案件: ${live.map((p) => `${p.title}（対象: ${p.target}）`).join(" / ") || "なし"}\n\n${plainNumbersText()}${atPlan ? `\n\n${atPlan}` : ""}\n\n最近の出来事:\n${events || "（なし）"}`;
  return facts;
}

async function writePlain(platform: AutoPlatform, angle: string, atPlan: string | null = null): Promise<{ text: string; facts: string }> {
  const facts = plainFacts(atPlan);
  const past = (db().prepare("SELECT result FROM plan_tasks WHERE kind = 'plain' AND status = 'done' ORDER BY id DESC LIMIT 8").all() as { result: string }[]).map((x) => `- ${x.result}`).join("\n");
  const def = AUTO_PLATFORMS[platform];
  const out = await callJson<{ text: string }>({
    purpose: "普通の投稿",
    system: `あなたは、AIにプロダクト作りを任せる実験をしている運営アカウント「Hitoride」として、${def.label}に宣伝ではない普通の投稿を1件書きます。
守ること:
- ${def.plainHint}。URL・@で始まる他人のアカウント名は書かない。${def.plainTagMax > 0 ? `ハッシュタグは${def.plainTagMax}つまで（付けなくてもよい）。付けるなら、投稿の話題のタグ（例: #個人開発 #AI）にし、宣伝のタグや作った言葉は付けない` : "ハッシュタグは付けない"}。絵文字は控えめに
- 数字や出来事は、材料にある本物のものだけを使う。運営者の体験談・感想、架空の数字・実績・利用者の声を作らない
- 小ネタは断言しすぎず、医療・法律・お金の助言はしない
- 時事・政治・事件、他人や他社のサービスへの言及はしない
- 宣伝にしない（サービスへの誘導や「ぜひ使って」は書かない）。問いかけは、気軽に答えられるものにする
- 最近の普通の投稿と、同じ話題・同じ書き出しにしない
形式: {"text":"本文"}`,
    user: `今日の話題: ${angle}${badPostsText("plain")}\n\n${facts}\n\n最近の普通の投稿:\n${past || "（なし）"}`,
    validate: (v): v is { text: string } => isObj(v) && isStr(v.text),
  });
  return { text: limitTags(out.text.trim(), def.plainTagMax), facts };
}

function taskLessons(t: TaskRow, version: number | null) {
  let raw: unknown = null;
  try { raw = JSON.parse(t.lessons ?? "null"); } catch { raw = null; }
  if (!Array.isArray(raw)) return;
  const kind = t.kind === "improve" ? "improve" : t.kind === "promo" ? "promo" : "plain";
  if (kind === "improve" && !version) return;
  const allowed = new Set(raw.map((x) => Number((x as { id?: unknown }).id)).filter((n) => Number.isInteger(n)));
  recordLessonUses(raw, { allowed, scene: "朝会", modelId: null, projectId: t.project_id, kind, refId: kind === "improve" ? version : t.id });
}

// 動画の宣伝で、使える動画がないときに、その場で作る（12/6 に運営者が決めた。今までは運営者に「動画を作る」を頼んでいた）
// 1日に VIDEO_ON_DEMAND_PER_DAY 本まで（1本 約20円）。予算の自動運転が「節約」のときと、緊急停止のときは作らない
// 作り終えて確かめを通ったら、その時点でもう一度、自動投稿の決まり（オン・宣伝の許し・安全装置・予算）を見てから、Buffer で出す
// 作れなかった・確かめで問題が残った・出せなかったときは、運営者に頼む（askMediaPost）。夜中にできたときも、その場で出す（12/20 に運営者が決めた）
export const VIDEO_ON_DEMAND_PER_DAY = 1;
export function videoOnDemandToday(): number {
  return (db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'play-video-promo' AND date(at, '+9 hours') = ?").get(jstDay()) as { n: number }).n;
}
// 作り始めたら true。作らない（上限・ツールでない・作っている途中・節約・緊急停止）ときは false（呼ぶ側が運営者に頼む）
// 1日の上限は、作り始めた記録（play-video-promo）で数える。出せなかったときの記録は別の種類（play-video-promo-ask）にして数えない
// end: 出したか・出さなかったかが決まったときに1回呼ぶ（頼んだ予定の結果を付ける。runTask）。ほかは、テストで差し替える（動画を作る・Buffer で出す）
export type VideoForPromoDeps = { make?: (id: number) => Promise<number>; post?: typeof postVideoPromo; end?: (r: TaskResult) => void };
export function startVideoForPromo(projectId: number, angle: string, angleType: string | null, planId: number | null, deps: VideoForPromoDeps = {}): boolean {
  const make = deps.make ?? makePlayVideo;
  const post = deps.post ?? postVideoPromo;
  const s = getSettings();
  const p = db().prepare("SELECT kind FROM projects WHERE id = ?").get(projectId) as { kind: string } | undefined;
  if (p?.kind !== "tool" || s.killSwitch || videoOnDemandToday() >= VIDEO_ON_DEMAND_PER_DAY) return false;
  if (s.budgetAutopilot && autopilotLevel().level === "saving") return false;
  let run: Promise<number>;
  try {
    run = make(projectId);
  } catch {
    return false; // この案件の動画を、いま作っている（順番待ちを含む）
  }
  logEvent(projectId, "system", "play-video-promo", `動画の宣伝に使える動画がないので、遊ぶ様子の動画を作ります（確かめを通ったら、Buffer で動画付きで出します）: ${angle.slice(0, 120)}`);
  // 予定の記録に失敗しても、出した投稿を「出せなかった」と扱って運営者に頼み直さない
  const end = (r: TaskResult) => {
    try {
      deps.end?.(r);
    } catch (e) {
      logEvent(projectId, "system", "plan-task-error", `動画の宣伝の結果を、予定に付けられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  };
  const ask = (why: string) => {
    logEvent(projectId, "system", "play-video-promo-ask", `作った動画で宣伝を出せなかったため、運営者に頼みます: ${why}`.slice(0, 300));
    askMediaPost(projectId, "x", angle, planId);
    end({ status: "skipped", result: `動画付きで出せなかったので、運営者に頼みました（提案箱）: ${why}` });
  };
  void run.then(async () => {
    if (!promoVideo(projectId)) return ask("確かめで問題が残った");
    const now = getSettings();
    if (!now.autoPost || now.killSwitch || !postAllowed("x", "promo", projectId) || safetyQuota("x").used >= safetyQuota("x").cap || monthSpendUsd() * now.usdJpy >= now.monthlyBudgetJpy) {
      return ask("自動投稿の決まり（オン・宣伝の許し・安全装置・予算）に当たった");
    }
    const v = await post(projectId, { angle });
    if (!v) return ask("Buffer で出せなかった");
    // 出したあとの記録に失敗しても、出せなかったことにしない（出した投稿を、運営者にもう一度頼まないように。PR #359 の ai-review の指摘）
    try {
      if (angleType) db().prepare("UPDATE sns_posts SET angle_type = ? WHERE id = ?").run(angleType, v.id);
    } catch (e) {
      logEvent(projectId, "system", "plan-task-error", `動画の宣伝に、切り口の型を付けられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
    end({ status: "done", result: v.text, url: v.url });
  }).catch((e) => ask((e instanceof Error ? e.message : String(e)).slice(0, 200)));
  return true;
}

// 画像・動画の宣伝のお願いの手順。投稿文は、動画ごとにある「投稿文の案」（動画に合わせて書いた文）を「投稿の下書きにする」で専用リンク付きの下書きに入れて使う
// 「AIに下書きを作らせる」は自動の投稿と同じ指示で、動画に触れない文になるので使わない（12/6 に運営者が決めた。お願いの時点で AI は呼ばない）
export function mediaPostHow(projectId: number, title: string, angle: string): string {
  const page = `案件の画面（/projects/${projectId}「${title.slice(0, 30)}」）`;
  const tail = `切り口: ${angle.slice(0, 200)}（投稿文は、必要ならこの切り口に合わせて直す）`;
  // 画像だけを見せたい宣伝では、動画の手順も「動画を作る」も案内しない（PR #332 の ai-review の指摘）
  if (!wantsVideo(angle)) {
    return `画像だけの宣伝なので、公開中のツールを開いて画面を撮り（スクリーンショット）、その画像を付けて、${page}の「SNSで広める」から手で投稿し、投稿したら記録する（「AIに下書きを3つ作らせる」の文は画像に触れないので、必要なら画像に触れる一言を足す）。${tail}`.slice(0, 600);
  }
  const hasVideo = promoVideo(projectId) !== null; // 自動の宣伝と同じ選び方（作り直す前の動画は数えない）
  const first = hasVideo ? "" : "まだ使える動画がないので、先に「動画を作る」（約20円）。";
  return `${first}${page}の「遊ぶ様子の動画」で、動画を保存し、その動画の「投稿の下書きにする」で、動画に合わせた投稿文を専用リンク付きで下書きに入れる。下の「SNSで広める」でその下書きを動画と一緒に手で投稿し、投稿したら記録する（「AIに下書きを3つ作らせる」は、動画に触れない文になるので使わない）。${tail}`.slice(0, 600);
}

// X で動画を見せたい宣伝を、Buffer で自動で出せるか（runTask と計画の指示で同じ判定を使う。提案箱 #185）
// Buffer のキーがあり、自動投稿がオンで、X の宣伝が許されていて、安全装置と月の予算に当たらないとき
// 案件を決めずに見る（計画の指示）ときは、X の宣伝を止めていても、遊ぶツールの例外の枠が残っていれば出せるとみなす
export function xVideoAutoOn(projectId?: number | null): boolean {
  const s = getSettings();
  const allowed = projectId ? postAllowed("x", "promo", projectId) : postAllowed("x", "promo") || (xPlayPromoOn() && xPlayPromoLeft() > 0);
  return bufferConfigured() && s.autoPost && allowed
    && safetyQuota("x").used < safetyQuota("x").cap && monthSpendUsd() * s.usdJpy < s.monthlyBudgetJpy;
}

// 計画の指示の、画像・動画の宣伝の決まり。X の動画の宣伝を自動で出せる日は、そう書く（出せない日は、文だけと書く）
export function mediaPromoRule(): string {
  if (!xVideoAutoOn()) return "自動の投稿は文だけで、画像・動画は付けられない。画像・動画（遊ぶ様子の実画面の動画など）を見せたい宣伝は、tasks に入れても自動では出さず、運営者への頼み（提案箱）に回る。文だけで伝わる切り口を tasks に入れ、画像・動画は本当に効くときだけ使う";
  // X の宣伝を止めていて、遊ぶツールの例外の枠だけで出せる日は、対象の案件を書く（対象外の案件を選ぶと、実行時に運営者への頼みに回るため。PR #352 のレビューの指摘）
  const target = postAllowed("x", "promo") ? "公開中のツールの案件"
    : `公開中のツールのうち、遊ぶツール（ねらいが 広がる・また来てもらう）の案件だけ。X の宣伝は運営者が止めていて、例外の枠（直近7日で${X_PLAY_PROMO_PER_WEEK}件まで・いま あと${xPlayPromoLeft()}件）で出すため、それ以外の案件の動画の宣伝は運営者への頼み（提案箱）に回る`;
  // すぐ出せる動画がある案件を書く（12/9 の計画は、「作るのは1日1本まで」を「出すのも1本まで」と読み違え、動画のある #90 を文だけにした）
  const ready = (db().prepare("SELECT id, title, aim FROM projects WHERE stage = 'live' AND demo = 0 AND kind = 'tool' ORDER BY id").all() as { id: number; title: string; aim: string | null }[])
    .filter((p) => (postAllowed("x", "promo") || postAllowed("x", "promo", p.id)) && promoVideo(p.id) !== null);
  const readyText = ready.length
    ? `いま、すぐ出せる動画がある案件: ${ready.map((p) => `#${p.id}（${p.title.slice(0, 20)}）`).join("・")}。この案件の動画の宣伝は、動画を作る本数の上限に数えない（X の宣伝の投稿の枠は、ふだんどおり数える）。それ以外の案件は、動画を作ってから出すので1日${VIDEO_ON_DEMAND_PER_DAY}件まで`
    : `いま、すぐ出せる動画がある案件はない（どの案件も、動画を作ってから出すので1日${VIDEO_ON_DEMAND_PER_DAY}件まで）`;
  return `X で遊ぶ様子の動画を見せる宣伝（${target}・platform が x・angle に「動画」と書く）は、自動で動画付きで出せる: 確かめを通った動画があれば Buffer で動画付きで出し、なければその場で作ってから出す（作るのは1日${VIDEO_ON_DEMAND_PER_DAY}本まで・1本 約20円。上限を超えた・作れなかったときは運営者への頼み（提案箱）に回る）。${readyText}。画像だけを見せたい宣伝と、X 以外の場所で画像・動画を見せたい宣伝は、自動では出せず、tasks に入れても運営者への頼み（提案箱）に回る。それ以外の自動の投稿は文だけ。${XPLAY_VIDEO_DEFAULT_RULE}`;
}

// 遊ぶツールの X の宣伝は、動画付きを既定にする（提案箱 #227。動画付きは文字だけの約2倍の訪問だったが、文字だけが半分を占めていた）
// 文字だけで出すときは、tasks の text_only_reason に例外の種別（kind）と理由（note）を書く。種別の根拠を確かめられなければ予定から外す（createPlan）
export const TEXT_ONLY_KINDS = { video_failed: "動画を作る・確かめるのに失敗した", video_cap: "今日の動画を作る本数の上限を超える" } as const;
export type TextOnlyKind = keyof typeof TEXT_ONLY_KINDS;
export type TextOnly = { kind: TextOnlyKind; note: string };
// 例外の種別か（継承したプロパティ名などを通さないよう、2つの値とだけ比べる。PR #429 のレビューの指摘）
export const isTextOnlyKind = (v: unknown): v is TextOnlyKind => v === "video_failed" || v === "video_cap";
// 例外の理由（note）: 前後の空白を除いて空でない文字列だけ
const textOnlyNote = (v: unknown): string | null => (isStr(v) && v.trim() ? v.trim().slice(0, 150) : null);
// 予定が、その場で動画を作って出す X の宣伝か（すぐ出せる動画がない案件で、angle に「動画」と書いたもの）
function isOnDemandVideo(t: { kind: string; platform?: string; project_id?: number; angle?: unknown }): boolean {
  return t.kind === "promo" && t.platform === "x" && wantsVideo(String(t.angle ?? "")) && !promoVideo(Number(t.project_id));
}
function rejectTextOnly(t: { project_id?: number; angle?: unknown }, why: string) {
  logEvent(Number(t.project_id), "system", "plan-text-only-rejected", `遊ぶツールの X の宣伝を、動画なしで出す根拠を確かめられないため、予定から外しました（動画付きが既定。${why}）: ${String(t.angle ?? "").slice(0, 100)}`.slice(0, 300));
}
// 動画を作る・確かめるのに失敗した記録を、何日前まで見るか
const TEXT_ONLY_FAIL_DAYS = 7;
// 案件の記録に、この日数のうちに動画を作る・確かめる・動画の宣伝で出すのに失敗した記録があるか（出す時間の外で残しただけの記録は数えない）
function videoFailedRecently(projectId: number): boolean {
  return !!db().prepare(`SELECT 1 FROM events WHERE project_id = ? AND at >= datetime('now', ?) AND (kind = 'play-video-error'
    OR (kind = 'play-video-promo-ask' AND message NOT LIKE '動画はできましたが%') OR (kind = 'play-video' AND message LIKE '%確かめで残った問題%')) LIMIT 1`)
    .get(projectId, `-${TEXT_ONLY_FAIL_DAYS} days`);
}
// 文字だけの例外を確かめる。plannedVideos: この計画で、その場で動画を作る予定の数（null なら、上限の数はまだ確かめない）
export function checkTextOnly(projectId: number, raw: unknown, plannedVideos: number | null): { ok: true; value: string } | { ok: false; why: string } {
  const r = isObj(raw) ? (raw as { kind?: unknown; note?: unknown }) : null;
  const kind = r && isTextOnlyKind(r.kind) ? r.kind : null;
  if (!kind) return { ok: false, why: "例外の種別がない" };
  const note = textOnlyNote(r!.note);
  if (!note) return { ok: false, why: "例外の理由（note）がない" };
  // すぐ出せる動画があるなら、作る必要も上限もないので、文字だけにする理由にならない
  if (promoVideo(projectId)) return { ok: false, why: "すぐ出せる動画がある" };
  if (kind === "video_failed" && !videoFailedRecently(projectId)) return { ok: false, why: `直近${TEXT_ONLY_FAIL_DAYS}日の案件の記録に、動画を作る・確かめるのに失敗した記録がない` };
  if (kind === "video_cap" && plannedVideos !== null) {
    const made = videoOnDemandToday();
    if (made + plannedVideos < VIDEO_ON_DEMAND_PER_DAY) return { ok: false, why: `今日作った動画 ${made}本・この計画で作る予定 ${plannedVideos}本で、上限（${VIDEO_ON_DEMAND_PER_DAY}本）に届いていない` };
  }
  return { ok: true, value: JSON.stringify({ kind, note } satisfies TextOnly) };
}
export function parseTextOnly(v: string | null): TextOnly | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as unknown;
    if (!isObj(o) || !isTextOnlyKind(o.kind)) return null;
    const note = textOnlyNote(o.note);
    return note ? { kind: o.kind, note } : null;
  } catch {
    return null;
  }
}
export const XPLAY_VIDEO_DEFAULT_RULE = "遊ぶツールの案件を X で宣伝するときは、動画付きを既定にする: すぐ出せる動画がある案件は必ず angle に「動画」と書き、ない案件も angle に「動画」と書いて、作ってから出す。文字だけで出してよいのは、その案件の動画を作る・確かめるのに失敗したとき（直近7日の案件の記録にある。kind は video_failed）と、今日の動画を作る本数の上限を超えるとき（すぐ出せる動画がなく、今日作った本数とこの計画で作る予定の本数で上限に届く。kind は video_cap）だけ。そのときは text_only_reason に kind と理由（note）を書く（kind がない・記録や数字で確かめられない予定は外す）";

// 遊ぶツールの X の宣伝を、文字だけで出す予定か（画像・動画を見せたい宣伝は、ここでは数えない。自動で動画付きにできる日だけ。できない日は文字だけが当たり前なので、理由を求めない）
export function xPlayTextOnly(t: { kind: string; platform?: string; project_id?: number; angle?: unknown }): boolean {
  if (t.kind !== "promo" || t.platform !== "x" || !t.project_id) return false;
  const p = db().prepare("SELECT kind, aim FROM projects WHERE id = ?").get(Number(t.project_id)) as Pick<ProjectRow, "kind" | "aim"> | undefined;
  if (!p || projectType(p) !== "play") return false;
  return !wantsMedia(String(t.angle ?? "")) && xVideoAutoOn(Number(t.project_id));
}

// 画像・動画を付けた宣伝を、運営者に頼む（提案箱。案件の画面の「遊ぶ様子の動画」から落として、手で投稿してもらう）
export function askMediaPost(projectId: number, platform: AutoPlatform, angle: string, planId: number | null = null): number | null {
  const title = (db().prepare("SELECT title FROM projects WHERE id = ?").get(projectId) as { title: string } | undefined)?.title ?? "";
  return addProposal({
    title: `#${projectId} の宣伝を、画像・動画を付けて${AUTO_PLATFORMS[platform]?.label ?? platform}に出す`,
    how: mediaPostHow(projectId, title, angle),
    why: "朝会が、画像・動画を見せたい宣伝として予定に入れた。自動で出せるのは X の動画の宣伝（Buffer で動画付き）だけで、画像だけの宣伝・X 以外の場所・自動で出せなかった動画の宣伝は、運営者の手で出す（12/4・12/6 に運営者が決めた）",
    target: "human", source: "plan", proposer: null, scene: "朝会", planId, projectId,
  });
}

// 予定の結果。running は、動画を作っている途中（出したか・出さなかったかが決まったら、completeTask で付ける）
export type TaskResult = { status: TaskStatus; result: string; url?: string; version?: number };
export async function runTask(t: TaskRow): Promise<TaskResult> {
  const s = getSettings();
  // 計画を立てたあとで人が保留にした案件には、宣伝も改善もしない
  // ただし、眠っている作品の枠で替えた宣伝は、お休みの作品に出すためのものなので見送らない（提案箱 #246。前は必ず見送り、替える前の宣伝も1件消えていた）
  // 例外は宣伝の予定だけ（改善などの予定は、理由の文にかかわらず今までどおり見送る。PR #472 の ai-review の指摘）
  const dormantPromo = t.kind === "promo" && !!t.reason?.startsWith(DORMANT_REASON);
  if (t.project_id && !dormantPromo && (db().prepare("SELECT stage FROM projects WHERE id = ?").get(t.project_id) as { stage: string } | undefined)?.stage === "hold") {
    return { status: "skipped", result: "人が保留にした案件のため見送り" };
  }
  // 朝に予定に入れたあとで、新しい話が古くなった（公開から24時間を過ぎた など）宣伝は、出す時刻に見送る（promoNews.ts）
  // 眠っている作品の枠の宣伝は、お休みの作品に出すためのものなので止めない（dormant.ts）
  // 宣伝を公開したときだけにしているときは、眠っている作品の枠の宣伝も含めて見送る（12/24 に運営者が決めた）
  if (t.kind === "promo" && promoLaunchOnly()) return { status: "skipped", result: LAUNCH_ONLY };
  if (t.kind === "promo" && t.project_id && !dormantPromo && !promoNews(t.project_id)) return { status: "skipped", result: NO_NEWS };
  if (t.kind === "improve") {
    if (!t.project_id) return { status: "skipped", result: "案件が決まっていない" };
    // 公開した・承認待ちにした・条件に合わず直さなかった、を分けて残す（翌朝のAIが「直した結果」と読み違えないように）
    // 朝会が決めた答え合わせ（予想・変える所・見る数字・いつ判断するか）も渡す（improveCheck.ts）
    let check: unknown = null;
    try { check = t.improve_check ? JSON.parse(t.improve_check) : null; } catch { check = null; }
    const r = await planImprove(t.project_id, t.angle ?? "", check, t.id);
    return r.kind === "published" ? { status: "done", result: `ページを直して公開しました: ${r.detail}`, version: r.version }
      : r.kind === "held" ? { status: "held", result: r.detail }
      : { status: "skipped", result: `直しませんでした（${r.detail}）` };
  }
  const platform = t.platform as AutoPlatform;
  // 画像・動画を見せたい宣伝は、自動では出さず、運営者に頼む（自動の投稿は文だけで、画像・動画は付けられない。12/6 に運営者が決めた）
  // お願いは AI を呼ばず、手で出すので、自動投稿のオン・オフ・場所のキー・投稿の安全装置・月の予算の上限より先に回す（どれに当たっていても運営者に届くように。PR #329 の ai-review の指摘）
  if (t.kind === "promo" && t.project_id && wantsMedia(t.angle ?? "")) {
    // X で動画を見せたい宣伝は、確かめを通った動画があり、Buffer で出せて、ふだんの自動投稿の決まり（オン・宣伝の許し・安全装置・予算）に当たらなければ、自動で出す（12/6 に運営者が決めた）
    // 出せなかったときは、今までどおり運営者に頼む
    if (platform === "x" && wantsVideo(t.angle ?? "") && xVideoAutoOn(t.project_id)) {
      // 使える動画がなければ、その場で作り、確かめを通ったら出す（1日の上限まで。12/6 に運営者が決めた）
      if (!promoVideo(t.project_id)) {
        const started = startVideoForPromo(t.project_id, t.angle ?? "", t.angle_type ?? null, t.plan_id, { end: (r) => completeTask(t, r) });
        // 作っている間は「実行中」のままにする（前は「見送り」にしていて、#90 は投稿したのに、計画では見送り、試しは「届かなかった」で閉じていた。12/8 に運営者が見つけた）
        if (started) return { status: "running", result: "使える動画がないので、動画を作っています（約20円）。確かめを通ったら、Buffer で動画付きで出します" };
      } else {
        const v = await postVideoPromo(t.project_id, { angle: t.angle ?? undefined });
        if (v) {
          if (t.angle_type) db().prepare("UPDATE sns_posts SET angle_type = ? WHERE id = ?").run(t.angle_type, v.id);
          return { status: "done", result: v.text, url: v.url };
        }
      }
    }
    const asked = askMediaPost(t.project_id, platform, t.angle ?? "", t.plan_id);
    return { status: "skipped", result: `画像・動画を見せたい宣伝なので、自動では出さず運営者に頼みました（提案箱${asked ? "" : "。同じお願いがすでにあります"}）` };
  }
  if (!s.autoPost) return { status: "skipped", result: "自動投稿がオフのため見送り" };
  if (!AUTO_PLATFORMS[platform]?.configured()) return { status: "skipped", result: "この場所のキーがないため見送り" };
  if (!postAllowed(platform, t.kind === "promo" ? "promo" : "plain", t.kind === "promo" ? t.project_id : null)) return { status: "skipped", result: `設定で、この場所の${t.kind === "promo" ? "宣伝" : "普通"}の投稿を止めているため見送り` };
  const quota = safetyQuota(platform);
  if (quota.used >= quota.cap) {
    logEvent(null, "system", "plan-cap", `${AUTO_PLATFORMS[platform].label}の投稿が安全装置（直近24時間で${quota.cap}件）に届いたため、予定を見送りました`);
    return { status: "skipped", result: `安全装置（直近24時間で${quota.cap}件）に届いたため見送り` };
  }
  if (monthSpendUsd() * s.usdJpy >= s.monthlyBudgetJpy) return { status: "skipped", result: "今月の予算の上限に達したため見送り" };
  if (t.kind === "promo") {
    if (!t.project_id) return { status: "skipped", result: "案件が決まっていない" };
    const posted = await postPromo(t.project_id, platform, t.angle ?? "");
    if (!posted) return { status: "skipped", result: "下書きを使えなかったため見送り（長すぎた・材料にない数字が入っていた・画像や動画が付いているように書いた、のどれか。理由は案件の記録にある）" };
    // 効いた手の集計のため、投稿にも切り口の型を付ける
    // 行の番号で探す（URL が返らなかった投稿は専用リンクが返るので、URL では見つからない。提案箱 #172）
    if (t.angle_type) db().prepare("UPDATE sns_posts SET angle_type = ? WHERE id = ?").run(t.angle_type, posted.id);
    // 朝会で確かめた文字だけの例外がある予定で、実際に X へ文字だけで出たときだけ、その理由を案件の記録に残す（提案箱 #227）
    const only = parseTextOnly(t.text_only_reason);
    const sp = only ? db().prepare("SELECT platform, status, media FROM sns_posts WHERE id = ?").get(posted.id) as { platform: string; status: string; media: string | null } | undefined : undefined;
    if (only && sp?.platform === "x" && sp.status === "posted" && sp.media === "none") {
      logEvent(t.project_id, "ai", "x-text-only", `遊ぶツールの X の宣伝を、文字だけで出しました。理由: ${TEXT_ONLY_KINDS[only.kind]}${only.note ? `（${only.note}）` : ""}${posted.url ? ` ${posted.url}` : ""}`.slice(0, 300));
    }
    const text = (db().prepare("SELECT text FROM sns_posts WHERE id = ?").get(posted.id) as { text: string } | undefined)?.text ?? "";
    return { status: "done", result: text, url: posted.url };
  }
  // 普通の投稿
  const def = AUTO_PLATFORMS[platform];
  const written = await writePlain(platform, t.angle ?? "", t.plain_facts);
  let text = written.text;
  if (/https?:\/\/|(^|\s)@\w/.test(text)) return { status: "skipped", result: `URLやアカウント名が入ったため見送り: ${text.slice(0, 60)}` };
  // 材料にない、実績に見える数字（○人・○件・○% など）が入ったら出さない（numberCheck.ts。ハルシネーション対策）
  const badNumbers = unsupportedNumbers(text, written.facts);
  if (badNumbers.length) return { status: "skipped", result: `材料にない数字（${badNumbers.join("・")}）が入ったため見送り: ${text.slice(0, 60)}` };
  if (!def.plainFits(text)) text = [...text].slice(0, 120).join("");
  if (!def.plainFits(text)) return { status: "skipped", result: "長すぎたため見送り" };
  const record = (cost: number, error: string | null) =>
    db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (NULL, ?, ?, 0, 0, ?, ?)").run(`${def.label}への普通の投稿`, `${platform}-api`, cost, error);
  try {
    const posted = await def.postPlain(text);
    record(posted.costUsd ?? def.plainCostUsd, null);
    if (posted.note) logEvent(null, "system", "sns-post", posted.note.slice(0, 300));
    logEvent(null, "ai", "sns-post", `${def.label}に普通の投稿: ${text.slice(0, 60)}…${posted.url ? ` ${posted.url}` : ""}`);
    return { status: "done", result: text, ...(posted.url ? { url: posted.url } : {}) };
  } catch (e) {
    record(0, (e instanceof Error ? e.message : String(e)).slice(0, 300));
    throw e;
  }
}

// 5分ごとの見回りから呼ぶ。時刻が来た予定を、1回に1件だけ実行する（投稿が固まらないように）
export async function runPlanTasks(earlierPubs: ExpectedPublish[] = []): Promise<void> {
  // 公開できたのに完了の処理が残った、ルーティンの直しの予定を先に済ませる（DBだけの処理なので、計画や緊急停止の設定に関わらず）
  retryRoutineImproves();
  const s = getSettings();
  if (!s.dailyPlan || s.killSwitch) return;
  const now = jstNow();
  const plan = planFor(now.day);
  if (!plan) return;
  // 投稿の時間を過ぎた予定は見送り
  db().prepare(`UPDATE plan_tasks SET status = 'skipped', result = '投稿してよい時間（${POST_END}時まで）を過ぎた', done_at = datetime('now') WHERE plan_id = ? AND status = 'pending' AND kind != 'improve' AND ? >= ?`)
    .run(plan.id, now.hm, `${POST_END}:00`);
  // 実行中にサーバーが止まった予定は、失敗にする
  db().prepare("UPDATE plan_tasks SET status = 'failed', result = '実行中にサーバーが止まった', done_at = datetime('now') WHERE status = 'running' AND done_at < datetime('now', '-30 minutes')").run();
  const t = db().prepare("SELECT * FROM plan_tasks WHERE plan_id = ? AND status = 'pending' AND at_time <= ? ORDER BY at_time, id LIMIT 1").get(plan.id, now.hm) as TaskRow | undefined;
  if (!t) return;
  // 計画のあとに入った公開の予約と重なる投稿は、実行せずにずらすか見送る（ずらした予定は、その時刻の見回りで実行する）
  if (reshiftBeforeRun(t, now.day, now.hm, earlierPubs)) return;
  // 実行中に次の見回りで二重に実行しないよう、先に印を付ける
  db().prepare("UPDATE plan_tasks SET status = 'running', done_at = datetime('now') WHERE id = ? AND status = 'pending'").run(t.id);
  let r: TaskResult;
  try {
    r = await runTask(t);
  } catch (e) {
    r = { status: "failed", result: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
  // 動画を作っている途中なら、途中だと分かる文だけを残す（先に結果が付いていたら、上書きしない）
  if (r.status === "running") {
    db().prepare("UPDATE plan_tasks SET result = ? WHERE id = ? AND status = 'running'").run(r.result.slice(0, 600), t.id);
    return;
  }
  completeTask(t, r);
}

// 予定の結果を付け、教訓の使い方・試し・経過に残す（その場で終わる予定と、動画を作ってから出す予定の両方で使う）
export function completeTask(t: TaskRow, r: TaskResult) {
  db().prepare("UPDATE plan_tasks SET status = ?, result = ?, result_url = ?, done_at = datetime('now') WHERE id = ?").run(r.status, r.result.slice(0, 600), r.url ?? null, t.id);
  // 教訓を見て変えた予定は、実際に行えたときだけ使い方を残す（ページの直しは公開した版、投稿はこの予定を、変えた先として番号で残す。lessons.ts）
  if (r.status === "done" && t.lessons) taskLessons(t, r.version ?? null);
  // 宣伝の投稿・直しが終わったら（済み・見送り・失敗・承認待ちのどれでも）、それを待っていた試しを見る（trials.ts）
  // 届いていれば時計を動かし、ほかに待っている予定がなく届かずに終わっていれば閉じる（PR #275 の ai-review の指摘）
  if (t.kind === "promo" || t.kind === "improve") startTrials();
  const label = `${t.at_time} ${TASK_KIND_LABEL[t.kind]}${t.platform ? `（${AUTO_PLATFORMS[t.platform as AutoPlatform]?.label ?? t.platform}）` : ""}`;
  logEvent(t.project_id, r.status === "failed" ? "system" : "ai", r.status === "failed" ? "plan-task-error" : "plan-task",
    `今日の計画の予定「${label}」: ${r.status === "done" ? "済み" : r.status === "held" ? `承認待ち・未公開（${r.result.slice(0, 120)}）` : r.status === "failed" ? `失敗（${r.result.slice(0, 120)}）` : `見送り（${r.result.slice(0, 120)}）`}`);
}

// ルーティンに頼んだ朝の計画の直しが、人の承認なしで差し替えられて公開されたときに呼ぶ（loop.ts の prepareLp。提案箱 #184）
// 承認待ち（held）のままだと、/plan と翌朝の材料が「未公開」と読み、直しを待っていた試しも「届かなかった」で閉じていた
// 予定を「済み」にし、教訓を見て変えた予定なら使い方を残し、それを待っていた試しを数え始める
// 先に、公開した版の番号を開発待ち（plan_task_id）に残す。完了の処理が途中で失敗しても、見回り（retryRoutineImproves）がその版でやり直せるように（PR #353 のレビューの指摘）
// 番号は最初の1回だけ残す（済みの予定にもう一度呼ばれて、予定の結果と違う版に書き換わらないように。同じく PR #353 のレビューの指摘）
export function finishRoutineImprove(taskId: number, version: number) {
  db().prepare("UPDATE approvals SET payload = json_set(payload, '$.published_version', ?) WHERE kind = 'dev' AND json_valid(payload) AND json_extract(payload, '$.plan_task_id') = ? AND json_extract(payload, '$.published_version') IS NULL").run(version, taskId);
  completeRoutineImprove(taskId, version);
}

// 予定・教訓・試しの更新を1つのトランザクションで行う（途中で失敗したら全部戻し、予定は承認待ちのまま残るので、同じ版でやり直せる）
function completeRoutineImprove(taskId: number, version: number) {
  const done = db().transaction(() => {
    const t = db().prepare("SELECT * FROM plan_tasks WHERE id = ? AND kind = 'improve' AND status = 'held'").get(taskId) as TaskRow | undefined;
    if (!t) return null;
    db().prepare("UPDATE plan_tasks SET status = 'done', result = ?, done_at = datetime('now') WHERE id = ? AND status = 'held'").run(`第${version}版に直して公開した（ルーティン）`, t.id);
    if (t.lessons) taskLessons(t, version);
    startTrials();
    return t;
  })();
  if (done) logEvent(done.project_id, "ai", "plan-task", `今日の計画の予定「${done.at_time} ${TASK_KIND_LABEL[done.kind]}」: 済み（ルーティンが直した第${version}版を公開した）`);
}

// 人の承認に回ったルーティンの直しが、承認されて公開されたら、人の承認なしで差し替えたときと同じように、答え合わせを始めて予定を「済み」にする
// （みんなの記録などを使うツールは、コードを直すと必ず人の承認に回る。前は承認されても予定が承認待ちのまま残り、答え合わせも始まらなかった。#90。12/11 に運営者が直すと決めた）
// 見るのは、予定が承認待ち（held）のまま残っている直しだけ（人の承認なしで公開された直しを、あとの版の承認で、もう一度公開したことにしない）
// 直しを頼んだ開発待ちのあと、その案件に出た公開の承認・開発待ちを順に見て、直しの続き（修正の指示が出た公開の承認・入れ終わった開発待ち・設計を直した開発待ち）を飛ばした、最初の1件で決める
// - 公開の承認で、その版が公開中になっている: 公開した。答え合わせは、承認した時刻から数える
// - 返事を待っている: 待つ（その後ろで別の版が承認されても、この予定の結果にしない。PR #387 の ai-review の指摘）
// - 公開か開発待ちの却下: 取りやめた。予定は承認待ちのまま（あとで別の直しが公開されても、この予定の結果にしない）
function finishApprovedImproves() {
  const devs = db().prepare(`SELECT a.id AS id, a.project_id AS project_id, a.payload AS payload FROM approvals a JOIN plan_tasks k ON json_valid(a.payload) AND k.id = json_extract(a.payload, '$.plan_task_id')
    WHERE a.kind = 'dev' AND a.status = 'approved' AND k.kind = 'improve' AND k.status = 'held' AND k.project_id = a.project_id
    AND json_extract(a.payload, '$.improve.plan') IS NOT NULL AND json_extract(a.payload, '$.published_version') IS NULL`).all() as { id: number; project_id: number; payload: string }[];
  for (const a of devs) {
    const first = db().prepare(`SELECT kind, status, lp_version, decided_at FROM approvals WHERE project_id = ? AND id > ? AND kind IN ('publish', 'dev')
      AND NOT (kind = 'publish' AND status = 'revised') AND NOT (kind = 'dev' AND status IN ('approved', 'revised')) ORDER BY id LIMIT 1`).get(a.project_id, a.id) as { kind: string; status: string; lp_version: number | null; decided_at: string | null } | undefined;
    if (first?.kind !== "publish" || first.status !== "approved" || !first.lp_version || !first.decided_at) continue;
    const version = first.lp_version;
    const live = (db().prepare("SELECT public_version FROM projects WHERE id = ?").get(a.project_id) as { public_version: number | null } | undefined)?.public_version;
    const { improve, plan_task_id: taskId } = JSON.parse(a.payload) as { improve: { plan: ImproveCheck }; plan_task_id: number };
    if (live !== version || improve.plan.before === version) continue;
    try {
      // 公開した版の番号と答え合わせは一緒に残す（番号が残れば2回目は通らない。予定の更新に失敗しても、下の見回りがその番号でやり直す）
      db().transaction(() => {
        db().prepare("UPDATE approvals SET payload = json_set(payload, '$.published_version', ?) WHERE id = ?").run(version, a.id);
        saveCheck(a.project_id, version, { ...improve.plan, at: new Date(fromDbTime(first.decided_at!)).toISOString() });
      })();
    } catch (e) {
      logEvent(a.project_id, "system", "plan-task-error", `承認された直し（予定 ${taskId}・第${version}版）の答え合わせを始める処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
    }
  }
}

// 5分ごとの見回りから呼ぶ: 公開できたのに承認待ちのまま残った予定を、公開した版の番号で「済み」にする
// （完了の処理が失敗したとき〔PR #353 のレビューの指摘〕と、人が承認して公開したとき）
export function retryRoutineImproves() {
  finishApprovedImproves();
  const rows = db().prepare(`SELECT k.id AS id, json_extract(a.payload, '$.published_version') AS version FROM plan_tasks k JOIN approvals a ON a.kind = 'dev' AND a.project_id = k.project_id
    AND json_valid(a.payload) AND json_extract(a.payload, '$.plan_task_id') = k.id AND json_extract(a.payload, '$.published_version') IS NOT NULL
    WHERE k.kind = 'improve' AND k.status = 'held'`).all() as { id: number; version: number }[];
  for (const r of rows) {
    try {
      completeRoutineImprove(r.id, Number(r.version));
    } catch (e) {
      logEvent(null, "system", "plan-task-error", `ルーティンの直しの完了の処理（予定 ${r.id}・第${r.version}版）のやり直しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
    }
  }
}

// 人が予定を取りやめる
export function cancelTask(id: number) {
  const t = db().prepare("SELECT * FROM plan_tasks WHERE id = ?").get(id) as TaskRow | undefined;
  if (!t || t.status !== "pending") throw new Error("まだ実行していない予定だけ取りやめられます");
  db().prepare("UPDATE plan_tasks SET status = 'cancelled', result = 'あなたが取りやめ', done_at = datetime('now') WHERE id = ?").run(id);
  logEvent(t.project_id, "human", "plan-task", `今日の計画の予定「${t.at_time} ${TASK_KIND_LABEL[t.kind]}」を取りやめました`);
}

export function certaintyLabel(c: PlanContent["certainty"]): string {
  return CERTAINTY_LABEL[c];
}
