import { NextResponse, after } from "next/server";
import { FUN_NOTE_MAX, INSTRUCTION_MAX } from "@/lib/limits";
import { GuardError } from "@/lib/ai";
import {
  holdProject, ideaRunning, leaveHall, logEvent, resumeProject, reviveProject, startDevUpload, markNeedsDone, addMetrics, autoFixPublish, changeIllustration, reattachGates, redesignPage, removePage, switchPageCandidate, reviewAutoPublished, decide, finalizeDecision, finishNotify, requestRevision, retestTool, retryDeepData, abandonStuck, approveToolApis, isIdeaMechanism, checkToolApiKeys, rejectToolApis, resumeStuck, setSiteCategory, uploadDeepData, generateIdeas, getProject, judge, runDaily, setInitialChoice, simulatedDays, switchLpCandidate, syncAndJudge,
  type ApprovalAction,
} from "@/lib/loop";
import { markMissingWorkDone } from "@/lib/missingWait";
import { createFromBrief, draftFromBrief, splitCore } from "@/lib/loop";
import { cancelScheduledPublish, movePublish, publishScheduledNow, swapPublish } from "@/lib/loop";
import { signupEmails } from "@/lib/publish";
import { AIMS, genreOnceOf, isAim } from "@/lib/aims";
import { confirmPlayVideo, makePlayVideo, setVideoNote } from "@/lib/playVideo";
import { addToolAsset, removeToolAsset } from "@/lib/toolAssets";
import { putOnShelf, removeFromShelf } from "@/lib/assetShelf";
import { generateWantedAssets, redoAsset } from "@/lib/assetImages";
import { startToolRoutine, stopToolRoutine } from "@/lib/toolRoutine";
import { resumeDesignJob, stopDesignJob } from "@/lib/designRoutine";
import { setGuestHidden } from "@/lib/guestHidden";
import { HIT_CORE_MAX, coreEditBlock, setHitCore } from "@/lib/hitSeries";
import { isHitProject } from "@/lib/loop";
import { addTopicRef, copyRefsFromProject, createTopic, decidePractice, judgePractice, rejudgeTarget, removeTopicRef, reopenPractice, seedFirstTopics, setPracticeReady, startPracticeRoutine, stopPractice } from "@/lib/practice";

// 長くかかる操作（アイデア会議・毎日の自動実行・遊ぶ様子の動画）は、受け付けたらすぐ返し、裏で進める
// 会議の前にXの検索も入るので、1回の通信で終わるまで待つと途中で切れ、画面に「通信に失敗しました」と出るため。進み具合はライブと経過で見る
// 返事のあとも終わるまで動かすよう、Next.js の after に渡す（本番は1台のサーバーで動き続けるが、実行の基盤に任せず保証する）
function background(projectId: number | null, label: string, job: Promise<unknown>) {
  const done = job.catch((e) => logEvent(projectId, "system", "background-error", `${label}に失敗しました: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
  try {
    after(() => done);
  } catch {
    // リクエストの外（テストなど）では after を使えないので、そのまま進める
    void done;
  }
}
function ideaFree() {
  const busy = ideaRunning();
  if (busy) throw new Error(`いま「${busy}」が動いています。終わってからもう一度押してください`);
}

// 製品ループの操作をまとめて受け付ける
export async function POST(req: Request) {
  const body = (await req.json()) as Record<string, unknown>;
  try {
    switch (body.action) {
      case "hold":
        // 再開日を決めないときは until を null で送る（運営者が決めた）
        holdProject(Number(body.projectId), String(body.reason ?? ""), body.until === null ? null : String(body.until ?? ""), body.seasonal === true);
        return NextResponse.json({ ok: true });
      case "resume":
        resumeProject(Number(body.projectId));
        return NextResponse.json({ ok: true });
      case "unhall":
        leaveHall(Number(body.projectId));
        return NextResponse.json({ ok: true });
      case "revive":
        reviveProject(Number(body.projectId));
        return NextResponse.json({ ok: true });
      case "ideas": {
        const theme = typeof body.theme === "string" ? body.theme.slice(0, 200) : "";
        const count = Math.min(5, Math.max(1, Number(body.count) || 3));
        const deep = body.deep === true;
        const aim = isAim(body.aim) ? body.aim : undefined;
        // その回だけのジャンル（設定の画面のジャンルは変えない）。自由な言葉は受け付けず、ジャンルの一覧にあるものだけ
        const genre = genreOnceOf(body.genre);
        // 使う仕組み（その場で AI・みんなで共有する保存・外部の API）。選んだときは、じっくり案件だけで出す
        const mechanism = body.mechanism === undefined || body.mechanism === "" ? undefined : isIdeaMechanism(body.mechanism) ? body.mechanism : null;
        if (mechanism === null) throw new Error("使う仕組みの選び方が正しくありません");
        const deepAll = deep || !!mechanism;
        // 枠: 実験枠だけ（全部を実験枠で出す。ジャンルは使わない。docs/design-idea-free.md の 5）
        const exploreOnly = body.explore === true;
        if (deepAll && aim && AIMS[aim].kind !== "tool") throw new Error("じっくり案件では、需要を確かめる（事前登録LP）は選べません");
        ideaFree();
        background(null, "アイデア出し", generateIdeas(theme, deepAll ? Math.min(count, 2) : count, deepAll, aim, exploreOnly ? undefined : genre, mechanism, exploreOnly));
        return NextResponse.json({ accepted: true });
      }
      case "decide": {
        const action = body.decision as ApprovalAction;
        if (!["approve", "reject", "revise"].includes(action)) throw new Error("操作が不正です");
        await decide(Number(body.approvalId), action, typeof body.comment === "string" ? body.comment.slice(0, INSTRUCTION_MAX) : undefined, { aiDigest: typeof body.aiDigest === "string" ? body.aiDigest.slice(0, 100) : undefined, publishAt: body.publishAt, funNote: typeof body.funNote === "string" ? body.funNote.slice(0, FUN_NOTE_MAX) : undefined, endSeries: body.endSeries === true, videoId: typeof body.videoId === "number" ? body.videoId : undefined });
        return NextResponse.json({ ok: true });
      }
      case "initial":
        setInitialChoice(Number(body.approvalId), String(body.choice));
        return NextResponse.json({ ok: true });
      case "final":
        await finalizeDecision(Number(body.approvalId), String(body.choice), typeof body.comment === "string" ? body.comment.slice(0, INSTRUCTION_MAX) : undefined);
        return NextResponse.json({ ok: true });
      case "generate-lp": {
        // 途中で止まった案件の作り直し・やり直し（止まる前の操作からやり直す。resumeStuck）
        await resumeStuck(requireProject(body).id);
        return NextResponse.json({ ok: true });
      }
      case "revise": {
        const instruction = typeof body.instruction === "string" ? body.instruction.trim().slice(0, INSTRUCTION_MAX) : "";
        if (!instruction) throw new Error("修正の内容を書いてください");
        await requestRevision(requireProject(body).id, instruction, body.keepCore !== false);
        return NextResponse.json({ ok: true });
      }
      case "notify-emails": {
        const p = requireProject(body);
        if (!p.public_slug || p.notify_status !== "pending") throw new Error("連絡が必要な案件ではありません");
        return NextResponse.json({ emails: await signupEmails(p.public_slug) });
      }
      case "notify-done":
        return NextResponse.json({ deleted: await finishNotify(requireProject(body).id) });
      case "illustration":
        await changeIllustration(requireProject(body).id, body.mode === "remove" ? "remove" : "redraw");
        return NextResponse.json({ ok: true });
      case "auto-fix":
        await autoFixPublish(Number(body.approvalId), typeof body.instruction === "string" ? body.instruction.slice(0, 2000) : undefined);
        return NextResponse.json({ ok: true });
      case "human-review":
        await reviewAutoPublished(requireProject(body).id, body.verdict === "bad" ? "bad" : "ok", typeof body.note === "string" ? body.note.trim().slice(0, 500) : "", body.stop === true);
        return NextResponse.json({ ok: true });
      case "page":
        if (body.mode === "remove") await removePage(requireProject(body).id);
        else await redesignPage(requireProject(body).id);
        return NextResponse.json({ ok: true });
      case "brief-draft": {
        // 運営者の企画を、案件の形に整える（AI を1回呼ぶ。まだ案件にしない。運営者が確かめてから brief-create）
        if (typeof body.brief !== "string" || !isAim(body.aim)) return NextResponse.json({ error: "企画とねらいを入れてください" }, { status: 400 });
        return NextResponse.json(await draftFromBrief(body.brief, body.aim));
      }
      case "brief-create": {
        // 運営者が確かめた整えた案で、案件を作る
        if (typeof body.brief !== "string" || !isAim(body.aim)) return NextResponse.json({ error: "企画とねらいを入れてください" }, { status: 400 });
        return NextResponse.json({ projectId: await createFromBrief(body.brief, body.aim, body.draft) });
      }
      case "hit-core": {
        // 当たりの作品の芯を、運営者が書く・直す（hitSeries.ts の hitCore。12/18 に運営者が決めた。運営者だけ。来訪者の POST は入口で 403）
        const p = requireProject(body);
        // 当たりの作品か、学んだ元の当たりの芯を引き継いだ作品（学んだ新作）だけ。シリーズは元の当たりの画面で直す（12/18 に運営者が決めた）
        const blocked = coreEditBlock(p, isHitProject(p));
        if (blocked) throw new Error(blocked);
        if (typeof body.text !== "string" || !body.text.trim()) throw new Error("芯を書いてください");
        if (body.text.trim().length > HIT_CORE_MAX) throw new Error(`芯は${HIT_CORE_MAX}文字までです`);
        setHitCore(p.id, body.text, "human");
        return NextResponse.json({ ok: true });
      }
      case "core-split":
        // シリーズの作品の芯を分ける（loop.ts の splitCore。12/27 に運営者が決めた。運営者だけ。来訪者の POST は入口で 403）
        splitCore(requireProject(body).id);
        return NextResponse.json({ ok: true });
      case "guest-hide":
        // 来訪者に見せない・見せる（guestHidden.ts。運営者だけ。来訪者の POST は入口で 403）
        if (typeof body.hidden !== "boolean") throw new Error("hidden を true か false で指定してください");
        setGuestHidden(requireProject(body).id, body.hidden);
        return NextResponse.json({ ok: true });
      case "missing-work-done":
        // 仕組み待ち: 足りない仕組みの PR のマージのあとの運営者の作業（SQL・変数など）を終えた（missingWait.ts）
        markMissingWorkDone(requireProject(body).id, Number(body.idx));
        return NextResponse.json({ ok: true });
      case "needs-done":
        background(Number(body.projectId), "作り始めること", markNeedsDone(requireProject(body).id));
        return NextResponse.json({ accepted: true });
      case "tool-routine": {
        // 開発待ちを、いまルーティンに頼む（運営者が押したとき。自動で頼む数の上限は見ない）
        const url = await startToolRoutine(Number(body.approvalId), { manual: true });
        return NextResponse.json({ ok: true, sessionUrl: url });
      }
      // ルーティンの作業の中断と再開（12/30 に運営者が決めた。docs/design-routine-stop.md）
      case "tool-routine-stop":
        stopToolRoutine(Number(body.approvalId));
        return NextResponse.json({ ok: true });
      case "design-stop":
        stopDesignJob(requireProject(body).id, Number(body.jobId));
        return NextResponse.json({ ok: true });
      case "design-resume":
        return NextResponse.json({ ok: true, id: resumeDesignJob(requireProject(body).id, Number(body.jobId), body.note) });
      case "dev-upload": {
        // 決まりに合わないHTMLは、すぐ理由を返す。入れたら、チェック・紹介ページづくりは裏で進める（数分かかる）
        const html = typeof body.html === "string" ? body.html : "";
        const approvalId = Number(body.approvalId);
        const job = startDevUpload(approvalId, html);
        background(null, "Claude Code で作ったツールの取り込み", job);
        return NextResponse.json({ accepted: true });
      }
      case "tool-asset": {
        // じっくり案件のツールに付ける画像。data は画像の中身（base64）。kind は asset（素材）か ref（見本）。note は使い道の1行
        const p = requireProject(body);
        const asset = await addToolAsset(p.id, typeof body.name === "string" ? body.name : "", typeof body.data === "string" ? body.data : "", { kind: body.kind, note: body.note, credit: body.credit });
        return NextResponse.json({ ok: true, asset });
      }
      case "tool-asset-redo": {
        // 画像AIで作った画像を、運営者のひとことを添えて作り直す（その画像を元にして作る。assetImages.ts）
        const p = requireProject(body);
        redoAsset(p.id, typeof body.name === "string" ? body.name : "", body.hint);
        background(p.id, "画像を作り直す", generateWantedAssets().then(() => undefined));
        return NextResponse.json({ ok: true });
      }
      // 見た目の練習（practice.ts）: お題を立てる・見本を入れる/外す/案件から写す・いま頼む・合格/やり直し/やめた・もう一度練習する
      case "practice-create":
        return NextResponse.json({ ok: true, id: createTopic(body) });
      case "practice-seed":
        return NextResponse.json({ ok: true, ...(await seedFirstTopics()) });
      case "practice-ref":
        addTopicRef(Number(body.topicId), typeof body.name === "string" ? body.name : "", Buffer.from(typeof body.data === "string" ? body.data : "", "base64"), body.note);
        return NextResponse.json({ ok: true });
      case "practice-ref-remove":
        removeTopicRef(Number(body.topicId), typeof body.name === "string" ? body.name : "");
        return NextResponse.json({ ok: true });
      case "practice-copy-refs":
        return NextResponse.json({ ok: true, ...(await copyRefsFromProject(Number(body.topicId), Number(body.projectId))) });
      case "practice-start":
        return NextResponse.json({ ok: true, sessionUrl: await startPracticeRoutine(Number(body.topicId), { manual: true }) });
      case "practice-decide":
        decidePractice(Number(body.resultId), { decision: body.decision, comment: body.comment, use: body.use });
        return NextResponse.json({ ok: true });
      case "practice-ready":
        setPracticeReady(Number(body.topicId), body.ready === true);
        return NextResponse.json({ ok: true });
      case "practice-rejudge": {
        // 判定に失敗した練習の結果を、判定し直す（AI を呼ぶ。数十秒かかるので裏で動かす）
        const r = rejudgeTarget(Number(body.resultId));
        background(null, "見た目の練習の判定のやり直し", judgePractice(r.id, {}, r.attempt));
        return NextResponse.json({ accepted: true });
      }
      case "practice-stop":
        stopPractice(Number(body.topicId), body.reason);
        return NextResponse.json({ ok: true });
      case "practice-reopen":
        reopenPractice(Number(body.topicId), body.comment);
        return NextResponse.json({ ok: true });
      case "tool-asset-remove":
        removeToolAsset(requireProject(body).id, typeof body.name === "string" ? body.name : "");
        return NextResponse.json({ ok: true });
      // 案件をまたいで使える棚（1/2。docs/design-asset-shelf.md）
      case "shelf-put":
        putOnShelf(requireProject(body).id, typeof body.name === "string" ? body.name : "");
        return NextResponse.json({ ok: true });
      case "shelf-remove":
        requireProject(body);
        removeFromShelf(typeof body.shelf === "string" ? body.shelf : "");
        return NextResponse.json({ ok: true });
      // 遊ぶ様子の動画の指示（見せ場・終わり方。12/29 に運営者が決めた）
      case "video-note":
        setVideoNote(requireProject(body).id, body.note);
        return NextResponse.json({ ok: true });
      // 公開に使う動画として確かめる（「広がる」の初めての公開は、確かめた動画がないと公開しない）
      case "video-confirm":
        confirmPlayVideo(requireProject(body).id, Number(body.videoId));
        return NextResponse.json({ ok: true });
      case "play-video": {
        const p = requireProject(body);
        if (p.kind !== "tool") throw new Error("動くツールの案件だけ、遊ぶ様子の動画を作れます");
        // 作り直すときの運営者の指示（任意。300文字まで）
        const hint = typeof body.hint === "string" ? body.hint.trim().slice(0, 300) : "";
        background(p.id, "遊ぶ様子の動画", makePlayVideo(p.id, hint || undefined));
        return NextResponse.json({ accepted: true });
      }
      case "test-tool":
        return NextResponse.json(await retestTool(requireProject(body).id));
      case "site-category":
        // 空の文字だけを「AIに任せる」にする。ない・null は断り、それ以外は決めた形かを setSiteCategory で確かめる（PR #99 の ai-review の指摘）
        if (body.category === undefined || body.category === null) throw new Error("カテゴリを指定してください（AIに任せるときは空の文字）");
        await setSiteCategory(requireProject(body).id, body.category === "" ? null : body.category);
        return NextResponse.json({ ok: true });
      case "abandon":
        abandonStuck(requireProject(body).id, typeof body.reason === "string" ? body.reason : "");
        return NextResponse.json({ ok: true });
      // 外部の API の承認・却下・鍵の確かめ（docs/design-tool-limits.md の ②。toolApiApproval.ts）
      case "api-keys":
        return NextResponse.json({ ok: true, present: await checkToolApiKeys(requireProject(body).id) });
      // 予約公開（publishSchedule.ts。12/2 に運営者が決めた）: 今すぐ公開・予約の取り消し（公開の承認待ちに戻す）
      case "publish-now":
        await publishScheduledNow(requireProject(body).id);
        return NextResponse.json({ ok: true });
      case "publish-cancel":
        cancelScheduledPublish(requireProject(body).id);
        return NextResponse.json({ ok: true });
      // 公開の予定の並びを変える（12/29 に運営者が決めた）: となりと入れ替える・日付を選ぶ。どちらも運営者が決めた予約として固定する
      case "publish-swap":
        if (body.dir !== "earlier" && body.dir !== "later") throw new Error("入れ替える向きを指定してください");
        // 画面で見ていたとなりの予約を必ず受け取る（なければ、見ていない作品を動かしかねないので断る）
        if (typeof body.other !== "number" || !Number.isSafeInteger(body.other) || body.other <= 0) throw new Error("入れ替える相手の予約が分かりません。画面を読み直してください");
        return NextResponse.json({ ok: true, ...swapPublish(requireProject(body).id, body.dir, body.other) });
      case "publish-move":
        return NextResponse.json({ ok: true, ...movePublish(requireProject(body).id, body.day) });
      case "api-approve":
        await approveToolApis(requireProject(body).id, typeof body.digest === "string" ? body.digest : "");
        return NextResponse.json({ ok: true });
      case "api-reject":
        await rejectToolApis(requireProject(body).id, typeof body.reason === "string" ? body.reason : "");
        return NextResponse.json({ ok: true });
      case "deep-retry":
        await retryDeepData(requireProject(body).id);
        return NextResponse.json({ ok: true });
      case "deep-upload": {
        if (typeof body.text !== "string" || body.text.length > 1_500_000) throw new Error("データは1,500,000文字までの文字で入れてください");
        return NextResponse.json({ rows: uploadDeepData(Number(body.approvalId), body.text, typeof body.credit === "string" ? body.credit : "") });
      }
      case "gate-reattach":
        if (typeof body.digest !== "string") throw new Error("付け直す決まりの印がありません。画面を読み直してください");
        return NextResponse.json({ ok: true, ...(await reattachGates(requireProject(body).id, body.digest)) });
      case "use-page":
        await switchPageCandidate(requireProject(body).id, Number(body.candidateId));
        return NextResponse.json({ ok: true });
      case "use-candidate":
        await switchLpCandidate(Number(body.candidateId));
        return NextResponse.json({ ok: true });
      case "sync":
        return NextResponse.json(await syncAndJudge());
      case "daily":
        ideaFree();
        background(null, "毎日の自動実行", runDaily({ force: true }));
        return NextResponse.json({ accepted: true });
      case "judge":
        await judge(requireProject(body).id);
        return NextResponse.json({ ok: true });
      case "simulate": {
        const p = requireProject(body);
        if (!p.demo) throw new Error("シミュレーションはデモ案件でだけ使えます（本物の案件の判断に架空の数字が混ざらないように）");
        const judged = await addMetrics(p.id, simulatedDays(p, Math.min(7, Math.max(1, Number(body.days) || 3))));
        return NextResponse.json({ ok: true, judged });
      }
      case "metrics": {
        const p = requireProject(body);
        const visits = Math.max(0, Math.round(Number(body.visits)));
        const signups = Math.max(0, Math.round(Number(body.signups)));
        const adSpendJpy = Math.max(0, Math.round(Number(body.adSpendJpy) || 0));
        if (!Number.isFinite(visits) || !Number.isFinite(signups) || signups > visits) throw new Error("訪問数と登録数を確認してください");
        const day = typeof body.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? body.day : new Date().toISOString().slice(0, 10);
        const judged = await addMetrics(p.id, [{ day, visits, signups, adSpendJpy, source: "manual" }]);
        return NextResponse.json({ ok: true, judged });
      }
      default:
        throw new Error("不明な操作です");
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg }, { status: e instanceof GuardError ? 403 : 400 });
  }
}

function requireProject(body: Record<string, unknown>) {
  const p = getProject(Number(body.projectId));
  if (!p) throw new Error("案件が見つかりません");
  return p;
}
