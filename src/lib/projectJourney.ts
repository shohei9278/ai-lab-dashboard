// 案件のあゆみ: 誕生 → 公開 → 反応 → 直し → 結果 → 教訓 を、案件の画面の上のほうに短く並べる
// 12/1 に運営者が決めた（見直しの意見の②。初めて見る人に、案件が一生でどう動いたかを伝えるため）
// - AI は呼ばない。今ある記録（案件・版・試し・数字・投稿・教訓）を並べ直すだけ
// - 来訪者にも見せる。並べるのは、案件の画面・計画の画面・教訓の画面で、もともと来訪者に見せているものだけ
//   （投稿は投稿済みの数だけ。直しは版のメモと答え合わせの結果の名前だけで、AI の予想や数字の書き方は出さない）
import { db, type LpVersionRow, type ProjectRow, type Stage } from "./db";
import { isOwnerIdea } from "./models";
import { AIMS, isAim } from "./aims";
import { END_REASON_LABEL, projectTotals } from "./loop";
import { VERDICT_LABEL as CHECK_VERDICT_LABEL } from "./improveCheck";
import { VERDICT_LABEL as TRIAL_VERDICT_LABEL, type TrialRow } from "./trials";
import { jstMonthDay } from "./format";

export type JourneyKey = "born" | "published" | "reaction" | "fix" | "result" | "lesson";
export const JOURNEY_LABEL: Record<JourneyKey, string> = { born: "誕生", published: "公開", reaction: "反応", fix: "直し", result: "結果", lesson: "教訓" };
export type JourneyStep = {
  key: JourneyKey;
  done: boolean; // まだなら薄く出す
  at: string | null; // MM-DD（日本時間）
  title: string;
  items: string[];
};

// 1つの段に並べる行の上限（多いときは、新しいものから出して「ほか N件」と書く）
export const JOURNEY_MAX_ITEMS = 3;
// 長い文は、「…」も含めて n 文字に収める（見た目の1文字の単位で数え、国旗などの複数の文字でできた絵文字の途中でも切らない。PR #278 の ai-review の指摘）
const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });
export const cut = (s: string, n: number) => {
  const cs = Array.from(graphemes.segment(s), (g) => g.segment);
  return cs.length > n ? `${cs.slice(0, n - 1).join("")}…` : s;
};

export type JourneyInput = {
  p: Pick<ProjectRow, "created_at" | "published_at" | "public_slug" | "auto_published" | "stage" | "end_reason" | "judged_at" | "aim" | "genre" | "idea_model" | "hypothesis" | "spread_hit">;
  author: string | null; // アイデアを考えた AI の名前。伏せるときは null
  convNoun: string; // 事前登録 / 使った人
  versions: Pick<LpVersionRow, "version" | "created_at" | "note" | "check_verdict">[]; // 新しい順でも古い順でもよい
  trials: Pick<TrialRow, "id" | "created_at" | "question" | "status" | "verdict" | "started_at">[];
  visits: number;
  conversions: number;
  firstVisitDay: string | null; // 訪問が初めてあった日（YYYY-MM-DD）
  posts: number; // 投稿済みの宣伝の数
  lessons: { id: number; at: string; text: string }[];
};

const RESULT_TITLE: Record<Stage, string> = {
  idea: "まだ（アイデアの段階）",
  lp: "まだ（作っている途中）",
  live: "まだ（集客しながら、判断に要る数字を待っている）",
  hold: "まだ（集客を止めている。ページは公開したまま）",
  deciding: "まだ（判断待ち）",
  continued: "続ける（育てる段階へ）",
  killed: "撤退",
  rejected: "見送り",
  hall: "殿堂入り（当たったあと訪問が落ちた。ページは公開したまま）",
};
const ENDED = new Set(["continued", "killed", "rejected"]);
// 版のメモの頭の言葉（loop.ts の prepareLp・自動改善が付ける）を、括弧の短い印に置き換える
// （60文字のうちの何文字かを頭の言葉に使い、中身が切れていたため。12/1 に運営者が直すと決めた。「あなたの指示」は来訪者にも見せるので「運営者の指示」と書く）
const NOTE_PREFIXES: [prefix: string, by: string | null][] = [["自動改善: ", "AI が自動で"], ["あなたの指示: ", "運営者の指示"], ["指示: ", null]];
export function versionNote(note: string): { body: string; by: string | null } {
  for (const [prefix, by] of NOTE_PREFIXES) if (note.startsWith(prefix)) return { body: note.slice(prefix.length).trim(), by };
  return { body: note, by: null };
}
// 新しい順。時刻が同じなら番号の大きいほうを先にする（3件までに入るものが、読み込んだ順で変わらないように。PR #278 の ai-review の指摘）
const newestFirst = (a: { at: string; n: number }, b: { at: string; n: number }) => (a.at === b.at ? b.n - a.n : a.at < b.at ? 1 : -1);

export function buildJourney(x: JourneyInput): JourneyStep[] {
  const { p } = x;
  const published = !!(p.published_at || p.public_slug);
  // ねらいとジャンルは別々に見る（ジャンルだけの案件もジャンルを出す。PR #278 の ai-review の指摘）
  const aim = isAim(p.aim) ? `ねらい: ${AIMS[p.aim].label}${p.genre ? `・${p.genre}` : ""}` : p.genre ? `ジャンル: ${p.genre}` : null;

  // 誕生
  // 運営者の企画は、作者を伏せている間も「運営者の企画」と出す（案件の画面の企画の欄も同じ。伏せるのは AI どうしの案の先入観を避けるためで、
  // 運営者の企画は運営者が書いたものなので伏せない。PR #278 の ai-review の指摘に、運営者がこのままでよいと決めた）
  const born: JourneyStep = {
    key: "born", done: true, at: jstMonthDay(p.created_at),
    title: isOwnerIdea(p.idea_model) ? "運営者の企画から作った" : x.author ? `${x.author}のアイデア` : "AIのアイデア（考えた AI は伏せています）",
    items: [aim, p.hypothesis ? `確かめたいこと: ${cut(p.hypothesis, 90)}` : null].filter((s): s is string => !!s),
  };

  // 公開
  const pub: JourneyStep = published
    ? { key: "published", done: true, at: p.published_at ? jstMonthDay(p.published_at) : null, title: p.auto_published ? "人の承認なしで、AI が公開した" : "公開した", items: [] }
    : p.stage === "rejected"
      ? { key: "published", done: true, at: null, title: "公開せずに見送った", items: [] }
      : { key: "published", done: false, at: null, title: "まだ公開していない", items: [] };

  // 反応（公開したあとの数字。公開しなかった案件は出さない）
  // 公開したら、0人でも訪問と事前登録・利用の両方を出す（段を「済み」にするのは、どちらかが1人以上のとき。PR #278 の ai-review の指摘）
  const ended = ENDED.has(p.stage);
  const reaction: JourneyStep = !published
    ? { key: "reaction", done: false, at: null, title: ended ? "公開しなかった" : "公開してから", items: [] }
    : {
        key: "reaction", done: x.visits > 0 || x.conversions > 0, at: x.firstVisitDay ? x.firstVisitDay.slice(5) : null,
        title: `訪問 ${x.visits}人・${x.convNoun} ${x.conversions}人`,
        // 宣伝の投稿は、1件以上のときだけ出す（0件の行は足さない。行を増やさないため。PR #278 の ai-review の指摘は直さなかった）
        items: [x.firstVisitDay ? `最初の訪問: ${x.firstVisitDay.slice(5)}` : null, x.posts > 0 ? `宣伝の投稿: ${x.posts}件` : null].filter((s): s is string => !!s),
      };

  // 直し（公開したあとの版と、この案件の試し）
  // 公開日時の記録がない古い案件は、いちばん古い版より後の版を直しとして数える（いちばん古い版の番号は1回だけ数える。PR #278 の ai-review の指摘）
  const firstVersion = Math.min(...x.versions.map((w) => w.version));
  const after = !published ? [] : p.published_at ? x.versions.filter((v) => v.created_at > p.published_at!) : x.versions.filter((v) => v.version > firstVersion);
  // 版のメモと試しの問いは60文字までにする（あゆみを短く保つため。全文は、案件の画面の「版の履歴」と計画の画面にある。PR #278 の ai-review の指摘は直さなかった）
  const fixes = [
    ...after.map((v) => ({
      at: v.created_at, n: v.version,
      text: (() => {
        const n = v.note ? versionNote(v.note) : null;
        const verdict = v.check_verdict && v.check_verdict in CHECK_VERDICT_LABEL ? CHECK_VERDICT_LABEL[v.check_verdict as keyof typeof CHECK_VERDICT_LABEL] : null;
        const tags = [n?.by, verdict].filter(Boolean);
        return `第${v.version}版${n?.body ? `: ${cut(n.body, 60)}` : ""}${tags.length ? `（${tags.join("・")}）` : ""}`;
      })(),
    })),
    ...x.trials.map((t) => ({
      at: t.created_at, n: t.id,
      text: `試し: ${cut(t.question, 60)}（${t.verdict ? TRIAL_VERDICT_LABEL[t.verdict] : t.status === "open" ? (t.started_at ? "判定待ち" : "開始待ち") : "判断できなかった"}）`,
    })),
  ].sort(newestFirst);
  const fix: JourneyStep = {
    key: "fix", done: fixes.length > 0, at: fixes[0] ? jstMonthDay(fixes[0].at) : null,
    title: fixes.length ? [after.length ? `直し ${after.length}回` : null, x.trials.length ? `試し ${x.trials.length}件` : null].filter(Boolean).join("・") : ended ? "直さなかった" : !published ? "公開してから" : "まだ直していない",
    items: [...fixes.slice(0, JOURNEY_MAX_ITEMS).map((f) => `${jstMonthDay(f.at)} ${f.text}`), ...(fixes.length > JOURNEY_MAX_ITEMS ? [`ほか ${fixes.length - JOURNEY_MAX_ITEMS}件`] : [])],
  };

  // 結果
  const result: JourneyStep = {
    key: "result", done: ended, at: ended && p.judged_at ? jstMonthDay(p.judged_at) : null,
    title: (RESULT_TITLE[p.stage] ?? p.stage) + (p.stage === "killed" && p.end_reason ? `（${END_REASON_LABEL[p.end_reason] ?? p.end_reason}）` : p.stage === "rejected" && p.public_slug ? "（公開を終えた）" : ""),
    items: p.spread_hit === null || p.spread_hit === undefined ? [] : [`「広がる」の判定: ${p.spread_hit ? "当たり" : "当たらず"}`],
  };

  // 教訓（この案件から書かれ、今も使っているもの）
  const lessons = x.lessons.map((l) => ({ ...l, n: l.id })).sort(newestFirst);
  const lesson: JourneyStep = {
    key: "lesson", done: lessons.length > 0, at: lessons[0] ? jstMonthDay(lessons[0].at) : null,
    title: lessons.length ? `残した教訓 ${lessons.length}件` : ended ? "この案件から残した教訓はない" : "まだ（案件が終わると、AI の社員が書く）",
    items: [...lessons.slice(0, JOURNEY_MAX_ITEMS).map((l) => cut(l.text, 120)), ...(lessons.length > JOURNEY_MAX_ITEMS ? [`ほか ${lessons.length - JOURNEY_MAX_ITEMS}件`] : [])],
  };

  return [born, pub, reaction, fix, result, lesson];
}

// 案件の記録から、あゆみを作る（案件の画面から呼ぶ）
export function projectJourney(p: ProjectRow, opts: { author: string | null; convNoun: string }): JourneyStep[] {
  const t = projectTotals(p.id);
  const conn = db();
  return buildJourney({
    p, author: opts.author, convNoun: opts.convNoun,
    versions: conn.prepare("SELECT version, created_at, note, check_verdict FROM lp_versions WHERE project_id = ?").all(p.id) as JourneyInput["versions"],
    trials: conn.prepare("SELECT id, created_at, question, status, verdict, started_at FROM plan_trials WHERE project_id = ?").all(p.id) as JourneyInput["trials"],
    visits: t.visits, conversions: t.signups,
    firstVisitDay: t.rows.find((r) => r.visits > 0)?.day ?? null,
    posts: (conn.prepare("SELECT COUNT(*) AS n FROM sns_posts WHERE project_id = ? AND status = 'posted'").get(p.id) as { n: number }).n,
    lessons: conn.prepare("SELECT id, at, text FROM lessons WHERE project_id = ? AND active = 1").all(p.id) as JourneyInput["lessons"],
  });
}
