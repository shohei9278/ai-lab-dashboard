import { isObj, isStr } from "./ai";
import { db, getSettings, type ProjectRow } from "./db";
import { hitCoreLine, hitCoreWaiting, hitLesson, seriesChain, startedFalling } from "./hitSeries";
import { checkRule, pendingCheck, saveCheck, type ImproveCheck } from "./improveCheck";
import { fromDbTime } from "./publishSchedule";
import { getProject, logEvent } from "./loop";
import { outsideText } from "./outside";
import { withExternalRule } from "./untrusted";
import { notifyHuman } from "./liveNotify";
import { draftPosts, postPromo } from "./sns";
import { promoLaunchOnly } from "./promoNews";
import { AUTO_PLATFORMS, autoPlatforms, postAllowed, type AutoPlatform } from "./snsApi";
import { bufferConfigured } from "./bufferPost";
import { endRelaunch, scheduleRelaunchPost } from "./relaunch";

// 当たった作品の大きめの更新（12/19 に運営者が決めた）
// #102（捕手30人連続アウト）に、遊んだ人の声から練習モードを足して、お知らせを出したら反応があった。今の自動の改善は、1つずつ効き目を測る小さな直しが中心で、
// 遊んだ人の声から遊び方を足すことと、更新を知らせる投稿はなかった。シリーズ（題材替え）とは別の伸ばし方として、当たった作品に遊び方を足す
// - きっかけ: 当たった作品が落ち始めた（シリーズの公開に使っている目安と同じ）か、前の更新のあとに遊んだ人の声が届いた
// - AI が足すものを1つ決め、ルーティン（Claude Code）に作らせる。入れたら、運営者が遊んで決める（公開中の作品の差し替えは、いつもの「修正したツールに差し替える」の判断待ち）
//   （全部を自動にしない: #106 で、ルーティンの作り直しが、指示しても遊び方の不具合を残し、チェックもコードを読むだけで見落とした。当たった作品を壊すと損が大きい）
// - 運営者が承認して差し替わったら、お知らせの投稿を作り、更新とお知らせをひとまとめにして前の版と答え合わせをする
export const HIT_UPDATE_GAP_DAYS = 7; // 同じ作品の更新は、前の更新を頼んでから、この日数をあける
export const HIT_UPDATE_TITLE_MAX = 40;
export const HIT_UPDATE_INSTRUCTION_MAX = 1200;
export const HIT_UPDATE_ANNOUNCE_MAX = 80;
export const HIT_UPDATE_SCENE = "当たりの大きめの更新";

// relaunch: 集客中の作品の出し直し（relaunch.ts。当たりではない。差し替わったらお知らせの代わりに出し直しの枠に入れる）
export type HitUpdateTrigger = "voice" | "falling" | "relaunch";
export type HitUpdateDue = { id: number; title: string; trigger: HitUpdateTrigger; why: string };
// 開発待ちの payload の update に残すもの（done: 差し替わった・見送られたあとに付ける。announced: 差し替わったときに false にし、お知らせと運営者への知らせを終えたら true にする）
export type HitUpdateCard = { title: string; why: string; announce: string; trigger: HitUpdateTrigger; plan: ImproveCheck; done?: "published" | "rejected"; announced?: boolean };
export type HitUpdateIdea = { title: string; why: string; instruction: string; announce: string; check?: unknown };

const lastRequest = (id: number) => db().prepare("SELECT MAX(at) FROM events WHERE project_id = ? AND kind = 'hit-update'").pluck().get(id) as string | null;

// 大きめの更新を考える当たり（today: 日本時間の今日）。声が届いた作品を先にする
// - 全体で1日1件まで（考えるのにも作るのにも費用がかかるため。試した印は経過の hit-update）
// - 公開中のツールで、当たり（広がるの当たり・育てる段階）。運営者が「悪い」と印を付けた作品は除く
// - その作品に判断待ちがある・前の直しの答え合わせを待っている・前の更新を頼んでから HIT_UPDATE_GAP_DAYS 日たっていない ときは考えない
const ELIGIBLE = `p.demo = 0 AND p.kind = 'tool' AND p.stage = 'live' AND p.public_slug IS NOT NULL AND p.public_version IS NOT NULL
  AND (p.spread_hit = 1 OR p.growth_phase = 1) AND COALESCE(p.human_review, '') != 'bad'
  AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.project_id = p.id AND a.status = 'pending')`;
// 作品が今も大きめの更新を頼んでよい状態か（1日1件・間隔の決まりは見ない）。AI が考えている間に、判断待ちができた・「悪い」と印を付けた・公開を止めた などを、頼む直前に見直す（PR #487 の ai-review の指摘）
export const hitUpdateEligible = (id: number, now = Date.now()): boolean =>
  !!db().prepare(`SELECT 1 FROM projects p WHERE p.id = ? AND ${ELIGIBLE}`).get(id) && !pendingCheck(id, now);

export function hitUpdateDue(today: string, now = Date.now()): HitUpdateDue[] {
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'hit-update' AND date(at, '+9 hours') = ?").get(today)) return [];
  const rows = db().prepare(`SELECT id, title, published_at FROM projects p WHERE ${ELIGIBLE} ORDER BY id`).all() as { id: number; title: string; published_at: string | null }[];
  const out: HitUpdateDue[] = [];
  for (const r of rows) {
    const last = lastRequest(r.id);
    if (last && fromDbTime(last) > now - HIT_UPDATE_GAP_DAYS * 86_400_000) continue;
    if (pendingCheck(r.id, now)) continue;
    // AI が書いた芯を運営者がまだ確かめていない当たりは、更新も考えない（hitSeries.ts の hitCoreWaiting）
    if (hitCoreWaiting(r.id)) continue;
    // 声は、前の更新を頼んだあと（まだなければ公開のあと）に届いた、文のあるものだけ数える（選ぶだけの質問の答えは数えない）
    const since = last ?? r.published_at ?? "1970-01-01 00:00:00";
    const voices = db().prepare("SELECT COUNT(*) FROM external_voices WHERE project_id = ? AND TRIM(text) != '' AND datetime(at) > datetime(?)").pluck().get(r.id, since) as number;
    if (voices > 0) {
      out.push({ id: r.id, title: r.title, trigger: "voice", why: `${last ? "前の更新を頼んだあと" : "公開のあと"}に、遊んだ人の声が${voices}件届いた` });
      continue;
    }
    const fell = startedFalling(r.id, today);
    if (fell) out.push({ id: r.id, title: r.title, trigger: "falling", why: `訪問が落ち始めた（いちばん多い日 ${fell.peakDay.slice(5)} に${fell.peak}人・前の日 ${fell.yesterday}人）` });
  }
  return out.sort((a, b) => (a.trigger === b.trigger ? 0 : a.trigger === "voice" ? -1 : 1));
}

// その作品で前に頼んだ大きめの更新（同じものを選ばせないため）
export function pastHitUpdates(projectId: number): string[] {
  const rows = db().prepare("SELECT status, json_extract(payload, '$.update.title') AS title, json_extract(payload, '$.update.done') AS done FROM approvals WHERE project_id = ? AND kind = 'dev' AND json_valid(payload) AND json_extract(payload, '$.update.title') IS NOT NULL ORDER BY id")
    .all(projectId) as { status: string; title: string; done: string | null }[];
  return rows.map((r) => `${r.title}（${r.done === "published" ? "出した" : r.done === "rejected" || r.status === "rejected" ? "見送った" : "作っている途中"}）`);
}

export function hitUpdateSystem(): string {
  return `あなたは、当たった遊びのツールに足す「大きめの更新」を1つ決める担当です。小さな直し（文言・色・配置・数値の調整・不具合の直し）ではなく、遊んだ人がもう一度来たくなる、遊び方の追加を1つ選びます（例: 新しい種類・モード・場面・相手・集める要素を足す）。
決まり:
- 当たった芯は必ず残す。今の遊び方・見た目・記録・シェアは壊さず、足す形にする（今の遊び方を別のものに置き換えない）
- 遊んだ人の声に、足してほしい遊び方があれば、それを優先する
- 今のツールの中で作れる大きさにする（新しい外部の仕組み・ログイン・サーバーへの保存は使わない）
- 前に頼んだ更新と同じものは選ばない
- 足す値打ちのある案がなければ、skip に理由を書く
- title: 足すものの短い名前（${HIT_UPDATE_TITLE_MAX}文字まで）
- why: なぜこれを足すと、遊んだ人がもう一度来ると考えるか（1文）
- instruction: ツールを作る Claude Code への直す指示。番号を付けて3〜6項目。何を足すか、どこから入るか（ボタン・選び方）、足したものの遊び方、今の遊び方を残すこと を具体的に書く。秒・回数などの数字は書く（チェックがコードの値と見比べる）。${HIT_UPDATE_INSTRUCTION_MAX}文字まで
- announce: 更新のお知らせの投稿に使う、何を足したかの一言（${HIT_UPDATE_ANNOUNCE_MAX}文字まで。遊んだ人の数などの実績や、誇大な言い方は書かない）
- ${checkRule("tool")}
形式: {"skip":null,"title":"…","why":"…","instruction":"1. …","announce":"…","check":{"why":"…","metric":"…","min_visits":30,"days":7}} または {"skip":"理由"}`;
}

export function hitUpdateUser(p: ProjectRow, due: HitUpdateDue): string {
  const lesson = hitLesson([p.id, seriesChain(p.id).root]);
  const core = hitCoreLine(p.id);
  const past = pastHitUpdates(p.id);
  return `ツール名: ${p.title}\n対象: ${p.target}\n中身: ${p.solution}${core ? `\n${core}` : ""}${lesson ? `\nなぜ当たったか（教訓）: ${lesson}` : ""}\n今回考えるきっかけ: ${due.why}\n前に頼んだ大きめの更新: ${past.length ? past.join(" / ") : "まだない"}\n\n${outsideText(p.id, HIT_UPDATE_SCENE, { voices: 20, comments: 10 })}`;
}

export const hitUpdateSystemFor = (user: string) => withExternalRule(hitUpdateSystem(), user);

export type HitUpdateAnswer = { skip: string } | (HitUpdateIdea & { skip?: null });
export const isHitUpdateAnswer = (v: unknown): v is HitUpdateAnswer =>
  isObj(v) && (isStr(v.skip) || (isStr(v.title) && isStr(v.instruction) && isStr(v.announce) && (v.why === undefined || typeof v.why === "string")));

// 長さをそろえる（AI が上限を超えて書いても、そのまま開発待ちやお知らせに使わない）
export function trimHitUpdate(v: HitUpdateIdea): HitUpdateIdea {
  return {
    title: v.title.trim().slice(0, HIT_UPDATE_TITLE_MAX),
    why: (v.why ?? "").trim().slice(0, 200),
    instruction: v.instruction.trim().slice(0, HIT_UPDATE_INSTRUCTION_MAX),
    announce: v.announce.trim().slice(0, HIT_UPDATE_ANNOUNCE_MAX),
    check: v.check,
  };
}

// ルーティンに渡す直す指示（今の遊び方を残すことを、AI の書き方に任せずに頭に付ける）
export const hitUpdateInstruction = (u: Pick<HitUpdateIdea, "title" | "instruction">) =>
  `大きめの更新「${u.title}」を足す（当たった作品に遊び方を足す。今の遊び方・見た目・記録・シェアはそのまま残し、足したものは選んで入れるようにする）。\n${u.instruction}`;

// お知らせの投稿を書く AI への希望
export const announceHint = (announce: string) =>
  `更新のお知らせ: 新しく「${announce}」を足した。書き出しで、足したことを知らせる（前からあったようには書かない。まだ遊んだことのない人にも、足したものが何か分かるように）`;

type AnnounceDeps = {
  draft?: (projectId: number, hint: string) => Promise<unknown>;
  post?: (projectId: number, platform: AutoPlatform, hint: string) => Promise<unknown>;
  notify?: (text: string) => void;
  now?: () => number;
  platforms?: () => AutoPlatform[];
  bufferReady?: () => boolean;
};

// 差し替わったときのお知らせ。自動投稿がオンなら、費用のかからない場所にその場で1件ずつ出す（公開したときの宣伝と同じ決まり。postOnPublish）
// 夜中に出たときも、その場で出す（12/20 に運営者が決めた。前は8〜22時の外なら X の下書きだけで、#102 の「変化球チャレンジ」のお知らせが出ないままだった）
// - Threads・Bluesky と、Buffer につながっている X（文だけの投稿は Buffer で出せば費用がかからない。bufferPost.ts）
//   （前は X を費用のかかる場所として下書きだけにしていて、#78 の図鑑のお知らせが X に出なかった。12/19 に運営者が直すと決めた）
// - X に出せなかった（Buffer につながっていない・自動投稿がオフ・失敗した）ときは、X の下書きを1件作る（運営者が手で出せるように）
// 投稿を止めている作品（運営者が「悪い」と印を付けた・SNS を止めた）は、お知らせは出さず、運営者への知らせだけ出す（PR #487 の ai-review の指摘）
export async function announceHitUpdate(projectId: number, card: Pick<HitUpdateCard, "title" | "announce">, deps: AnnounceDeps = {}): Promise<void> {
  const p = getProject(projectId);
  if (!p) return;
  const notify = deps.notify ?? notifyHuman;
  const head = `#${projectId}「${p.title}」に大きめの更新「${card.title}」を出しました。`;
  if (!p.public_slug || p.human_review === "bad" || p.sns_paused) {
    notify(`${head}この作品は投稿を止めているので、お知らせは出していません`);
    return;
  }
  // 宣伝を公開したときだけにしているときは、お知らせの投稿も下書きも作らない（12/24 に運営者が決めた）
  if (promoLaunchOnly()) {
    notify(`${head}宣伝は作品を公開したときだけにしているので、お知らせは出していません（設定で変えられます）`);
    return;
  }
  const hint = announceHint(card.announce);
  const draft = deps.draft ?? ((id: number, h: string) => draftPosts(id, 1, h, "x"));
  const post = deps.post ?? ((id: number, pl: AutoPlatform, h: string) => postPromo(id, pl, h));
  const bufferReady = deps.bufferReady ?? bufferConfigured;
  const free = (pl: AutoPlatform) => AUTO_PLATFORMS[pl].costUsd === 0 || (pl === "x" && bufferReady());
  const s = getSettings();
  const posted: string[] = [];
  if (s.autoPost && !s.killSwitch) {
    for (const platform of (deps.platforms ?? autoPlatforms)()) {
      if (!free(platform) || !postAllowed(platform, "promo", projectId)) continue;
      try {
        if (await post(projectId, platform, hint)) posted.push(platform);
      } catch (e) {
        logEvent(projectId, "system", "sns-auto-error", `大きめの更新のお知らせ（${AUTO_PLATFORMS[platform].label}）でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      }
    }
  }
  let drafted = false;
  if (!posted.includes("x")) {
    try {
      await draft(projectId, hint);
      drafted = true;
    } catch (e) {
      logEvent(projectId, "system", "sns-auto-error", `大きめの更新のお知らせ（X の下書き）でエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  }
  const labels = posted.map((pl) => AUTO_PLATFORMS[pl as AutoPlatform].label);
  const xText = posted.includes("x") ? "" : drafted ? "X のお知らせは下書きを作りました（手で出せます）" : "X のお知らせの下書きは作れませんでした（案件の画面から作れます）";
  notify(`${head}${[labels.length ? `お知らせを${labels.join("・")}に出しました` : "", xText].filter(Boolean).join("。")}`);
}

// 運営者が承認して差し替わった大きめの更新に、答え合わせを付けて、お知らせを出す（5分ごとの見回りから呼ぶ）
// 開発待ちのあとの、最初の公開の判断で決める（その間の公開の修正の指示・開発待ちの頼み直しは飛ばす。plan.ts の finishApprovedImproves と同じ読み方）
// 見送られた（公開の判断・開発待ちの却下）ら、done に rejected を残して、もう見ない
// 差し替わった印・答え合わせと一緒に「お知らせはまだ」（announced: false）を残し、お知らせと知らせを終えたら true にする。
// 途中で止まったら、次の見回りが、まだのお知らせから出し直す（PR #487 の ai-review の指摘）
// 答え合わせは、差し替わったのを見つけた時刻から始める（承認して予約したときに、承認から差し替えまでの間を答え合わせに入れない。見回りは5分ごと。PR #487 の ai-review の指摘）
export async function finishHitUpdates(deps: AnnounceDeps = {}): Promise<number> {
  const now = deps.now ?? Date.now;
  const setAnnounced = (id: number) => db().prepare("UPDATE approvals SET payload = json_set(payload, '$.update.announced', json('true')) WHERE id = ?").run(id);
  const unsent = db().prepare(`SELECT id, project_id, payload FROM approvals WHERE kind = 'dev' AND json_valid(payload) AND json_extract(payload, '$.update.done') = 'published'
    AND json_extract(payload, '$.update.announced') = 0 ORDER BY id`).all() as { id: number; project_id: number; payload: string }[];
  for (const a of unsent) {
    await announceHitUpdate(a.project_id, (JSON.parse(a.payload) as { update: HitUpdateCard }).update, deps);
    setAnnounced(a.id);
  }
  const devs = db().prepare(`SELECT id, project_id, payload FROM approvals WHERE kind = 'dev' AND status = 'approved' AND json_valid(payload)
    AND json_extract(payload, '$.update.title') IS NOT NULL AND json_extract(payload, '$.update.done') IS NULL ORDER BY id`).all() as { id: number; project_id: number; payload: string }[];
  let n = 0;
  for (const a of devs) {
    const first = db().prepare(`SELECT kind, status, lp_version, decided_at FROM approvals WHERE project_id = ? AND id > ? AND kind IN ('publish', 'dev')
      AND NOT (kind = 'publish' AND status = 'revised') AND NOT (kind = 'dev' AND status IN ('approved', 'revised')) ORDER BY id LIMIT 1`).get(a.project_id, a.id) as { kind: string; status: string; lp_version: number | null; decided_at: string | null } | undefined;
    if (!first || first.status === "pending") continue;
    const mark = (done: HitUpdateCard["done"]) => db().prepare("UPDATE approvals SET payload = json_set(payload, '$.update.done', ?) WHERE id = ?").run(done, a.id);
    const card = (JSON.parse(a.payload) as { update: HitUpdateCard }).update;
    if (first.status !== "approved" || first.kind !== "publish") {
      mark("rejected");
      if (card.trigger === "relaunch") {
        await endRelaunch(a.project_id, `大きめの更新「${card.title}」が見送られた`);
        continue;
      }
      logEvent(a.project_id, "human", "hit-update-rejected", `大きめの更新「${card.title}」は出さないことになりました（前の版のまま集客を続けます）`);
      continue;
    }
    const version = first.lp_version;
    const live = getProject(a.project_id)?.public_version ?? null;
    // 承認して予約したなど、まだ差し替わっていなければ待つ
    if (!version || !first.decided_at || live !== version) continue;
    // 印と答え合わせは一緒に残す（印が残れば2回目は通らない）
    // 出し直しの更新は、お知らせを出さず、出し直しの枠（21時）に入れる（投稿は relaunchDue が、その時刻に新作と同じく動画付きで出す）
    if (card.trigger === "relaunch") {
      db().transaction(() => {
        mark("published");
        db().prepare("UPDATE approvals SET payload = json_set(payload, '$.update.announced', json('true')) WHERE id = ?").run(a.id);
        if (card.plan.before !== version) saveCheck(a.project_id, version, { ...card.plan, at: new Date(now()).toISOString() });
        // 締め切りは、差し替わった時刻（公開の判断を承認した時刻）で見る。出し直しを終えていたら（あきらめた・見送った）枠は当てない
        scheduleRelaunchPost(a.project_id, card.title, fromDbTime(first.decided_at!), now());
      })();
      n++;
      continue;
    }
    db().transaction(() => {
      mark("published");
      db().prepare("UPDATE approvals SET payload = json_set(payload, '$.update.announced', json('false')) WHERE id = ?").run(a.id);
      if (card.plan.before !== version) saveCheck(a.project_id, version, { ...card.plan, at: new Date(now()).toISOString() });
    })();
    logEvent(a.project_id, "system", "hit-update-published", `大きめの更新「${card.title}」を第${version}版で出しました。お知らせを出し、前の版と答え合わせをします`);
    n++;
    await announceHitUpdate(a.project_id, card, deps);
    setAnnounced(a.id);
  }
  return n;
}
