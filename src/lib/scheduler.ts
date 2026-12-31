import { generateWantedAssets } from "./assetImages";
import { getSettings } from "./db";
import { maybeCleanupStorage } from "./storageCleanup";
import { autopilotTick } from "./autopilot";
import { finishHitUpdates } from "./hitUpdate";
import { relaunchDue } from "./relaunch";
import { reviewUndecidedHolds } from "./holdReview";
import { checkHitCores, expectedPublishes, rebalancePublishSlots, logEvent, type ExpectedPublish, makeHitUpdateNow, makeSeriesNow, publishScheduledDue, reopenKeptTools, reviveSurging, remindStaleNeeds, retryMissingLessons, sweepStuck, resumeDueHolds, retryFailedPublishing, runDaily, runSpreadStock, syncAndJudge, applyPendingSolutionDrafts } from "./loop";
import { publishingConfigured, syncSiteCategories } from "./publish";
import { syncPlayCards } from "./playCard";
import { prepareVideosBeforePublish } from "./playVideo";
import { maybeWeeklyMeeting } from "./weekly";
import { maybeViralForms } from "./viralForms";
import { backfillOwnTags, maybeWeeklyTrend } from "./viralTrends";
import { maybeRefreshTrends } from "./trends";
import { syncToolAiSettings } from "./toolAiSync";
import { maybeAutoPost } from "./sns";
import { syncComments } from "./snsComments";
import { maybeDailyBackup, maybeOffsiteBackup } from "./backup";
import { resumeRefQueue } from "./designRefs";
import { maybeReadItch, sweepGameRefs } from "./gameRefs";
import { backfillViralApps, backfillViralReactions, backfillViralShots, backfillViralTags, maybeScheduledSearch, resumeViralQueue } from "./viralPosts";
import { maybeRecordFollowersSafe } from "./hits";
import { maybeCreatePlan, reshiftTodayTasks, runPlanTasks } from "./plan";
import { closeTrialsWithoutPlan } from "./trials";
import { syncReactions } from "./postReactions";
import { maybeNightlyReport } from "./diary";
import { expireStaleProposals, mergeSimilarOpen, proposeFromErrors } from "./voices";
import { syncAiFixPrs } from "./aiFix";
import { advanceMissing } from "./missingWait";
import { maybeAutoAsk } from "./autoAsk";
import { checkToolCheckJump } from "./toolCheckStats";
import { maybeResearchWants } from "./wants";
import { maybeOutsideScan } from "./outsideScan";
import { checkFlowJump } from "./flowStats";
import { evaluateImproveChecks } from "./improveCheck";
import { autoDataRoutine } from "./dataRoutine";
import { autoDesignRoutine } from "./designRoutine";
import { autoSelectRoutine } from "./selectRoutine";
import { autoToolRoutine } from "./toolRoutine";
import { autoPracticeRoutine, rejudgeStale } from "./practice";
import { autoPlayRead } from "./playReads";
import { notifyLongWaits } from "./waits";
import { runHallOfFame } from "./hallOfFame";

// アプリ（サーバー）が起動している間だけ動く。PCを閉じている間は動かず、次に起動したときに追いつく
const CHECK_EVERY_MS = 5 * 60 * 1000;

const g = globalThis as unknown as { __aiLabScheduler?: NodeJS.Timeout; __aiLabNextTick?: number; __aiLabTicking?: boolean; __aiLabSyncFails?: number; __aiLabCategorySynced?: boolean; __aiLabPlayCardSynced?: boolean; __aiLabToolAiSyncLogged?: boolean };

export function startScheduler() {
  if (g.__aiLabScheduler) return;
  g.__aiLabScheduler = setInterval(tick, CHECK_EVERY_MS);
  g.__aiLabNextTick = Date.now() + 60 * 1000;
  setTimeout(tick, 60 * 1000); // 起動直後に1回確認する
}

export function schedulerStatus() {
  return { running: Boolean(g.__aiLabScheduler), checkEveryMinutes: CHECK_EVERY_MS / 60000, nextTick: g.__aiLabNextTick ?? null };
}

async function tick() {
  g.__aiLabNextTick = Date.now() + CHECK_EVERY_MS;
  // 前の回の処理（アイデア出しや作成は数分かかる）がまだ終わっていなければ、この回は休む（同じ案件を二重に判断しないように）
  if (g.__aiLabTicking) return;
  g.__aiLabTicking = true;
  try {
    await tickNow();
  } finally {
    g.__aiLabTicking = false;
  }
}

// 予約した公開を時刻どおりに出す前後の、今日の計画の投稿の見直し（tickNow から呼ぶ。処理の順をテストで確かめられるよう、ひとまとまりにした。PR #551 のレビューの「あとで直す」）
// 1. 計画を作ったあとに入った・回った公開の予約の前後60分から、今日の計画の投稿の予定を外す（plan.ts の reshiftTodayTasks。提案箱 #290）
// 2. 公開する前の公開の見込みを取っておく（公開できて予約が消えたあとも、遅れて実行する投稿がその公開と重ならないように。PR #551 のレビューの指摘）
// 3. 公開を予約した案件を、時刻になったら公開する（publishSchedule.ts。12/2 に運営者が決めた）
export async function publishDueWithPlanGuard(publish: () => Promise<unknown> = publishScheduledDue): Promise<ExpectedPublish[]> {
  // 0. 公開の枠が重なった予約を、実際に出る日へ先に動かす（AI が時刻を決めた予約だけ。12/29 に運営者が決めた。loop.ts の rebalancePublishSlots）
  try {
    rebalancePublishSlots();
  } catch (e) {
    logEvent(null, "system", "publish-scheduled-error", `重なった公開の予約を回せませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  try {
    reshiftTodayTasks();
  } catch (e) {
    logEvent(null, "system", "plan-reshift-error", `今日の計画の投稿の予定を見直せませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  let pubsBefore: ExpectedPublish[] = [];
  try {
    pubsBefore = expectedPublishes();
  } catch (e) {
    logEvent(null, "system", "plan-reshift-error", `公開の見込みを読めませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  await publish().catch((e) => logEvent(null, "system", "publish-scheduled-error", `予約した公開でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  return pubsBefore;
}

async function tickNow() {
  resumeDueHolds(); // 再開日が来た保留の案件を、集客に戻す
  // 公開サイトのツールがその場で AI を呼ぶときの、止めるスイッチと予算を伝える（toolAiSync.ts）
  // Supabase の表・関数を足す前は失敗するので、起動してから1回だけ記録する（5分ごとにエラーを積まない）
  await syncToolAiSettings().catch((e) => {
    if (g.__aiLabToolAiSyncLogged) return;
    g.__aiLabToolAiSyncLogged = true;
    logEvent(null, "system", "tool-ai-sync-error", `その場で AI の止めるスイッチ・予算を公開サイトに伝えられませんでした（次からは記録しません）: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  });
  // 公開サイトの一覧のカテゴリを、起動したあとに1回そろえる（カテゴリを渡すようにする前に公開したページにも付ける）
  // 失敗しても毎回やり直さない（5分ごとにエラーを積まないため。次に起動したときにまたそろえる）
  if (!g.__aiLabCategorySynced && publishingConfigured()) {
    g.__aiLabCategorySynced = true;
    try {
      const r = await syncSiteCategories();
      if (r.changed) logEvent(null, "system", "site-category", `公開サイトの一覧のカテゴリを${r.changed}件そろえました`);
      // 失敗は1回だけまとめて残す（来訪者には伏せる種類）
      if (r.failed) logEvent(null, "system", "site-category-error", `公開サイトの一覧のカテゴリを${r.failed}件そろえられませんでした（次に起動したときに、またそろえます）: ${r.firstError ?? ""}`.slice(0, 300));
    } catch (e) {
      logEvent(null, "system", "site-category-error", `公開サイトの一覧のカテゴリをそろえられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  }
  // 公開中のツールのバナーに、すでにある遊ぶ様子の動画から、遊んだ結果の画面を入れる（起動したあとに1回。バナーの形にする前に公開したツールにも付ける。playCard.ts）
  if (!g.__aiLabPlayCardSynced && publishingConfigured()) {
    g.__aiLabPlayCardSynced = true;
    try {
      const r = await syncPlayCards();
      if (r.changed) logEvent(null, "system", "site-category", `公開サイトのツールのバナーに、遊んだ結果の画面を${r.changed}件入れました`);
      if (r.failed) logEvent(null, "system", "site-category-error", `公開サイトのツールのバナーの画面を${r.failed}件入れられませんでした（次に起動したときに、また入れます）: ${r.firstError ?? ""}`.slice(0, 300));
    } catch (e) {
      logEvent(null, "system", "site-category-error", `公開サイトのツールのバナーの画面を入れられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
  }
  // 公開中のLPの本物の数字は、毎回取り込む
  // 取り込みは毎回、公開からの全部の記録を読み直すので、1回失敗しても数字は消えない。
  // PCのスリープ明けなどの一時的な失敗でエラーを積まないよう、3回続けて失敗したときだけ記録する（その後は1時間ごと）
  // 取り込みが通ったか（殿堂入りの見回りは、通ったときだけ。古い数字で、訪問が0人に見えないように。PR #530 の ai-review の指摘）
  let synced = false;
  try {
    if (publishingConfigured()) {
      await syncAndJudge();
      synced = true;
    }
    g.__aiLabSyncFails = 0;
  } catch (e) {
    const n = (g.__aiLabSyncFails = (g.__aiLabSyncFails ?? 0) + 1);
    if (n === 3 || (n > 3 && n % 12 === 0)) {
      logEvent(null, "system", "sync-error", `集客データの取り込みで、${n}回続けてエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
    }
  }
  // 眠っている「広がる」の作品が前の日に伸びていたら、集客に戻す（取り込んだ数字で見る。dormant.ts。12/16 に運営者が決めた）
  try {
    reviveSurging();
  } catch (e) {
    logEvent(null, "system", "revive-error", `伸びた作品を集客に戻す見回りでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 落ちた当たりを殿堂入りにする（取り込んだ数字で見る。AI は使わない。hallOfFame.ts。12/24 に運営者が決めた）
  try {
    if (synced) runHallOfFame();
  } catch (e) {
    logEvent(null, "system", "hall-error", `落ちた当たりを殿堂入りにする見回りでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 公開・受付終了に失敗したままの案件を、1時間に1回やり直す（提案箱 #84。失敗はそれぞれの案件に publish-error で残る）
  if (publishingConfigured()) {
    await retryFailedPublishing().catch((e) => logEvent(null, "system", "publish-retry-error", `公開・受付終了のやり直しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
    // 公開できたのに、案件の説明の下書きを書き換える前に止まった版があれば、説明にする（PR #497 の ai-review の指摘）
    try {
      applyPendingSolutionDrafts();
    } catch (e) {
      logEvent(null, "system", "solution-update-error", `案件の説明の下書きを書き換えられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
    // 公開を残す決まりを広げる前に閉じたツールを、公開に戻す（一度だけ。12/20 に運営者が決めた）
    await reopenKeptTools().catch((e) => logEvent(null, "system", "publish-retry-error", `撤退で閉じたページを公開に戻せませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  }
  // 再開日のないお休みを、集客に戻すか撤退かに決める（決まりで決まるものはすぐ。それ以外は7日たったら AI が1日に10件まで。AIの費用は1件 数円。holdReview.ts。12/5 に運営者が決めた）
  await reviewUndecidedHolds().catch((e) => logEvent(null, "system", "hold-review-error", `お休みの見直しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 撤退のときに書けなかった教訓を書き直す（1日に2件まで）
  await retryMissingLessons().catch((e) => logEvent(null, "system", "lesson-error", `教訓の書き直しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 人の作業待ちが7日を超えたら、1回だけ知らせる（needs.ts の NEEDS_REMIND_DAYS。12/5 に運営者が決めた）
  try {
    remindStaleNeeds();
  } catch (e) {
    logEvent(null, "system", "needs-remind-error", `人の作業待ちの知らせでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 止まったままの案件を見つけて直す（「判断中」なのに承認待ちがない など。loop.ts の sweepStuck。12/6 に運営者が決めた）
  try {
    sweepStuck();
  } catch (e) {
    logEvent(null, "system", "stuck-error", `止まったままの案件の見回りでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 公開を待つ「広がる」の新作で、今の版の使える動画がないものは、公開の前にサーバーで作る（運営者が見て確かめられるように。12/29 に運営者が決めた。playVideo.ts）
  try {
    prepareVideosBeforePublish();
  } catch (e) {
    logEvent(null, "system", "play-video-error", `公開の前の動画の見回りでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 公開を予約した案件を、時刻になったら公開する。その前に、計画の投稿の予定を見直し、公開する前の見込みを取っておく（同じ見回りの runPlanTasks に渡す）
  const pubsBefore = await publishDueWithPlanGuard();
  // 世の中の話題は、アイデア出しより先に取っておく
  try {
    await maybeRefreshTrends();
  } catch (e) {
    logEvent(null, "system", "trend-error", `話題の取得でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  try {
    await maybeWeeklyMeeting();
  } catch (e) {
    logEvent(null, "system", "report-error", `週の定例会議でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // 運営のアカウントのフォロワー数を1日1回記録する（当たりから学ぶ）
  await maybeRecordFollowersSafe();
  resumeRefQueue();
  // ゲームの見本の棚: 伸びた投稿（作り込み「高」）と自分たちの当たりを入れ、待ちを1件ずつタグ付けする（gameRefs.ts）
  try {
    sweepGameRefs();
  } catch (e) {
    logEvent(null, "system", "game-ref-error", `ゲームの見本の棚でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // itch.io の人気・高評価のブラウザゲームを、週1回棚に入れる（止めるかどうかは maybeReadItch の中で決める。12/23 に運営者が決めた）
  try {
    maybeReadItch();
  } catch (e) {
    logEvent(null, "system", "game-ref-error", `itch.io を読む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  resumeViralQueue();
  // 決まった日の朝の、X の話題の投稿と「欲しい」の声の検索（取り込んだ投稿のまとめを待つので、見回りは待たせない）
  // そのあと、話題の投稿を型に分ける（何人もが作って広がっている型を、アイデア出しに渡す。viralForms.ts）
  void maybeScheduledSearch().then(() => maybeViralForms()).catch((e) => logEvent(null, "system", "viral-error", `定期の検索でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  // 画面を撮る前に読んだ投稿を、少しずつ撮り直してまとめ直す
  // 見回りのほかの処理（バックアップなど）を待たせないよう、裏で進める（重ならないよう backfillViralShots の中で止める。PR #312 の ai-review の指摘）
  void backfillViralShots().catch((e) => logEvent(null, "system", "viral-error", `話題の投稿の画面の撮り直しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  // 大きく伸びた投稿への反応（返信・引用・遊んだ人のシェア）を、外の読み取りサービスで読んでまとめる（12/7 に運営者が決めた。xReactions.ts）。呼び出しの間を空けるので裏で進める
  void backfillViralReactions().catch((e) => logEvent(null, "system", "viral-error", `話題の投稿への反応の読み取りでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  // 自分たちの「広がる」の案件に、話題の投稿と同じ物差しで印をつけ、週に1回、伸びるものの傾向をまとめる（12/7 に運営者が決めた。viralTrends.ts）
  void backfillOwnTags().then(() => maybeWeeklyTrend()).catch((e) => logEvent(null, "system", "trend-error", `伸びるものの傾向でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  await backfillViralApps().catch((e) => logEvent(null, "system", "viral-error", `話題の投稿のアプリの説明の追加でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  // 面白さの置き場と型を足す前にまとめた投稿に、まとめと本文から付ける（12/7 に運営者が決めた。funTraits.ts）
  await backfillViralTags().catch((e) => logEvent(null, "system", "viral-error", `話題の投稿の置き場と型の追加でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)));
  // 古い動画と写真を片付けてから、バックアップを取る（置き場の空きを先に作る。storageCleanup.ts。12/16 に運営者が決めた）
  try {
    const c = maybeCleanupStorage();
    if (c && (c.videos || c.thumbs || c.shots)) logEvent(null, "system", "storage-cleanup", `本番の置き場を片付けました（古い動画${c.videos}本・動画の写真${c.thumbs}枚・画面の写真${c.shots}枚・${Math.round(c.bytes / 1024 / 1024)}MB）`);
  } catch (e) {
    logEvent(null, "system", "storage-cleanup-error", `本番の置き場の片付けでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  try {
    const file = await maybeDailyBackup();
    if (file) logEvent(null, "system", "backup", `データベースのバックアップを取りました（${file}）`);
  } catch (e) {
    logEvent(null, "system", "backup-error", `データベースのバックアップに失敗: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  try {
    const sent = await maybeOffsiteBackup();
    if (sent) logEvent(null, "system", "backup", `データベースのバックアップを外部に保存しました（${sent.file}・${Math.ceil(sent.bytes / 1024)}KB）`);
  } catch (e) {
    logEvent(null, "system", "backup-offsite-error", `データベースのバックアップの外部保存に失敗: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  try {
    await syncComments();
  } catch (e) {
    logEvent(null, "system", "sns-comments-error", `コメントの取り込みでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // 予算の自動運転: 段階が変わったら記録して知らせる
  try {
    autopilotTick();
  } catch (e) {
    logEvent(null, "system", "autopilot-error", `予算の自動運転の確かめでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // 同じエラーが続いていたら、提案箱に入れる（1時間に1回）
  try {
    proposeFromErrors();
  } catch {
    // 見張りの失敗で、ほかの処理を止めない
  }
  // 提案箱: 同じ趣旨の提案をまとめ、30日返事のない提案を見送りにし、7日返事待ちの運営者へのお願いを知らせ、Claude Code に頼んだ改善の PR の状態を読む（どれも1時間に1回。マージされていたら「やった」にする）
  try {
    mergeSimilarOpen();
    expireStaleProposals();
    notifyLongWaits();
  } catch {
    // まとめの失敗で、ほかの処理を止めない
  }
  // 作る側が頼んだ画像を、画像AIで作る（作り終わった開発待ちから、ルーティンに頼む。assetImages.ts）
  // 待たずに裏で作る（画像AIの応答が遅くても、ほかの見回りを遅らせない。作り終わっていない開発待ちは、wantsWaiting でルーティンに頼まない。PR #534 の ai-review の指摘）
  void generateWantedAssets().catch((e) => logEvent(null, "system", "asset-want", `頼まれた画像を作る処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 開発待ちのツールを、設定の数の範囲でルーティンに頼む
  await autoToolRoutine().catch((e) => logEvent(null, "system", "tool-routine-error", `ツールを作るルーティンに頼む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 見た目の練習も、本番の開発待ちがないときに、ツールを作るルーティンに頼む（practice.ts。1日に頼む数は設定で決める）
  await autoPracticeRoutine().catch((e) => logEvent(null, "system", "practice-routine-error", `見た目の練習をルーティンに頼む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // じっくり案件のデータも、クラウドの Claude Code に頼む（dataRoutine.ts）
  await autoDataRoutine().catch((e) => logEvent(null, "system", "data-routine-error", `データを作るルーティンに頼む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  await autoDesignRoutine().catch((e) => logEvent(null, "system", "design-routine-error", `設計書を書くルーティンに頼む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // アイデア会議の案を、クラウドの Claude Code に調べて選んでもらう。選び終えたもの・3社の点で選ぶものは、ここで案件にする（selectRoutine.ts）
  await autoSelectRoutine().catch((e) => logEvent(null, "system", "select-routine-error", `案を選ぶルーティンに頼む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 遊びの作りの棚: 選考が待っていない・作業中でないときに、見本のゲームを読んでもらう（playReads.ts。選考を先にする）
  await autoPlayRead().catch((e) => logEvent(null, "system", "play-read-error", `遊びの作りを読む処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 止まった練習の判定のやり直しは、本番の依頼のあとに、待たずに裏で動かす（AI の応答が遅くても、見回りを遅らせない。practice.ts。PR #538）
  void rejudgeStale().catch((e) => logEvent(null, "system", "practice-judge", `止まった練習の判定をやり直せませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  await syncAiFixPrs().catch((e) => logEvent(null, "system", "ai-fix-sync-error", `Claude Code に頼んだ改善の PR の状態を読めませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 仕組み待ち: 足りない仕組みができた案件を人の作業待ちに移し、14日できなかった案件を見送る（1時間に1回。PR の状態を読んだあと。missingWait.ts）
  await advanceMissing().catch((e) => logEvent(null, "system", "missing-advance-error", `仕組み待ちの案件を進める処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // 提案箱の「仕組みの改善」を、自動でルーティンに頼む（15分に1回・一度に1件。autoAsk.ts）
  await maybeAutoAsk().catch((e) => logEvent(null, "system", "auto-ask-error", `提案箱の提案の自動の依頼でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  // ツールのチェックの止めた割合が急に上がっていたら知らせる（1週に1回まで。AIは呼ばない。toolCheckStats.ts）
  try {
    checkToolCheckJump();
  } catch (e) {
    logEvent(null, "system", "tool-check-alert-error", `ツールのチェックの止めた割合の確かめでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 仕組みの詰まり（工程ごとに止まっていた時間）が急に増えていたら知らせる（1週に1回まで。AIは呼ばない。flowStats.ts）
  try {
    checkFlowJump();
  } catch (e) {
    logEvent(null, "system", "flow-alert-error", `仕組みの詰まりの確かめでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // ページの直しの答え合わせ（決めた訪問か期限に届いた版を、直す前の版と比べる。AIは呼ばない。improveCheck.ts）
  try {
    evaluateImproveChecks();
  } catch (e) {
    logEvent(null, "system", "improve-check-error", `ページの直しの答え合わせでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // アイデアが何度も欲しがった仕組みに使えるサービスを調べる（週に1回まで。AIの費用は調べもの1回分。wants.ts）
  try {
    maybeResearchWants();
  } catch (e) {
    logEvent(null, "system", "want-research-error", `欲しい仕組みの調べものでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 週の外の調べもの: 日曜の夜に、宣伝のやり方と仕組みの改善を外で調べ、運営者宛ての提案を最大2件入れる（AIの費用は 約0.3〜0.5ドル。outsideScan.ts。12/10 に運営者が決めた）
  try {
    maybeOutsideScan();
  } catch (e) {
    logEvent(null, "system", "outside-scan-error", `週の外の調べものでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 投稿についた反応を取り込む（計画を作る前に。1時間に1回）
  await syncReactions().catch(() => 0);
  // 毎朝の計画を作り、時刻が来た予定を実行する（毎日の自動実行より先に。計画で新しい案件を休むことがあるため）
  await maybeCreatePlan();
  try {
    await runPlanTasks(pubsBefore);
  } catch (e) {
    logEvent(null, "system", "plan-task-error", `今日の計画の予定の実行でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // 毎日の計画がオフの間は、朝会も予定の実行も動かないので、開いている試しをここで片付ける（緊急停止のときは触らない。trials.ts。提案箱 #302）
  const ps = getSettings();
  if (!ps.dailyPlan && !ps.killSwitch) {
    try {
      closeTrialsWithoutPlan();
    } catch (e) {
      logEvent(null, "system", "plan-task-error", `計画がオフの間の試しの片付けでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
    }
  }
  await maybeNightlyReport();
  try {
    await maybeAutoPost();
  } catch (e) {
    logEvent(null, "system", "sns-auto-error", `Xへの自動投稿でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // AI が書いた当たりの芯の確認を出し、決まらないままなら知らせ直す（シリーズ・更新の前に。12/19 に運営者が決めた）
  try {
    checkHitCores();
  } catch (e) {
    logEvent(null, "system", "hit-core-error", `当たった芯の確認の処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 当たり判定（上の syncAndJudge）のあとに、当たりのシリーズを作り始める（ふつうのアイデア出しとは別。枠や今日の計画では止めない。12/15 に運営者が決めた）
  // 数分かかるので、見回りのほかの処理が済んでから呼ぶ（公開のやり直しなどを待たせない。PR #448 の ai-review の指摘）。止めるかどうかは makeSeriesNow の中で決める
  try {
    await makeSeriesNow();
  } catch (e) {
    logEvent(null, "system", "series-ideas-error", `当たりのシリーズのアイデア出しでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 当たった作品の大きめの更新（12/19 に運営者が決めた。hitUpdate.ts）: 差し替わったものにお知らせと答え合わせを付け、次の更新を1件考える（止めるかどうかは中で決める）
  try {
    await finishHitUpdates();
  } catch (e) {
    logEvent(null, "system", "hit-update-error", `大きめの更新のお知らせ・答え合わせでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  try {
    await makeHitUpdateNow();
  } catch (e) {
    logEvent(null, "system", "hit-update-error", `大きめの更新を考える処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  // 集客中の作品の出し直し（relaunch.ts。12/27 に運営者が決めた）: 出し直しの枠の時刻が来たものを投稿して、判定をそこから数え直す
  try {
    await relaunchDue();
  } catch (e) {
    logEvent(null, "system", "relaunch-error", `出し直しの投稿でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
  }
  try {
    const s = getSettings();
    if (!s.dailyEnabled || new Date().getHours() < s.dailyHour) return;
    await runDaily();
  } catch (e) {
    logEvent(null, "system", "daily-error", `毎日の自動実行でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
  // 「広がる」の在庫を足す（毎朝の実行のあと〜14時。止めるかどうかは runSpreadStock の中で決める。12/23 に運営者が決めた）
  try {
    await runSpreadStock();
  } catch (e) {
    logEvent(null, "system", "spread-stock-error", `「広がる」の在庫を足す処理でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }
}
