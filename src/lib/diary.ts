import { callJson, isObj, isStr } from "./ai";
import { db, getSettings } from "./db";
import { logEvent } from "./loop";
import { modelInfo } from "./models";
import { DIGEST_WAIT_UNTIL_HOUR, diaryFinal, maybeDailyDigest } from "./notify";
import { AIMS, isAim } from "./aims";
import { BOTTLENECK_LABEL, TASK_KIND_LABEL, dayActuals, dayTopText, pauseRuleFor, planFor, planProgress, type PlanContent, type PlanRow } from "./plan";
import { jstDay } from "./sns";

// 日報: 毎晩（その日の投稿が終わる22時以降）、朝会の担当AIが1日の結果を書く。朝の計画と違い「実際にどうだったか」の記録
// 運営者の note に貼る下書きと画像も作っていたが、運営者が「中身の話ができない」として不要と決めたので作らない（列は空で入れる）

export type DiaryContent = {
  headline: string;
  did: string[];
  learned: string[];
  failed: string[];
  tomorrow: string;
  numbers: { done: number; total: number; visits: number; conversions: number; predictedVisits: number | null; predictedConversions: number | null; bottleneck: string; at?: string };
};
export type DiaryImage = { file: string; label: string };
export type DiaryRow = { id: number; day: string; created_at: string; model_id: string; content: string; note_title: string; note_body: string; images: string };

// 日本時間の「時:分」（日報を書いた時刻を、AIと画面に伝えるため）
const jstHm = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

// 日報に出す訪問・利用の数字。日報は22時に書くので、そのとき保存した数字には、夜に公開した作品の22時以降の訪問が入らない（12/17 は保存が195人、確定は566人。提案箱 #259）
// 今日より前の日は、その日の確定の合計（dayActuals。予想の答え合わせ /lab と同じ数え方）を出し、保存した数字と違えば書いた時点の数字（written）も返す。今日の日報は保存した数字のまま
export function diaryNumbers(d: Pick<DiaryRow, "day" | "created_at" | "content">, today = jstDay()) {
  const n = (JSON.parse(d.content) as DiaryContent).numbers;
  if (d.day >= today) return { visits: n.visits, conversions: n.conversions, written: null };
  const a = dayActuals(d.day);
  const same = a.visits === n.visits && a.conversions === n.conversions;
  // 書いた時刻を残す前の日報は、日報の行を作った時刻（UTC の datetime）で代える
  const at = new Date(n.at ?? `${d.created_at.replace(" ", "T")}Z`);
  const hour = Number.isNaN(at.getTime()) ? null : Number(jstHm(at).slice(0, 2));
  return { visits: a.visits, conversions: a.conversions, written: same ? null : { visits: n.visits, conversions: n.conversions, hour } };
}

export function listDiaries(limit = 60): DiaryRow[] {
  return db().prepare("SELECT * FROM daily_reports ORDER BY day DESC LIMIT ?").all(limit) as DiaryRow[];
}

// 日報のプロンプト（AIは呼ばない。テストで材料を確かめられるように分けている）
export function diaryPrompt(day: string, plan: PlanRow, now = new Date()) {
  const g = planProgress(plan);
  const c = JSON.parse(plan.content) as PlanContent;
  // 朝会が新しい案件づくりを休むと決めたか。休む日も「広がる」は別の枠で作る決まり（loop.ts の pausedDaily）を渡さないと、
  // 決まりどおりの新作を「休む方針なのに作った」と失敗に書いてしまう（12/4 の日報。提案箱 #167）
  // 休む理由と決まりは、毎日の自動実行が可否を決めた時点の記録（pauseRuleFor）を使う。日報を書く時点の設定や、あとで作り直した計画は見ない（PR #339 の ai-review の指摘）
  // 同じ日に何度か動いたときは、先に進んだ実行の記録が残る（止まった実行では上書きしない。plan.ts の recordPauseRule）
  // 記録がない日（自動実行が休む判断まで来ていない日）だけ、計画の休む・休まないを書く
  const rule = pauseRuleFor(day);
  const made = db().prepare(
    `SELECT id, title, aim, date(created_at, '+9 hours') AS created, published_at, date(published_at, '+9 hours') AS published FROM projects
     WHERE demo = 0 AND (date(created_at, '+9 hours') = ? OR date(published_at, '+9 hours') = ?) ORDER BY id LIMIT 10`,
  ).all(day, day) as { id: number; title: string; aim: string | null; created: string | null; published_at: string | null; published: string | null }[];
  // 今日作った案件ごとの、作った実行で使った決まり（日付の記録があとの実行で変わっても、作ったときの決まりを渡す。PR #339 の ai-review の指摘）
  const madeRules = made.filter((p) => p.created === day).map((p) => rule?.projects?.[String(p.id)]).filter((r) => !!r);
  const spreadMade = madeRules.some((r) => r.reason !== null && r.spread_on_pause && !r.hot);
  const spreadRule = (rule?.reason && rule.spread_on_pause) || spreadMade
    ? "\n運営者が決めた決まり: 休む日も「広がる」の案件は別の枠で、枠が空いていれば作る（当たりの兆しで集中する日は作らない。12/2 に運営者が決めた）"
      + (rule?.reason && rule.hot && !spreadMade ? "。今日は当たりの兆しで集中する日なので「広がる」も休む" : "")
    : "";
  const pauseLine = rule
    ? rule.reason === null ? `休まない${spreadRule}` : `休む（${rule.reason}）${spreadRule}`
    : !plan.pause_new ? "休まない" : `休む（${c.pause_reason || "今ある案件の集客を優先"}）`;
  const aimLabel = (aim: string | null) => (isAim(aim) ? AIMS[aim].label : "なし");
  // 作った実行が休む日だったら、その案件の行に添える（「広がる」は別の枠で作る決まりで作った、と分かるように）
  const madeNote = (id: number) => {
    const r = rule?.projects?.[String(id)];
    return r?.reason ? `。作ったとき: 休む日（${r.reason}）の「広がる」は別の枠で作る決まりで作成` : "";
  };
  // 日報は誰でも読めるページと Discord に出るので、まだ公開していない案件は番号と題名を渡さず、ねらいごとの件数だけにする（PR #339 の ai-review の指摘）
  const shown = made.filter((p) => p.published_at);
  const hidden = new Map<string, number>();
  for (const p of made.filter((x) => !x.published_at)) {
    const key = `${aimLabel(p.aim)}（作成${madeNote(p.id)}。題名はまだ出さない）`;
    hidden.set(key, (hidden.get(key) ?? 0) + 1);
  }
  const madeLines = [
    ...shown.map((p) => `- #${p.id}「${p.title}」ねらい: ${aimLabel(p.aim)}（${[p.created === day ? "作成" : "", p.published === day ? "公開" : ""].filter(Boolean).join("・")}${p.created === day ? madeNote(p.id) : ""}）`),
    ...[...hidden].map(([key, n]) => `- まだ公開していない案件 ${n}件 ねらい: ${key}`),
  ];
  const bottleneck = BOTTLENECK_LABEL[g.content.bottleneck].split("（")[0];
  // 夜に公開した作品の訪問は22時以降に集まるので、いまの数字が途中だと分かるように書いた時刻を添える（提案箱 #259）
  // 保存する numbers の実測（g.actual）と時刻（at）も、AIを呼ぶ前のこの時点のものにそろえる（PR #496 の ai-review の指摘）
  // その日が終わってから書くとき（12/20 から、0時すぎに前の日の分を書く）は、確定の数字だと書く
  const ended = jstDay(now) > day;
  const asOf = ended ? "その日の確定の数字" : `${jstHm(now).replace(":", "時")}分の時点。0時までの分は入っていない`;
  const q = (sql: string) => db().prepare(sql).all(day) as Record<string, string>[];
  // 案件を作った出来事（kind = 'idea'）は、まだ公開していない案件の題名を含むので渡さない。作った案件は上の一覧（公開前は件数だけ）で渡す（PR #339 の ai-review の指摘）
  const events = q("SELECT message FROM events WHERE date(at, '+9 hours') = ? AND actor != 'human' AND kind NOT LIKE '%error%' AND kind NOT IN ('sns-draft', 'plan-task', 'backup', 'idea') ORDER BY id DESC LIMIT 40");
  const voices = q("SELECT scene, text FROM voices WHERE date(at, '+9 hours') = ? ORDER BY id DESC LIMIT 12");
  const outside = q("SELECT source, choice, text FROM external_voices WHERE date(at, '+9 hours') = ? ORDER BY id DESC LIMIT 12");
  const research = q("SELECT question, status, summary FROM research WHERE date(at, '+9 hours') = ? ORDER BY id DESC LIMIT 3");
  const effects = q("SELECT scene, change FROM voice_effects WHERE date(at, '+9 hours') = ? ORDER BY id DESC LIMIT 6");
  const system = `あなたは「AIを社員にした、小さなプロダクト会社の実験」の、今日の朝会の担当です。1日の終わりに、朝の計画に対して実際にどうだったかを日報に書きます。日報は誰でも読めるページに載ります。
- headline: 今日を1文で（40文字以内。カードの画像の見出しになる）
- did: 実際にやったこと（2〜4件。予定だけで実行していないものは書かない）
- learned: 分かったこと（0〜3件。件数が少ないときは「まだ偶然の可能性が高い」と添える）
- failed: 効かなかった・できなかったこと（0〜3件。隠さない）
- tomorrow: 明日どう変えるか（1〜2文）
守ること: 数字と出来事は材料にあるものだけを使う。利用者が書いた文はそのまま引用せず要約する。作り話をしない
- 運営者が決めた決まりどおりに動いたこと（材料の「運営者が決めた決まり」）を、失敗や方針違いとして書かない。決まりを変える提案を tomorrow に書かない
形式: {"headline":"","did":[""],"learned":[""],"failed":[""],"tomorrow":""}`;
  const user = `今日: ${day}
朝の方針: ${g.content.focus}（今のネック: ${bottleneck}）
新しい案件づくり: ${pauseLine}
今日作った・公開した案件:
${madeLines.join("\n") || "（なし）"}
予定: ${g.done}/${g.total}件 済み（失敗${g.failed}・見送り${g.skipped}・承認待ち${g.held}）
${g.tasks.map((t) => `- ${t.at_time} ${TASK_KIND_LABEL[t.kind]}${t.platform ? `(${t.platform})` : ""}「${(t.angle ?? "").slice(0, 60)}」→ ${t.status}`).join("\n")}
目標と実測: ${g.goals.map((x) => `${x.metric} ${x.actual}/${x.target}`).join("・") || "なし"}
朝の予想: ${g.prediction ? `訪問${g.prediction.visits}人・登録/利用${g.prediction.conversions}人 → 実測 訪問${g.actual.visits}人・登録/利用${g.actual.conversions}人（${asOf}）` : `なし（実測 訪問${g.actual.visits}人・登録/利用${g.actual.conversions}人（${asOf}））`}${dayTopText(day)}

今日の出来事:
${events.map((e) => `- ${e.message.slice(0, 140)}`).join("\n") || "（なし）"}

外の声（実際の人の反応）:
${outside.map((v) => `- ${v.source} ${v.choice ?? ""} ${v.text.slice(0, 100)}`).join("\n") || "（なし）"}

調べたこと:
${research.map((r) => `- ${r.question} → ${r.status}: ${(r.summary ?? "").slice(0, 200)}`).join("\n") || "（なし）"}

外の声・調べたことで変えた判断:
${effects.map((e) => `- ${e.scene}: ${e.change}`).join("\n") || "（なし）"}

社員のひとこと:
${voices.map((v) => `- ${v.scene}: ${v.text}`).join("\n") || "（なし）"}`;
  return { g, bottleneck, system, user, at: now.toISOString() };
}

// day: 書く日（日本時間）。毎晩の自動は、0時すぎに前の日の分を書く（maybeNightlyReport）。画面から頼んだときは今日の分（途中の数字）
export async function createDiary({ force = false, day = jstDay() }: { force?: boolean; day?: string } = {}): Promise<number> {
  const existing = db().prepare("SELECT id FROM daily_reports WHERE day = ?").get(day) as { id: number } | undefined;
  if (existing && !force) return existing.id;
  const plan = planFor(day);
  if (!plan) throw new Error(`${day} の計画がないため、日報を書けません`);
  const { g, bottleneck, system, user, at } = diaryPrompt(day, plan);
  const out = await callJson<Omit<DiaryContent, "numbers">>({
    purpose: "日報",
    modelId: plan.model_id,
    system,
    user,
    validate: (v): v is Omit<DiaryContent, "numbers"> => isObj(v) && isStr(v.headline) && Array.isArray(v.did),
  });
  const list = (x: unknown) => (Array.isArray(x) ? x.filter(isStr).slice(0, 4).map((t) => t.slice(0, 200)) : []);
  const content: DiaryContent = {
    headline: out.headline.slice(0, 60), did: list(out.did), learned: list(out.learned), failed: list(out.failed), tomorrow: String(out.tomorrow ?? "").slice(0, 300),
    numbers: { done: g.done, total: g.total, visits: g.actual.visits, conversions: g.actual.conversions, predictedVisits: g.prediction?.visits ?? null, predictedConversions: g.prediction?.conversions ?? null, bottleneck, at },
  };
  const label = modelInfo(plan.model_id).label;
  db().prepare(
    `INSERT INTO daily_reports (day, model_id, content, note_title, note_body, images) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET model_id = excluded.model_id, content = excluded.content, note_title = excluded.note_title, note_body = excluded.note_body, images = excluded.images, created_at = datetime('now')`,
  ).run(day, plan.model_id, JSON.stringify(content), "", "", "[]");
  logEvent(null, "ai", "daily-report", `${day} の日報を書きました（担当 ${label}）: ${content.headline}`);
  return (db().prepare("SELECT id FROM daily_reports WHERE day = ?").get(day) as { id: number }).id;
}

// 毎日、日付が変わったあと（日本時間の0時すぎ）に1回: 前の日の日報を書いて、そのまま前の日のまとめとして Discord に送る
// 前は22時に書いていて、夜に公開・投稿した作品の22時以降の訪問が入らなかった（12/17 は日報195人・確定566人。12/20 に運営者が決めた）
// 見回りは数字の取り込み（syncAndJudge）のあとにこれを呼ぶので、前の日の数字は確定してから書く
// 日報を待つ締め切り（2時）を過ぎていたら、日報を書く前にまとめを送る（日報の AI の返事を待って、まとめが遅れないように。PR #499 の ai-review の指摘）
export async function maybeNightlyReport(now = Date.now()) {
  const day = jstDay(new Date(now - 86_400_000));
  const sendDigest = async () => {
    try {
      await maybeDailyDigest(day);
    } catch (e) {
      logEvent(null, "system", "notify-error", `1日のまとめを送れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }
  };
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", hourCycle: "h23" }).format(new Date(now)));
  if (hour >= DIGEST_WAIT_UNTIL_HOUR) await sendDigest();
  await writeDiaryIfDue(day);
  await sendDigest();
}

// その日が終わってから書いた日報がなければ書く。画面から頼んでその日のうちに書いた途中の日報は、確定の数字で書き直す（PR #499 の ai-review の指摘）
// 毎日の計画がオフ（または計画がない）日は書かない。日報は朝の計画に対して書くため。黙って止まらないよう、その日について1回だけ記録を残す（提案箱 #308）
export async function writeDiaryIfDue(day: string) {
  const s = getSettings();
  if (!s.dailyReport || s.killSwitch || diaryFinal(day)) return;
  if (!planFor(day)) {
    const message = `毎日の計画がオフ（または計画がない）ため、${day}の日報は書きませんでした`;
    if (!db().prepare("SELECT 1 FROM events WHERE kind = 'diary-skip' AND message = ?").get(message)) logEvent(null, "system", "diary-skip", message);
    return;
  }
  // 失敗した直後は、1時間あけてから試す
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'diary-error' AND at >= datetime('now', '-1 hours')").get()) return;
  try {
    await createDiary({ day, force: true });
  } catch (e) {
    logEvent(null, "system", "diary-error", `${day} の日報を書けませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
  }
}
