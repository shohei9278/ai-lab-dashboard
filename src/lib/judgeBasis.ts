import type { ProjectRow, Settings } from "./db";
import { AIMS, AIM_KEYS, aimWeightsOf, isAim, type Aim } from "./aims";

// 判断に入る基準（訪問の人数と、訪問が少なくても判断する日数）
// - 訪問の人数は、目標の率から決める（12/5 に運営者が決めた。ねらいごとに人数を設定していたが、本番では公開した43件のうち訪問30人に届いたのが2件だけで、
//   判断はほぼ日数で入り、撤退もほとんど人に回っていたため。同じ訪問20人でも、ツール（目標30%）なら判断できるが、LP（目標3%）では判断できない）
//   目標どおりなら JUDGE_EXPECTED_USES 人が使う（登録する）訪問の人数にする。ツール（30%）なら20人、LP（3%）なら200人
// - 人が増えたら、基準も自動で上げる（12/5 に運営者が決めた。人が増えたときに、人が気づいて数を変えるのでは忘れるため）
//   1件あたりの最近の1日の訪問（judgeTrafficPerDay。昨日までの7日間。スケジューラが書く）の JUDGE_TRAFFIC_DAYS 日分が上の人数より多ければ、それを基準にする
//   上限は、目標どおりなら JUDGE_EXPECTED_USES_MAX 人が使う訪問（ツールなら100人、LP なら1000人）。人が少ない今は、上の人数のまま
// - 日数は、ねらいごとに運営者が設定の画面で決める（11/26 に運営者が決めた）。0 は「一括の値（judgeAfterDays）を使う」
// - 案件ごとの調整は日数だけで、アイデアを案件にするときだけ（公開の前）。ねらいの基準の半分〜1.5倍の範囲で、理由と一緒に残す。数字が出てからは変えない
//   （伸びていない案件の判断を、あとから先に延ばせないように）。前に調整した訪問の人数（judge_visits）は使わない
// - 基準の見直しは、週の定例会議でAIが提案箱に出し、運営者が設定の画面で変える（AIは設定を書き換えない）

// 「広がる」の当たりの線の文（12/17 に運営者が決めた。シェアは作品の種類で付きやすさが違うので、シェアの線を 0 にすると、遊んだ人だけで見る）
// ijo: 「以上」を付けて、か の後ろに「、」を入れる書き方（判断の材料の文）
export const spreadHitLine = (s: Pick<Settings, "spreadHitPlays" | "spreadHitShares">, ijo = false): string =>
  ijo ? `遊んだ人${s.spreadHitPlays}人以上${s.spreadHitShares > 0 ? `か、シェア${s.spreadHitShares}件以上` : ""}` : `遊んだ人${s.spreadHitPlays}人${s.spreadHitShares > 0 ? `かシェア${s.spreadHitShares}件` : ""}`;
// 訪問と利用率でも当たりにするか。シェアの線を 0 にしたときは、遊んだ人だけで見るので、利用率では当たりにしない
// （当たらなかったときに、利用率が目標の半分以上なら AI の判断に回すのは変えない）
export const spreadRateHits = (s: Pick<Settings, "spreadHitShares">): boolean => s.spreadHitShares > 0;
// 利用率で当たりにするときだけ付ける「か、訪問N人以上で利用率X%以上」
export const spreadRateHitText = (s: Pick<Settings, "spreadHitShares" | "spreadMinVisits">, rateLabel: string, targetPct: number): string =>
  spreadRateHits(s) ? `か、訪問${s.spreadMinVisits}人以上で${rateLabel}${targetPct}%以上` : "";

export const AIM_JUDGE_KEYS = {
  spread: { days: "judgeDaysSpread" },
  useful: { days: "judgeDaysUseful" },
  return: { days: "judgeDaysReturn" },
  demand: { days: "judgeDaysDemand" },
} as const satisfies Record<Aim, { days: keyof Settings }>;

export const ADJUST_RANGE = { min: 0.5, max: 1.5 };

// 判断に入る訪問を決める、目標どおりなら使う（登録する）人の数（loop.ts の利用率の決まりの「低い」と同じ線）
export const JUDGE_EXPECTED_USES = 6;
// 人が増えたときに基準を上げる上限（目標どおりなら使う人の数）と、何日分の流入を基準にするか
export const JUDGE_EXPECTED_USES_MAX = 30;
export const JUDGE_TRAFFIC_DAYS = 3;

type RateSettings = Pick<Settings, "targetUseRate" | "targetSignupRate"> & Partial<Pick<Settings, "judgeTrafficPerDay">>;
type JudgeSettings = Pick<Settings, "judgeAfterDays" | "targetUseRate" | "targetSignupRate" | (typeof AIM_JUDGE_KEYS)[Aim]["days"]> & Partial<Pick<Settings, "judgeTrafficPerDay">>;

// 形ごとの目標の率（loop.ts の targetRate と同じ）
const rateFor = (kind: string, s: Pick<Settings, "targetUseRate" | "targetSignupRate">) => (kind === "tool" ? s.targetUseRate : s.targetSignupRate);
// 目標どおりなら uses 人が使う訪問（小数の誤差で1人増えないよう丸めてから切り上げる）
function visitsForUses(kind: string, s: Pick<Settings, "targetUseRate" | "targetSignupRate">, uses: number): number {
  const r = rateFor(kind, s);
  if (!(r > 0)) return uses * 100;
  return Math.max(1, Math.ceil(Number((uses / r).toFixed(6))));
}
// 判断に入る訪問の下限（目標どおりなら JUDGE_EXPECTED_USES 人が使う訪問。流入で上げない。集客できる数の見積もりに使う）
export const judgeVisitsFloor = (kind: string, s: Pick<Settings, "targetUseRate" | "targetSignupRate">) => visitsForUses(kind, s, JUDGE_EXPECTED_USES);
// 判断に入る訪問（下限と、1件あたりの最近の1日の訪問の JUDGE_TRAFFIC_DAYS 日分の、多いほう。上限は JUDGE_EXPECTED_USES_MAX 人分）
export function judgeVisitsFor(kind: string, s: RateSettings): number {
  const floor = judgeVisitsFloor(kind, s);
  const cap = Math.max(floor, visitsForUses(kind, s, JUDGE_EXPECTED_USES_MAX));
  const traffic = Math.round((Number(s.judgeTrafficPerDay) || 0) * JUDGE_TRAFFIC_DAYS);
  return Math.min(cap, Math.max(floor, traffic));
}
// ねらいの形（「需要を確かめる」は LP、ほかはツール。ねらいごとの基準の表示と、集客できる数の見積もりに使う）
export const aimKind = (aim: Aim) => (aim === "demand" ? "lp" : "tool");

// ねらいのない古い案件は、ツールなら「役に立つ」、LP なら「需要を確かめる」の基準を使う
export function judgeAim(p: Pick<ProjectRow, "aim" | "kind">): Aim {
  if (isAim(p.aim)) return p.aim;
  return p.kind === "tool" ? "useful" : "demand";
}

// ねらいの基準（訪問は目標の率から。日数は、ねらいごとの値がなければ一括の値）
export function aimBasis(aim: Aim, s: JudgeSettings): { visits: number; days: number; own: boolean } {
  const d = Number(s[AIM_JUDGE_KEYS[aim].days]) || 0;
  return { visits: judgeVisitsFor(aimKind(aim), s), days: d > 0 ? d : s.judgeAfterDays, own: d > 0 };
}

export type JudgeBasis = { aim: Aim; visits: number; days: number; base: { visits: number; days: number }; adjusted: boolean; reason: string | null };

// その案件の判断の基準（訪問は、その案件の形の目標の率から。日数は、公開の前に決めた案件ごとの調整があれば、それを使う）
export function judgeBasis(p: Pick<ProjectRow, "aim" | "kind" | "judge_days" | "judge_reason">, s: JudgeSettings): JudgeBasis {
  const aim = judgeAim(p);
  const base = aimBasis(aim, s);
  const visits = judgeVisitsFor(p.kind, s);
  const days = p.judge_days && p.judge_days > 0 ? p.judge_days : base.days;
  // 調整したかは、案件の値が残っているかで決める（あとでねらいの基準と同じ値になっても、案件の値が効いていると分かるように。PR #209 の ai-review の指摘）
  const own = (p.judge_days ?? 0) > 0;
  return { aim, visits, days, base: { visits: base.visits, days: base.days }, adjusted: own, reason: own ? (p.judge_reason ?? null) : null };
}

// アイデアを案件にするときの、AIの案件ごとの調整（日数だけ。ねらいの基準の半分〜1.5倍。範囲の外は端に寄せる。理由がなければ調整しない）
// 訪問の人数は目標の率から決めるので、AI が書いてきても使わない（12/5 に運営者が決めた）
export function parseJudgeAdjust(raw: unknown, base: { days: number }): { days: number; reason: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const reason = typeof o.why === "string" ? o.why.trim().slice(0, 200) : "";
  if (!reason) return null;
  // 本物の数のときだけ調整する（true・文字・配列などは、その項目の調整なし）。基準と同じになった項目も、調整なし（null）として残さない
  // （片方だけ調整した案件で、もう片方はねらいの基準に付いていくように。PR #209 の ai-review の指摘）
  const fit = (v: unknown, b: number): number | null => {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
    // 幅は、下限を切り上げ・上限を切り捨てで求める（7日の1.5倍の10.5日を11日にしない。PR #209 の ai-review の指摘）
    const n = Math.max(1, Math.min(Math.floor(b * ADJUST_RANGE.max), Math.max(Math.ceil(b * ADJUST_RANGE.min), Math.round(v))));
    return n === b ? null : n;
  };
  const days = fit(o.days, base.days);
  if (days === null) return null;
  return { days, reason };
}

// 今の流入で育てられる案件の数の計算に使う基準（「広がる」は自分の投稿で広がるかを見るので除き、ねらいの配分で重みを付ける）
// 訪問は下限（judgeVisitsFloor）で見る（流入で上げた基準で割ると、今の件数をもとに見積もりが動き続けるため）
export function capacityBasis(s: JudgeSettings & Pick<Settings, "aimSpread" | "aimUseful" | "aimReturn" | "aimDemand">): { visits: number; days: number } {
  const w = aimWeightsOf(s);
  const aims = AIM_KEYS.filter((a) => a !== "spread");
  const total = aims.reduce((n, a) => n + w[a], 0);
  if (!total) return { visits: judgeVisitsFloor("tool", s), days: s.judgeAfterDays };
  const avg = (f: (a: Aim) => number) => Math.round(aims.reduce((n, a) => n + f(a) * w[a], 0) / total);
  return { visits: avg((a) => judgeVisitsFloor(aimKind(a), s)), days: avg((a) => aimBasis(a, s).days) };
}

// AIへの指示・材料に使う、ねらいごとの基準の一覧
// 「広がる」は、育てる段階の前は、公開から決めた日数の遊んだ人・シェアと利用率で当たりを判定する（訪問の基準は、当たったあとに使う）。
// 実際の判定（loop.ts の maybeAutoJudge）と同じ文にする（提案箱 #107。コードの見直しの指摘）
export function aimJudgeLine(s: JudgeSettings & Pick<Settings, "spreadJudgeDays" | "spreadHitPlays" | "spreadHitShares" | "spreadMinVisits" | "targetUseRate">): string {
  return AIM_KEYS.map((a) => {
    const b = aimBasis(a, s);
    if (a === "spread") return `${AIMS[a].label} 公開から${s.spreadJudgeDays}日で${spreadHitLine(s)}${spreadRateHitText(s, "利用率", Math.round(s.targetUseRate * 100))}（当たらなくても利用率が目標の半分以上ならAIが判断。当たったあとは 訪問${b.visits}人か${b.days}日）`;
    return `${AIMS[a].label} 訪問${b.visits}人か${b.days}日（${a === "demand" ? "登録" : "利用"}が0か${a === "demand" ? "登録率" : "利用率"}が目標の半分未満なら${earlyJudgeDays(b.days)}日。${cutoffText(s)}）`;
  }).join(" / ");
}

// 「届かなかった」（訪問がごく少ない）とみなす訪問の線（ツールの判断に入る訪問の3割か20人の、多いほう。今は20人。loop.ts の classifyEnd・打ち切り）
// 人が来たかを見る線なので、ツールでも LP でも同じにする（12/7 に運営者が決めた。前は LP だけ判断に入る訪問（200人）の3割の60人で、
// 本番の LP 8件は14日目の訪問が1〜44人と、どれも届かず、中身に関係なく打ち切りになっていたため）
export const unreachedVisits = (s: RateSettings) => Math.ceil(Math.max(20, judgeVisitsFor("tool", s) * 0.3));
// 打ち切り: 公開からこの日数がたっても「届かなかった」線に届かない案件は、AI の判断を待たずに撤退にする（広がる以外・育てる段階の前。loop.ts の maybeAutoJudge）
// （12/7 に運営者が決めた。広がる以外は、判断のたびに日数を数え直し、人が少なくて AI が「集客を見直す」「続ける」を選び続け、
//   公開から1か月たっても撤退にならなかったため。公開から日数がたっても訪問が伸びないものは、そもそも魅力がないとみなす）
// 日数は14日（運営者が決めた。本番の公開から21日以上たった17件では、訪問の97%が14日までに来ていて、20人に届いたものはどれも9日目までに届いていた）
export const JUDGE_CUTOFF_DAYS = 14;
// 早めの打ち切り: 公開から EARLY_CUTOFF_DAYS 日で、訪問が線の半分（今は10人）に届かなければ、14日を待たずに撤退にする
// （運営者が決めた。本番の17件では、7日目に10人未満だった11件は、どれも14日目までに20人に届かなかった。3日目の訪問では見分けられなかった）
export const EARLY_CUTOFF_DAYS = 7;
// 公開からの日数（ageDays）で効いている打ち切りの線（なければ null）。14日を過ぎたら線、7日を過ぎたら線の半分
export function cutoffLineFor(s: RateSettings, ageDays: number): { days: number; visits: number } | null {
  const line = unreachedVisits(s);
  if (ageDays >= JUDGE_CUTOFF_DAYS) return { days: JUDGE_CUTOFF_DAYS, visits: line };
  if (ageDays >= EARLY_CUTOFF_DAYS) return { days: EARLY_CUTOFF_DAYS, visits: Math.ceil(line / 2) };
  return null;
}
// 打ち切りの決まりの文（AI への基準の文・案件の画面に使う）
export const cutoffText = (s: RateSettings) =>
  `公開から${EARLY_CUTOFF_DAYS}日で訪問${Math.ceil(unreachedVisits(s) / 2)}人・${JUDGE_CUTOFF_DAYS}日で${unreachedVisits(s)}人に届かなければ撤退`;

// 反応のない案件は、日数の目安を待たずに早めに判断する（12/2 に運営者が決めた。広がる以外・育てる段階の前だけ。loop.ts の maybeAutoJudge）
// - 日数の目安の半分か EARLY_JUDGE_MAX_DAYS 日の、短いほう（12/5 に運営者が決めた。利用0が続くものを7日待つのはもったいないため）
// - 訪問の人数は問わない（届いていないだけなら、AI が集客の見直しを選ぶ。訪問が基準に届かない撤退は人の判断に回る）
// - 利用（登録）があっても、公開からの利用率が目標の半分未満なら早めに判断する（12/13 に運営者が決めた。前は1件でもあれば目安まで待っていた）
//   最初の届け方（運営者の手作業）がまだの案件は、早めに判断しない
export const EARLY_JUDGE_RATIO = 0.5;
export const EARLY_JUDGE_MAX_DAYS = 3;
export const earlyJudgeDays = (days: number) => Math.max(1, Math.min(EARLY_JUDGE_MAX_DAYS, Math.ceil(days * EARLY_JUDGE_RATIO)));

// 訪問の基準で判断する案件か（育てる段階の前の「広がる」は、遊んだ人とシェアで判定するので、訪問の基準では数えない）
export const judgedByVisits = (p: Pick<ProjectRow, "aim" | "growth_phase">) => !(p.aim === "spread" && !p.growth_phase);
