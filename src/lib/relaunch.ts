// 集客中の「広がる」の作品の出し直し（12/27 に運営者が決めた。docs/design-spread-relaunch.md）
// 宣伝を「公開したときだけ」にしてから（12/24）、当たらなかったがよく遊ばれた作品（「広がる」の判定の spread-mid）に、AI が「集客を見直す（投稿の切り口を変える）」と
// 決めても投稿は出ず、何も変わらないまま集客の期限（7日）を待っていた（#107）。そこで、その間を大きめの更新の場にする
// - 対象: 「広がる」の判定で当たりの線に届かなかったが、利用率が目標の半分以上の作品（loop.ts の maybeAutoJudge の spread-mid）。1作品1回まで
// - AI が足す遊び方を1つ決め（足す値打ちがなければ skip で撤退）、当たった作品の大きめの更新と同じ形の開発待ちで、ルーティンに作らせる
// - 運営者が遊んで差し替えを承認したら、新作とは別の「出し直し」の枠（1日1件）で、すぐに動画付きで1件投稿して、判定をそこから数え直す
//   （夜中と、新作の19時の投稿の前後だけは、次に出せる時刻まで待つ。12/27 に運営者が決めた。前は21時にそろえていた）
// - 出し直したあとも当たりの線に届かなければ撤退にする（もう一度は出し直さない）
// - 出し直しを待っている間（作っている・承認待ち・投稿の時刻待ち）は、判定も集客の期限も止める。頼んでから RELAUNCH_GIVE_UP_DAYS 日たっても出せなければ、あきらめて元の流れに戻す
import { callJson, isObj, isStr } from "./ai";
import { db, getSettings, type ProjectRow } from "./db";
import { checkRule, parseCheck } from "./improveCheck";
import { fromDbTime, jstHourAt, toDbTime } from "./publishSchedule";
import { addApproval, decide, getProject, lastDevDesign, logEvent, markSpreadBase, projectTotals } from "./loop";
import { outsideText } from "./outside";
import { withExternalRule } from "./untrusted";
import { notifyHuman } from "./liveNotify";
import { HIT_UPDATE_ANNOUNCE_MAX, HIT_UPDATE_INSTRUCTION_MAX, HIT_UPDATE_TITLE_MAX, pastHitUpdates, trimHitUpdate, type HitUpdateCard, type HitUpdateIdea } from "./hitUpdate";

export const RELAUNCH_SCENE = "出し直しの大きめの更新";
// 出し直しの投稿を出せる時間（日本時間の時。from 時〜to 時の前）。承認したらすぐ投稿するが、夜中は出さない（12/27 に運営者が決めた）
export const RELAUNCH_HOURS = { from: 8, to: 23 };
// 新作の「広がる」の初めての公開の投稿（19時）の前後は、出し直しを出さない（from 時〜to 時の前。投稿が重ならないように）
export const RELAUNCH_AVOID_HOURS = { from: 18, to: 20 };
export const RELAUNCH_GIVE_UP_DAYS = 7; // 頼んでからこの日数たっても出し直せなければ、あきらめて元の流れ（集客の期限・撤退）に戻す
const JST_MS = 9 * 3_600_000;
// その日（日本時間）の h 時。h が 24 なら次の日の0時
const jstAtHour = (ms: number, h: number) => {
  const d = new Date(ms + JST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h) - JST_MS;
};
const jstNextDayStart = (ms: number) => jstAtHour(ms, 24);
const jstDay = (ms: number) => new Date(ms + JST_MS).toISOString().slice(0, 10);

// 今、出し直しの投稿を出してよい時刻か（夜中と、新作の19時の投稿の前後でない）
export function relaunchHourOk(ms: number): boolean {
  const h = jstHourAt(ms);
  return h >= RELAUNCH_HOURS.from && h < RELAUNCH_HOURS.to && !(h >= RELAUNCH_AVOID_HOURS.from && h < RELAUNCH_AVOID_HOURS.to);
}

// 前に「当たらないがよく遊ばれた」（spread-mid）と判定されたときの判定の文（いちばん新しいもの）。なければ null（loop.ts の relaunchCarry）
// 記録の文の「が、利用率が目標の半分以上あるので、…」より前（判定の数字）だけを返す
export function pastSpreadMid(projectId: number): string | null {
  const m = db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'spread-mid' ORDER BY id DESC LIMIT 1").pluck().get(projectId) as string | undefined;
  if (!m) return null;
  const k = m.indexOf("が、利用率が目標の半分以上");
  return (k > 0 ? m.slice(0, k) : m).slice(0, 400);
}

// 出し直しを待っている間か（頼んだが、まだ終わっていない）。この間は判定と集客の期限を止める
export const relaunchWaiting = (p: Pick<ProjectRow, "relaunch_at" | "relaunched_at">): boolean => !!p.relaunch_at && !p.relaunched_at;
// 実際に出し直したか（投稿して判定を数え直した）。見送った・あきらめた・足さないと決めたときは、枠の予定を空にして終えるので false
export const relaunchPosted = (p: Pick<ProjectRow, "relaunch_post_at" | "relaunched_at">): boolean => !!p.relaunch_post_at && !!p.relaunched_at;

// 出し直しの枠が埋まっている日（日本時間の日付）: ほかの作品の投稿の予定の日と、実際に出し直した日（緊急停止で遅れて、予定の日より後に出した など）
// 見送った・あきらめた作品は予定を空にするので数えない
function relaunchTakenDays(projectId: number): Set<string> {
  const rows = db().prepare("SELECT relaunch_post_at, relaunched_at FROM projects WHERE id != ? AND relaunch_post_at IS NOT NULL").all(projectId) as { relaunch_post_at: string; relaunched_at: string | null }[];
  return new Set(rows.flatMap((o) => [jstDay(fromDbTime(o.relaunch_post_at)), ...(o.relaunched_at ? [jstDay(fromDbTime(o.relaunched_at))] : [])]));
}

// 出し直しの投稿の時刻: now から後で、いちばん早く出せる時刻（承認したらすぐ。夜中なら朝8時、新作の19時の前後なら20時）。
// 出し直しの枠は1日1件なので、ほかの作品が入っている日は次の日の朝に回す（新作の「広がる」の初めての公開の枠とは別に数える。12/27 に運営者が決めた）
export function relaunchPostAt(now: number, projectId: number): number {
  const taken = relaunchTakenDays(projectId);
  let t = now;
  // 1回進めるたびに、次の日か、同じ日のあとの時刻になるので、ふつうは数回で決まる（1日に3回まで進むので、埋まった日が続いても400日分で止める）
  for (let i = 0; i < 1200; i++) {
    const h = jstHourAt(t);
    if (taken.has(jstDay(t)) || h >= RELAUNCH_HOURS.to) t = jstAtHour(jstNextDayStart(t), RELAUNCH_HOURS.from);
    else if (h < RELAUNCH_HOURS.from) t = jstAtHour(t, RELAUNCH_HOURS.from);
    else if (h >= RELAUNCH_AVOID_HOURS.from && h < RELAUNCH_AVOID_HOURS.to) t = jstAtHour(t, RELAUNCH_AVOID_HOURS.to);
    else return t;
  }
  return t;
}

export function relaunchSystem(): string {
  return `あなたは、公開して3日の遊びのツールに足す「大きめの更新」を1つ決める担当です。このツールは、来た人の多くが遊んでいるが、広がる線（遊んだ人の数）には届かなかった。足したものと一緒に、もう一度だけ新作のように投稿して出し直す。
小さな直し（文言・色・配置・数値の調整・不具合の直し）ではなく、遊んだ人がもう一度来たくなり、投稿を見た人が触りたくなる、遊び方の追加を1つ選びます（例: 新しい種類・モード・場面・相手・集める要素・人に見せたくなる結果を足す）。
決まり:
- 来た人が遊んでいる今の遊び方・見た目・記録・シェアは壊さず、足す形にする（今の遊び方を別のものに置き換えない）
- 遊んだ人の深さ（結果まで行った割合・2回以上遊んだ割合など）と声から、どこで離れているか・何が足りないかを考えて選ぶ
- 今のツールの中で作れる大きさにする（新しい外部の仕組み・ログイン・サーバーへの保存は使わない）
- 前に頼んだ更新と同じものは選ばない
- 足しても広がる見込みがない（題材そのものに人が集まらない など）なら、skip に理由を書く（そのときは撤退にする）
- title: 足すものの短い名前（${HIT_UPDATE_TITLE_MAX}文字まで）
- why: なぜこれを足すと、もう一度出したときに広がると考えるか（1文）
- instruction: ツールを作る Claude Code への直す指示。番号を付けて3〜6項目。何を足すか、どこから入るか（ボタン・選び方）、足したものの遊び方、今の遊び方を残すこと を具体的に書く。秒・回数などの数字は書く（チェックがコードの値と見比べる）。${HIT_UPDATE_INSTRUCTION_MAX}文字まで
- announce: 出し直しの投稿に使う、何を足したかの一言（${HIT_UPDATE_ANNOUNCE_MAX}文字まで。遊んだ人の数などの実績や、誇大な言い方は書かない）
- ${checkRule("tool")}
形式: {"skip":null,"title":"…","why":"…","instruction":"1. …","announce":"…","check":{"why":"…","metric":"…","min_visits":30,"days":7}} または {"skip":"理由"}`;
}

export function relaunchUser(p: ProjectRow, missed: string, playNote: string): string {
  const past = pastHitUpdates(p.id);
  return `ツール名: ${p.title}\n対象: ${p.target}\n中身: ${p.solution}\n3日の判定: ${missed}${playNote ? `\n遊んだ人の深さ: ${playNote}` : ""}\n前に頼んだ大きめの更新: ${past.length ? past.join(" / ") : "まだない"}\n\n${outsideText(p.id, RELAUNCH_SCENE, { voices: 20, comments: 10 })}`;
}

type Answer = { skip: string } | (HitUpdateIdea & { skip?: null });
const isAnswer = (v: unknown): v is Answer =>
  isObj(v) && (isStr(v.skip) || (isStr(v.title) && isStr(v.instruction) && isStr(v.announce) && (v.why === undefined || typeof v.why === "string")));

// ルーティンに渡す直す指示（今の遊び方を残すことを、AI の書き方に任せずに頭に付ける）
export const relaunchInstruction = (u: Pick<HitUpdateIdea, "title" | "instruction">) =>
  `大きめの更新「${u.title}」を足す（出し直しの前に遊び方を足す。今の遊び方・見た目・記録・シェアはそのまま残し、足したものは選んで入れるようにする）。\n${u.instruction}`;

// busy: 考えている間に、同じ作品のほかの判定が出し直しを始めていた（何もしない）
export type RelaunchStart = { kind: "started"; approvalId: number } | { kind: "skipped"; why: string } | { kind: "error"; why: string } | { kind: "busy" };

// 出し直しの更新を1件考えて、開発待ちにする（maybeAutoJudge の spread-mid から呼ぶ）
// ask: AI に聞く関数（試しで差し替える）
export async function startRelaunch(projectId: number, missed: string, playNote: string, ask: typeof callJson = callJson): Promise<RelaunchStart> {
  const p = getProject(projectId)!;
  const user = relaunchUser(p, missed, playNote);
  let out: Answer;
  try {
    out = await ask({ purpose: RELAUNCH_SCENE, projectId, system: withExternalRule(relaunchSystem(), user), user, validate: isAnswer });
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    // 考えている間に、ほかの判定がもう出し直しを始めていたら、こちらは何もしない（失敗したからといって、ふだんの判断に進まない）
    if (getProject(projectId)?.relaunch_at) return { kind: "busy" };
    logEvent(projectId, "system", "relaunch-error", `出し直しの大きめの更新を考えられませんでした: ${why}`);
    return { kind: "error", why };
  }
  if (isStr(out.skip)) {
    const why = out.skip.slice(0, 200);
    // 考えた印を残す（もう一度は考えない）。考えている間に、ほかの判定がもう出し直しを始めていたら、こちらは何もしない
    if (!db().prepare("UPDATE projects SET relaunch_at = datetime('now'), relaunched_at = datetime('now') WHERE id = ? AND relaunch_at IS NULL").run(projectId).changes) return { kind: "busy" };
    logEvent(projectId, "ai", "relaunch-skip", `出し直しの大きめの更新は足さないことにしました: ${why}`);
    return { kind: "skipped", why };
  }
  const u = trimHitUpdate(out as HitUpdateIdea);
  const instruction = relaunchInstruction(u);
  const now = getProject(projectId)!;
  const before = now.public_version ?? now.lp_version;
  const card: HitUpdateCard = { title: u.title, why: u.why, announce: u.announce, trigger: "relaunch", plan: parseCheck(u.check, p, instruction, before) };
  const design = lastDevDesign(projectId) ?? "（設計書はありません。今のツールを読み、直す指示に沿って直してください。ツールの目的は、案件の名前と、依頼文の作るときの決まりから読み取ります）";
  const id = db().transaction(() => {
    // 考えている間に、ほかの判定がもう出し直しを始めていたら、二重に頼まない
    if (!db().prepare("UPDATE projects SET relaunch_at = datetime('now'), relaunch_post_at = NULL, relaunched_at = NULL WHERE id = ? AND relaunch_at IS NULL").run(projectId).changes) return null;
    return addApproval(projectId, "dev", `「${p.title}」に大きめの更新「${u.title}」を足して出し直す`,
      `当たりの線には届かなかったが、来た人がよく遊んでいるので、大きめの更新を足して出し直します（${missed}）。足すもの: ${u.title}。${u.why}。クラウドの Claude Code（ルーティン）が入れたら、公開中の版と差し替えてよいかを遊んで決めてください。承認すると、新作とは別の出し直しの枠（1日1件）で、すぐに動画付きで投稿し（夜中と新作の19時の投稿の前後は、次に出せる時刻まで待つ）、そこから判定を数え直します。入れるまでは、今の版のまま判定と集客の期限を止めて待ちます。`.slice(0, 600),
      { design, instruction, update: card });
  })();
  if (id === null) return { kind: "busy" };
  logEvent(projectId, "ai", "dev-design", `出し直しの大きめの更新「${u.title}」を、クラウドの Claude Code（ルーティン）に頼みました: ${u.instruction.slice(0, 200)}`);
  return { kind: "started", approvalId: id };
}

// 出し直しの更新が差し替わった（finishHitUpdates から呼ぶ）: 出し直しの投稿の時刻を決める（出せる時刻なら今。5分ごとの見回りの relaunchDue が投稿する）
// 出し直しを終えた作品（あきらめた・見送った）には枠を当てない
export function scheduleRelaunchPost(projectId: number, title: string, now = Date.now()): number | null {
  const t = relaunchPostAt(now, projectId);
  if (!db().prepare("UPDATE projects SET relaunch_post_at = ? WHERE id = ? AND relaunch_at IS NOT NULL AND relaunched_at IS NULL").run(toDbTime(t), projectId).changes) return null;
  const label = new Date(t + JST_MS).toISOString().slice(5, 16).replace("T", " ");
  logEvent(projectId, "system", "relaunch-scheduled", t <= now
    ? `大きめの更新「${title}」に差し替わったので、すぐに出し直しの投稿をして、そこから判定を数え直します`
    : `大きめの更新「${title}」に差し替わったので、次に出せる ${label} に出し直しの投稿をして、そこから判定を数え直します（夜中・新作の19時の投稿の前後・今日はもう別の作品を出し直した日は出さない）`);
  return t;
}

// 出し直しの更新が見送られた（finishHitUpdates から呼ぶ）: 出し直しを終えて、元の流れ（集客の期限・撤退）に戻す
// まだ終わっていない出し直しの開発待ちと、そのあとの差し替えの判断待ちは、いつもの却下と同じ処理で見送りにする
// （あきらめたあとに作って差し替えの判断待ちを出さないように。差し替えの判断待ちが残ると、判定が止まったままになる。却下の処理が、公開中の版に戻す）
export async function endRelaunch(projectId: number, why: string): Promise<void> {
  // もう終えていたら何もしない（7日であきらめたあと、閉じた判断待ちを見回りが見つけて、もう一度呼ばれたときに、記録を重ねない。PR #567 の ai-review の指摘）
  if (!db().prepare("UPDATE projects SET relaunch_post_at = NULL, relaunched_at = datetime('now') WHERE id = ? AND relaunched_at IS NULL").run(projectId).changes) return;
  const devId = db().prepare("SELECT MAX(id) FROM approvals WHERE project_id = ? AND kind = 'dev' AND json_valid(payload) AND json_extract(payload, '$.update.trigger') = 'relaunch'").pluck().get(projectId) as number | null;
  if (devId) {
    // 閉じるのは、出し直しの開発待ちそのものと、そのあとの最初の判断待ち（作ったものの差し替えの判断。finishHitUpdates と同じ読み方）だけ（同じ作品の別件は閉じない）
    // 出し直しの開発待ちが作り終わっていない（見送られた・まだ作っている）なら、差し替えの判断待ちはまだないので、あとの判断待ちは探さない（別件を閉じない）
    const devStatus = db().prepare("SELECT status FROM approvals WHERE id = ?").pluck().get(devId) as string;
    const first = devStatus !== "approved" ? undefined : db().prepare(`SELECT id, status FROM approvals WHERE project_id = ? AND id > ? AND kind IN ('publish', 'dev')
      AND NOT (kind = 'publish' AND status = 'revised') AND NOT (kind = 'dev' AND status IN ('approved', 'revised')) ORDER BY id LIMIT 1`).get(projectId, devId) as { id: number; status: string } | undefined;
    const open = [
      ...((db().prepare("SELECT id FROM approvals WHERE id = ? AND status = 'pending'").pluck().all(devId)) as number[]),
      ...(first?.status === "pending" ? [first.id] : []),
    ];
    for (const id of open) {
      try {
        await decide(id, "reject", `出し直しをやめた（${why}）`);
      } catch (e) {
        logEvent(projectId, "system", "relaunch-error", `出し直しの判断待ちを見送りにできませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    }
  }
  logEvent(projectId, "system", "relaunch-end", `出し直しをやめました（${why}）。元の流れ（集客の期限・撤退）に戻します`);
}

type PostDeps = { post?: (projectId: number, announce: string) => Promise<string[]>; now?: () => number; notify?: (text: string) => void; hourOk?: (ms: number) => boolean };

// 出し直しの時刻が来た作品を投稿して、判定をそこから数え直す（5分ごとの見回りから呼ぶ）。頼んでから長くたっても出せない出し直しは、あきらめる
// - 緊急停止中は待つ（止めている間に出さない）
// - 投稿に失敗しても、判定は数え直す（差し替えた版で出し直したことに変わりはない。失敗は記録と運営者への知らせに残す）
export async function relaunchDue(deps: PostDeps = {}): Promise<number> {
  const now = (deps.now ?? Date.now)();
  // 頼んでから RELAUNCH_GIVE_UP_DAYS 日たっても差し替わらない（作れない・承認待ちのまま）ものは、あきらめる
  const stale = db().prepare(`SELECT id FROM projects WHERE relaunch_at IS NOT NULL AND relaunched_at IS NULL AND relaunch_post_at IS NULL
    AND datetime(relaunch_at) <= datetime(?)`).pluck().all(toDbTime(now - RELAUNCH_GIVE_UP_DAYS * 86_400_000)) as number[];
  for (const id of stale) await endRelaunch(id, `頼んでから${RELAUNCH_GIVE_UP_DAYS}日たっても差し替わらなかった`);
  // 出し直しの開発待ちそのものが閉じられた（運営者が見送った・ルーティンが作れずに見送りになった）ら、7日を待たずに終える（PR #567 の ai-review の指摘）
  const closed = db().prepare(`SELECT p.id FROM projects p WHERE p.relaunch_at IS NOT NULL AND p.relaunched_at IS NULL AND p.relaunch_post_at IS NULL
    AND (SELECT a.status FROM approvals a WHERE a.project_id = p.id AND a.kind = 'dev' AND json_valid(a.payload) AND json_extract(a.payload, '$.update.trigger') = 'relaunch' ORDER BY a.id DESC LIMIT 1) = 'rejected'`).pluck().all() as number[];
  for (const id of closed) await endRelaunch(id, "出し直しの開発待ちが見送られた");
  // 緊急停止中・設定の「大きめの更新」をオフにしている間は、投稿も判定の数え直しも待つ（オンに戻したら、遅れた枠は次の枠に回る）
  if (getSettings().killSwitch || !getSettings().hitUpdate) return 0;
  const due = db().prepare(`SELECT id, title FROM projects WHERE stage = 'live' AND relaunched_at IS NULL AND relaunch_post_at IS NOT NULL
    AND datetime(relaunch_post_at) <= datetime(?) ORDER BY relaunch_post_at, id`).all(toDbTime(now)) as { id: number; title: string }[];
  let n = 0;
  for (const r of due) {
    // 出し直しの投稿は1日1件で、夜中と新作の19時の投稿の前後は出さない（緊急停止を解いた直後などに、たまった分をまとめて・夜中に出さない）
    // 今が出せない時刻・今日もう別の作品を出し直した（または今日の予定が入っている）ものは、次に出せる時刻に回す
    // （緊急停止で前の日の分が残っていても、今日の予定の作品から枠を取らない。PR の手元のレビューの指摘）
    const dayTaken = relaunchTakenDays(r.id).has(jstDay(now));
    if (n > 0 || dayTaken || !(deps.hourOk ?? relaunchHourOk)(now)) {
      // 今日はもう出せないなら、次の日（日本時間の0時から探す）。時刻だけなら、今から次に出せる時刻
      const next = relaunchPostAt(n > 0 || dayTaken ? jstNextDayStart(now) : now, r.id);
      db().prepare("UPDATE projects SET relaunch_post_at = ? WHERE id = ? AND relaunched_at IS NULL").run(toDbTime(Math.max(next, now + 60_000)), r.id);
      logEvent(r.id, "system", "relaunch-scheduled", `今は出せない時刻（夜中・新作の19時の投稿の前後）か、今日はもう別の作品を出し直した（予定が入っている）ので、次に出せる ${new Date(Math.max(next, now + 60_000) + JST_MS).toISOString().slice(5, 16).replace("T", " ")} に回しました`);
      continue;
    }
    // 2回は出さない印と、判定をここから数え直す起点を、投稿の前に一緒に残す（投稿や動画づくりを待つ間に、古い起点で判定されないように。
    // 投稿を始めてから遊んだ人も、出し直しの成果に入れる。作り直した版を出したときと同じ数え直し。announcePublish の redesigned）
    const claimed = db().transaction(() => {
      if (!db().prepare("UPDATE projects SET relaunched_at = datetime('now') WHERE id = ? AND relaunched_at IS NULL").run(r.id).changes) return false;
      db().prepare("UPDATE projects SET resumed_at = datetime('now'), judged_visits = ?, spread_hit = NULL, spread_extended = NULL WHERE id = ?").run(projectTotals(r.id).visits, r.id);
      markSpreadBase(r.id);
      return true;
    })();
    if (!claimed) continue;
    const card = lastRelaunchCard(r.id);
    let posted: string[] = [];
    let error = "";
    try {
      posted = await (deps.post ?? (async (id: number, a: string) => (await import("./sns")).postRelaunch(id, a)))(r.id, card?.announce ?? "");
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    }
    const where = posted.length ? `${posted.join("・")}に投稿しました` : `投稿はできませんでした${error ? `（${error}）` : "（自動投稿がオフ・止めている・予算 など）"}`;
    logEvent(r.id, "system", "relaunch", `大きめの更新「${card?.title ?? ""}」で出し直しました。${where}。判定はここから数え直します（出し直しは1回まで。届かなければ撤退）`);
    (deps.notify ?? notifyHuman)(`#${r.id}「${r.title}」を出し直しました（${where}）`);
    n++;
  }
  return n;
}

// その作品のいちばん新しい出し直しの更新（開発待ちの payload の update）
export function lastRelaunchCard(projectId: number): HitUpdateCard | null {
  const raw = db().prepare("SELECT payload FROM approvals WHERE project_id = ? AND kind = 'dev' AND json_valid(payload) AND json_extract(payload, '$.update.trigger') = 'relaunch' ORDER BY id DESC LIMIT 1").pluck().get(projectId) as string | undefined;
  return raw ? (JSON.parse(raw) as { update: HitUpdateCard }).update : null;
}
