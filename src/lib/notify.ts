import { db, getSettings, saveSettings } from "./db";
import { budgetState } from "./budget";
import { waitingItems } from "./overview";
import { DASHBOARD_URL } from "../../lp-site/src/lib/site";
import { modelInfo } from "./models";
import { BOTTLENECK_LABEL, GOAL_LABEL, planFor, planProgress } from "./plan";
import { jstDay } from "./sns";
import type { DiaryContent } from "./diary";

// 1日1回、「今日あったこと・失敗・あなたの確認待ち」をまとめてスマホに届ける
// 送り先は NOTIFY_WEBHOOK_URL（.env.local）。Discord の Webhook URL がおすすめ（Slack の Incoming Webhook でも届く）

// その日の計画の達成度（計画がある日だけ）
function planLine(day: string): string[] {
  const plan = planFor(day);
  if (!plan) return [];
  const g = planProgress(plan);
  return [`・今日の計画: ネック「${BOTTLENECK_LABEL[g.content.bottleneck].split("（")[0]}」予定 ${g.done}/${g.total}件 済み${g.failed ? `（失敗${g.failed}件）` : ""}・目標 ${g.goals.map((x) => `${GOAL_LABEL[x.metric]} ${x.actual}/${x.target}`).join("・") || "なし"}`];
}

// 前の日の日報を書いて、まとめと一緒に送る時刻（日本時間。日付が変わったあと。12/20 に運営者が22時から変えた）
export const NIGHTLY_HOUR = 0;
// 前の日の日報が書けないとき、まとめを待つのはこの時刻まで（日本時間。過ぎたら日報なしで送る）
export const DIGEST_WAIT_UNTIL_HOUR = 2;

const DIARY_URL = `${DASHBOARD_URL}/diary`;
const jstNow = () => new Date(Date.now() + 9 * 3_600_000);
const diaryOf = (day: string) => db().prepare("SELECT model_id, content FROM daily_reports WHERE day = ?").get(day) as { model_id: string; content: string } | undefined;
// その日が終わってから書いた（確定の数字の）日報があるか。画面から頼んで、その日のうちに書いた途中の日報は数えない（PR #499 の ai-review の指摘）
// 書いた時刻（numbers.at）を残す前の日報は、書き直さないよう、確定とみなす
export function diaryFinal(day: string): boolean {
  const row = diaryOf(day);
  if (!row) return false;
  const at = (JSON.parse(row.content) as DiaryContent).numbers?.at;
  return !at || jstDay(new Date(at)) > day;
}

// その日の日報の見出し・やったこと・明日のこと（残りはリンク先で読む）
function diaryLines(day: string): string[] {
  const row = diaryOf(day);
  if (!row) return [];
  const c = JSON.parse(row.content) as DiaryContent;
  return [
    `\n**${day.slice(5).replace("-", "/")} の日報**（担当 ${modelInfo(row.model_id).label}）\n${c.headline}`,
    ...c.did.map((x) => `- ${x}`),
    ...(c.tomorrow ? [`明日: ${c.tomorrow}`] : []),
    `続きはこちら: ${DIARY_URL}`,
  ];
}

export const notifyConfigured = () => !!process.env.NOTIFY_WEBHOOK_URL;

export async function sendNotify(text: string): Promise<void> {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) throw new Error("NOTIFY_WEBHOOK_URL が設定されていません");
  const slack = /hooks\.slack\.com/.test(url);
  // Discord は1回に2000文字まで。長いときは分けて送る
  const chunks = slack ? [text] : text.match(/[\s\S]{1,1900}(?:\n|$)/g) ?? [text];
  for (const c of chunks) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(slack ? { text: c } : { content: c, allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) throw new Error(`通知を送れませんでした（${res.status}）`);
  }
}

const count = (sql: string, ...args: unknown[]) => (db().prepare(sql).get(...args) as { n: number }).n;

// その日（日本時間）のまとめ。毎日の自動は、0時すぎに前の日の分を送る（maybeDailyDigest）。画面から送るときは今日の分
export function buildDigest(day = jstDay()): string {
  const s = getSettings();
  // その日（日本時間）の出来事だけを数える
  const onDay = (col: string) => `date(${col}, '+9 hours') = '${day.replace(/[^0-9-]/g, "")}'`;
  const titles = (kind: string) =>
    (db().prepare(`SELECT p.title FROM events e JOIN projects p ON p.id = e.project_id WHERE e.kind = ? AND ${onDay("e.at")}`).all(kind) as { title: string }[]).map((x) => x.title);
  const ideas = titles("idea");
  const published = titles("publish");
  const decisions = db().prepare(`SELECT p.title, e.message FROM events e JOIN projects p ON p.id = e.project_id WHERE e.kind IN ('auto-decision', 'rethink', 'grow', 'auto-improve', 'judge') AND ${onDay("e.at")}`).all() as { title: string; message: string }[];
  const posts = db().prepare(`SELECT platform, COUNT(*) AS n FROM sns_posts WHERE status = 'posted' AND ${onDay("posted_at")} GROUP BY platform`).all() as { platform: string; n: number }[];
  const visits = db().prepare("SELECT COALESCE(SUM(m.visits), 0) AS v, COALESCE(SUM(m.signups), 0) AS c FROM metrics m JOIN projects p ON p.id = m.project_id WHERE p.demo = 0 AND m.source = 'real' AND m.day = ?").get(day) as { v: number; c: number };
  const errors = db().prepare(`SELECT message FROM events WHERE kind LIKE '%error%' AND ${onDay("at")} ORDER BY id DESC`).all() as { message: string }[];
  const comments = count("SELECT COUNT(*) AS n FROM sns_comments WHERE status = 'new'");
  const waiting = waitingItems();
  const b = budgetState();
  const label: Record<string, string> = { x: "X", threads: "Threads", bluesky: "Bluesky" };
  const lines = [
    `**AI Product Lab の1日のまとめ**（${day.replace(/-/g, "/")}）`,
    `・新しい案件: ${ideas.length ? ideas.join("、") : "なし"}`,
    `・公開: ${published.length ? published.join("、") : "なし"}`,
    `・判断: ${decisions.length ? decisions.map((d) => `${d.title}（${d.message.slice(0, 40)}）`).join(" / ") : "なし"}`,
    ...planLine(day),
    `・SNSへの投稿: ${posts.length ? posts.map((p) => `${label[p.platform] ?? p.platform} ${p.n}件`).join("・") : "なし"}`,
    `・この日の訪問 ${visits.v}人・登録/利用 ${visits.c}人`,
    `・AIの費用: 今月 約${Math.round(b.spent).toLocaleString("ja-JP")}円 / 予算 ${s.monthlyBudgetJpy.toLocaleString("ja-JP")}円（月末の見込み 約${Math.round(b.projected).toLocaleString("ja-JP")}円）`,
    ...diaryLines(day),
  ];
  if (errors.length) {
    // 同じ失敗はまとめる
    const grouped = new Map<string, number>();
    for (const e of errors) grouped.set(e.message.slice(0, 120), (grouped.get(e.message.slice(0, 120)) ?? 0) + 1);
    lines.push(`\n**失敗 ${errors.length}件**\n${[...grouped].slice(0, 5).map(([m, n]) => `- ${m}${n > 1 ? `（×${n}）` : ""}`).join("\n")}`);
  }
  if (waiting.length || comments) {
    lines.push(`\n**あなたの確認待ち ${waiting.length}件**`);
    lines.push(...waiting.slice(0, 8).map((w) => `- ${w.title}（${{ idea: "アイデアの採用", data: "じっくり案件のデータの確認", dev: "じっくり案件の開発（Claude Code）", core: "当たった芯の確認", mock: "作り込む前のモック", publish: "公開", decision: "判断", stuck: "作業が止まっている", publishFail: "公開・受付終了の失敗", notify: "登録者への連絡", review: "AIだけで公開した分の確認", comment: "SNSのコメント" }[w.kind]}）`));
  } else {
    lines.push("\nあなたの確認待ちはありません。");
  }
  if (s.killSwitch) lines.unshift("**緊急停止中です。AIは何もしていません。**");
  return lines.join("\n");
}

// 1日に1回だけ送る（0時すぎに、前の日の日報の処理から呼ぶ。day: まとめる日）
export async function maybeDailyDigest(day: string) {
  const s = getSettings();
  if (!notifyConfigured()) return;
  if (s.lastDigest && s.lastDigest >= day) return;
  // 日報を書けなかったときは1時間後に書き直すので、それを待つ。DIGEST_WAIT_UNTIL_HOUR 時を過ぎたら日報なしで送る
  const waiting = jstNow().getUTCHours() < DIGEST_WAIT_UNTIL_HOUR;
  if (s.dailyReport && !s.killSwitch && planFor(day) && !diaryFinal(day) && waiting) return;
  await sendNotify(buildDigest(day));
  saveSettings({ lastDigest: day });
}
