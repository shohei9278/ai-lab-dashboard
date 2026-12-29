import { NextResponse } from "next/server";
import { pushToolAiFlags } from "@/lib/toolAiSync";
import { logEvent } from "@/lib/loop";
import { getSettings, saveSettings } from "@/lib/db";
import { MODELS } from "@/lib/models";
import { genresOf } from "@/lib/aims";

// 伝えられなかったときの知らせ。緊急停止のボタンをもう一度押すと解除になってしまうので、それは案内しない（PR #242 の ai-review の指摘）
const TOOL_AI_SYNC_ERROR = "ダッシュボードの設定は保存しましたが、公開サイトのツールの「その場で AI」には、まだ伝えられていません（5分ごとに自動で伝え直します）。急ぐときは、緊急停止のボタンの下の「公開サイトに伝え直す」を押してください";

export async function GET(req: Request) {
  const s = getSettings();
  if (req.headers.get("x-viewer") !== "owner") return NextResponse.json({ ...s, contactEmail: "", operatorName: "" });
  return NextResponse.json(s);
}

export async function POST(req: Request) {
  const body = (await req.json()) as Record<string, unknown>;
  // 公開サイトのツールの「その場で AI」に、止めるスイッチと予算を伝え直すだけ（設定は変えない。緊急停止のボタンの知らせから押す。PR #242 の ai-review の指摘）
  if (body.toolAiResend === true) {
    const error = await pushToolAiFlags({ explicit: true }).then(() => null, (e) => (e instanceof Error ? e.message : String(e)));
    if (error) logEvent(null, "system", "tool-ai-sync-error", `その場で AI の止めるスイッチ・予算を公開サイトに伝え直せませんでした: ${error}`.slice(0, 300));
    return NextResponse.json(error ? { ok: false, toolAiSyncError: TOOL_AI_SYNC_ERROR } : { ok: true });
  }
  const patch: Parameters<typeof saveSettings>[0] = {};
  if (body.monthlyBudgetJpy !== undefined) {
    const v = Number(body.monthlyBudgetJpy);
    if (!Number.isFinite(v) || v < 0) return NextResponse.json({ error: "予算が不正です" }, { status: 400 });
    patch.monthlyBudgetJpy = Math.round(v);
  }
  if (body.usdJpy !== undefined) {
    const v = Number(body.usdJpy);
    if (!Number.isFinite(v) || v <= 0) return NextResponse.json({ error: "為替レートが不正です" }, { status: 400 });
    patch.usdJpy = v;
  }
  if (typeof body.killSwitch === "boolean") patch.killSwitch = body.killSwitch;
  if (typeof body.dailyEnabled === "boolean") patch.dailyEnabled = body.dailyEnabled;
  if (typeof body.shadowJudge === "boolean") patch.shadowJudge = body.shadowJudge;
  if (typeof body.debateEnabled === "boolean") patch.debateEnabled = body.debateEnabled;
  if (typeof body.weeklyReport === "boolean") patch.weeklyReport = body.weeklyReport;
  if (typeof body.illustrations === "boolean") patch.illustrations = body.illustrations;
  if (typeof body.budgetAutopilot === "boolean") patch.budgetAutopilot = body.budgetAutopilot;
  if (typeof body.freePage === "boolean") patch.freePage = body.freePage;
  if (typeof body.playVideoOnPublish === "boolean") patch.playVideoOnPublish = body.playVideoOnPublish;
  if (typeof body.videoBeforePublish === "boolean") patch.videoBeforePublish = body.videoBeforePublish;
  if (typeof body.fullAuto === "boolean") patch.fullAuto = body.fullAuto;
  if (typeof body.autoPublishTiming === "boolean") patch.autoPublishTiming = body.autoPublishTiming;
  if (typeof body.spreadOnPause === "boolean") patch.spreadOnPause = body.spreadOnPause;
  if (typeof body.hitUpdate === "boolean") patch.hitUpdate = body.hitUpdate;
  if (typeof body.toolRoutineAuto === "boolean") patch.toolRoutineAuto = body.toolRoutineAuto;
  if (typeof body.mockStage === "boolean") patch.mockStage = body.mockStage;
  if (typeof body.toolRoutineFixHeld === "boolean") patch.toolRoutineFixHeld = body.toolRoutineFixHeld;
  if (typeof body.assetImagesAuto === "boolean") patch.assetImagesAuto = body.assetImagesAuto;
  if (typeof body.toolRoutineNormal === "boolean") patch.toolRoutineNormal = body.toolRoutineNormal;
  if (typeof body.autoAskReview === "boolean") patch.autoAskReview = body.autoAskReview;
  if (typeof body.autoPost === "boolean") patch.autoPost = body.autoPost;
  if (typeof body.dailyPlan === "boolean") patch.dailyPlan = body.dailyPlan;
  if (typeof body.dailyReport === "boolean") patch.dailyReport = body.dailyReport;
  if (typeof body.notifyLive === "boolean") patch.notifyLive = body.notifyLive;
  if (typeof body.notifyOff === "string") patch.notifyOff = body.notifyOff.split(",").map((x: string) => x.trim()).filter((x: string) => /^[a-z]+$/.test(x)).join(",");
  for (const k of ["promoOff", "plainOff"] as const) {
    if (typeof body[k] === "string") patch[k] = body[k].split(",").map((x: string) => x.trim()).filter((x: string) => ["x", "threads", "bluesky"].includes(x)).join(",");
  }
  // X の宣伝を、遊ぶツールに限って週3件まで再開してよい。オンにした日時を覚えて、14日たったら週の定例会議で続けるか決める
  if (typeof body.xPlayPromo === "boolean") {
    if (body.xPlayPromo && !getSettings().xPlayPromo) patch.xPlayPromoSince = new Date().toISOString();
    patch.xPlayPromo = body.xPlayPromo;
  }
  if (typeof body.viralSearch === "boolean") patch.viralSearch = body.viralSearch;
  if (typeof body.viralGameOnly === "boolean") patch.viralGameOnly = body.viralGameOnly;
  if (typeof body.promoLaunchOnly === "boolean") patch.promoLaunchOnly = body.promoLaunchOnly;
  if (typeof body.itchRead === "boolean") patch.itchRead = body.itchRead;
  if (typeof body.showcaseEnabled === "boolean") patch.showcaseEnabled = body.showcaseEnabled;
  if (typeof body.showcaseShowLinks === "boolean") patch.showcaseShowLinks = body.showcaseShowLinks;
  if (typeof body.showcaseVoices === "boolean") patch.showcaseVoices = body.showcaseVoices;
  if (typeof body.lpBaseUrl === "string") {
    const v = body.lpBaseUrl.trim();
    if (v && !/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(v)) return NextResponse.json({ error: "LPサイトのURLは https:// から始めてください" }, { status: 400 });
    patch.lpBaseUrl = v;
  }
  if (typeof body.trendNotes === "string") patch.trendNotes = body.trendNotes.trim().slice(0, 500);
  if (typeof body.ideaGenres === "string") patch.ideaGenres = genresOf(body.ideaGenres).join(",");
  if (typeof body.snsAccount === "string") {
    const v = body.snsAccount.trim().replace(/^@/, "");
    if (v && !/^[A-Za-z0-9_]{1,15}$/.test(v)) return NextResponse.json({ error: "X のユーザー名は、英数字と _ の15文字以内です" }, { status: 400 });
    patch.snsAccount = v;
  }
  if (typeof body.operatorName === "string") patch.operatorName = body.operatorName.trim().slice(0, 60);
  if (typeof body.contactEmail === "string") {
    const v = body.contactEmail.trim();
    if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return NextResponse.json({ error: "問い合わせ先のメールアドレスを確認してください" }, { status: 400 });
    patch.contactEmail = v;
  }
  if (body.loopModel !== undefined) {
    if (!MODELS.some((m) => m.id === body.loopModel)) return NextResponse.json({ error: "モデルが不正です" }, { status: 400 });
    patch.loopModel = body.loopModel as string;
  }
  if (body.approvalMode !== undefined) {
    if (!["manual", "auto", "alternate", "confidence"].includes(body.approvalMode as string)) return NextResponse.json({ error: "モードが不正です" }, { status: 400 });
    patch.approvalMode = body.approvalMode as typeof patch.approvalMode;
  }
  const nums: [keyof typeof patch, number, number][] = [
    ["adBudgetPerProjectJpy", 0, 1_000_000],
    ["improveExtraBudgetJpy", 0, 1_000_000],
    ["judgeMinVisits", 1, 100_000],
    ["targetSignupRate", 0.001, 1],
    ["dailyHour", 0, 23],
    ["dailyIdeaCount", 1, 5],
    ["dailyKeep", 1, 5],
    ["maxPending", 1, 50],
    ["maxLive", 1, 20],
    ["spreadPerDay", 0, 5],
    ["spreadStock", 0, 6],
    ["spreadJudgeDays", 1, 14],
    ["spreadHitPlays", 1, 100_000],
    ["spreadHitShares", 0, 100_000], // 0 ならシェアは当たりの線に使わない（12/17 に運営者が決めた）
    ["spreadMinVisits", 0, 100_000],
    ["maxAutoImprove", 0, 10],
    ["autoPublishPerWeek", 0, 50],
    ["autoPostPerDay", 1, 10],
    ["postSafetyPerDay", 1, 50],
    ["viralPerQuery", 10, 100],
    ["viralEveryDays", 1, 7],
    ["viralLagDays", 0, 5],
    ["wantsPerQuery", 0, 100],
    ["judgeAfterDays", 1, 60],
    // ねらいごとの判断の基準（0 は一括の値を使う。judgeBasis.ts）
    ["judgeVisitsSpread", 0, 100_000],
    ["judgeDaysSpread", 0, 60],
    ["judgeVisitsUseful", 0, 100_000],
    ["judgeDaysUseful", 0, 60],
    ["judgeVisitsReturn", 0, 100_000],
    ["judgeDaysReturn", 0, 60],
    ["judgeVisitsDemand", 0, 100_000],
    ["judgeDaysDemand", 0, 60],
    ["staleDays", 1, 90],
    ["deepPerWeek", 0, 7],
    ["deepDevWaitMax", 1, 10],
    ["toolRoutineConcurrent", 0, 5],
    ["toolRoutinePerDay", 0, 50], // 12/28 に20から50にした（作り直しが重なると20回で止まり、新作が待たされたため。運営者が決めた）
    ["assetImagesPerProject", 0, 100],
    ["assetImagesPerDay", 0, 200],
    ["model3dPerProject", 0, 30],
    ["model3dPerDay", 0, 100],
    ["practicePerDay", 0, 5],
    ["playReadsPerDay", 0, 10],
    ["needsWaitMax", 0, 20],
    ["aimSpread", 0, 10],
    ["aimUseful", 0, 10],
    ["aimReturn", 0, 10],
    ["aimDemand", 0, 10],
    ["autoConfidence", 0, 1],
    ["targetUseRate", 0.001, 1],
  ];
  for (const [key, min, max] of nums) {
    if (body[key] === undefined) continue;
    const v = Number(body[key]);
    if (!Number.isFinite(v) || v < min || v > max) return NextResponse.json({ error: `${key} が不正です` }, { status: 400 });
    (patch as Record<string, number>)[key] = v;
  }
  // 「欲しい」の声は 0（探さない）か 10〜100（X の検索は1回10件から。1〜9 だと画面の件数・費用と実際が食い違う）
  if (patch.wantsPerQuery !== undefined && patch.wantsPerQuery > 0 && patch.wantsPerQuery < 10) return NextResponse.json({ error: "wantsPerQuery は 0 か 10〜100 にしてください" }, { status: 400 });
  saveSettings(patch);
  // 止めるスイッチ・予算を変えたら、公開サイトのその場で AI にもすぐ伝える（待たない。失敗してもスケジューラーが5分ごとに伝え直す。toolAiSync.ts）
  // 止める・予算の印だけを書き、伝わったかを待つ。伝わらなければ記録に残し、画面にも返す（スケジューラーも5分ごとに伝え直す。PR #241 の ai-review の指摘）
  let toolAiSyncError: string | undefined;
  if (patch.killSwitch !== undefined || patch.monthlyBudgetJpy !== undefined || patch.usdJpy !== undefined) {
    await pushToolAiFlags({ explicit: true }).catch((e) => {
      toolAiSyncError = TOOL_AI_SYNC_ERROR;
      logEvent(null, "system", "tool-ai-sync-error", `その場で AI の止めるスイッチ・予算を公開サイトに伝えられませんでした（5分ごとに伝え直します）: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    });
  }
  return NextResponse.json(toolAiSyncError ? { ...getSettings(), toolAiSyncError } : getSettings());
}
