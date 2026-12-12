import { GuardError, aiPaused, callJson, isObj } from "./ai";
import { db } from "./db";
import { logEvent, newProjectBlock } from "./loop";
import { hasKey } from "./models";
import { external } from "./untrusted";
import { VIRAL_ANALYZE_MODEL, searchDue, viralSearching, type ViralAnalysis } from "./viralPosts";

// いま広がっている型（12/11 に運営者が決めた）
// 同じ遊び方・使い方を、題材を替えて何人もが作っている流れ（例: 回すと1つの結果が出るスロット）を、話題の投稿から見つけて、アイデア出しに渡す
// 1件ずつ渡す話題の投稿（viralPosts.ts の ideaViral）では、同じ型の投稿が何件も来ていることが分からなかった
// - AI がするのは、投稿を型に分けることだけ。広がっているか（何人が作ったか・いいね）は、コードで数える
// - 渡すだけで、枠は空けず、採点にも足さない

// 数える期間（投稿された日から）。型に分けるのは、この期間の、いいねがこの数以上の投稿（いいねの多い順にこの件数まで）
export const FORM_DAYS = 30;
export const FORM_READ_LIKES = 100;
export const FORM_READ_MAX = 150;
// 広がっているとみなす基準: いいねがこの数以上の投稿だけを数え、投稿した人がこの人数以上・別々の作品がこの数以上
// （1つの作品を遊んだ人が何人も投稿しているだけのものは、型ではなく、その作品が当たったもの）
export const FORM_LIKES = 1000;
export const FORM_PEOPLE = 3;
export const FORM_WORKS = 2;
// いま広がっているか: 最近この日数に、この人数以上が新しく伸ばしていること（30日をひとまとめに数えると、もう止まった型も入っていた。12/11 に運営者が決めた）
// 自動の検索は、2日以上たった投稿を3日に1回読むので、最近の数はいつも少なめに出る。そのため「増えている・減っている」とは決めつけず、人数を並べて見せる
export const FORM_RECENT_DAYS = 10;
export const FORM_RECENT_PEOPLE = 2;
// アイデア出しに渡す型の数と、まとめを使う日数
// （3つでは、広すぎる型が人数の多さで上に来て、ほんとうに流行っている型が4番目に落ちた。12/11 に運営者が決めた）
export const FORM_USE_MAX = 5;
export const FORM_USE_DAYS = 14;
// まとめる間隔・まとめるのに要る投稿の数・前のまとめのあとに増えた投稿の数
export const FORM_EVERY_DAYS = 3;
export const FORM_MIN_POSTS = 20;
export const FORM_MIN_NEW = 5;

// works: 同じ作品の投稿をまとめた、投稿の番号（viral_posts.id）の組
export type ViralForm = { name: string; how: string; why: string; works: number[][] };
export type FormPost = { id: number; url: string; author: string; likes: number; date: string };
export type CountedForm = ViralForm & { posts: FormPost[]; people: number; recent: number; before: number; workCount: number; maxLikes: number; latest: string; spreading: boolean };

const g = globalThis as unknown as { __aiLabForms?: boolean };
const sqlAt = (now: number) => new Date(now).toISOString().slice(0, 19).replace("T", " ");
// 投稿された日時（分からなければ、取り込んだ日時）
const POSTED = "COALESCE(datetime(posted_at), at)";

type Row = { id: number; url: string; author: string | null; likes: number | null; posted: string; analysis: string };
function formRows(now = Date.now()): Row[] {
  return db().prepare(
    `SELECT id, url, author, likes, ${POSTED} AS posted, analysis FROM viral_posts
     WHERE status = 'ok' AND analysis IS NOT NULL AND COALESCE(likes, 0) >= ? AND ${POSTED} >= datetime(?, ?)
     ORDER BY likes DESC, id DESC LIMIT ?`,
  ).all(FORM_READ_LIKES, sqlAt(now), `-${FORM_DAYS} days`, FORM_READ_MAX) as Row[];
}

// AI の答えを整える: 渡した投稿の番号だけを残し、1つの投稿は1つの型（の1つの作品）にだけ入れる。投稿が2件に満たない型は捨てる
export function parseForms(v: Record<string, unknown>, known: ReadonlySet<number>): ViralForm[] {
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const used = new Set<number>();
  const out: ViralForm[] = [];
  for (const f of (Array.isArray(v.forms) ? v.forms : []).filter(isObj)) {
    const name = str(f.name, 40), how = str(f.how, 160), why = str(f.why, 160);
    if (!name || !how) continue;
    const taken = new Set<number>();
    const works = (Array.isArray(f.works) ? f.works : []).map((w: unknown) => (Array.isArray(w) ? w : [w]).filter((id): id is number => {
      if (typeof id !== "number" || !known.has(id) || used.has(id) || taken.has(id)) return false;
      taken.add(id);
      return true;
    })).filter((w) => w.length);
    if (taken.size < 2) continue;
    for (const id of taken) used.add(id);
    out.push({ name, how, why, works });
  }
  return out.slice(0, 20);
}

// 投稿を型に分けて残す
export async function writeForms(now = Date.now(), call: typeof callJson = callJson): Promise<ViralForm[]> {
  const rows = formRows(now);
  const clip = (s: string | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").slice(0, n);
  const lines = rows.map((r) => {
    const a = JSON.parse(r.analysis) as ViralAnalysis;
    return `[${r.id}] ${a.type === "share" ? "（使った人の投稿）" : ""}${clip(a.app || a.genre, 90)}（${clip(a.genre, 30)}・${clip(a.format, 40)}）: ${clip(a.hook, 80)}`;
  });
  const out = await call<Record<string, unknown>>({
    purpose: "話題の投稿の型まとめ",
    modelId: VIRAL_ANALYZE_MODEL,
    system: `あなたは、Xで伸びた個人制作の作品（遊び・ネタ・ツール）の投稿を読み、「同じ型」のものをまとめる担当です。
型とは、遊び方・使い方の作りが同じで、題材だけを入れ替えて、ほかの人も作れるもの（例: 「回すと自分の一生が1枚の結果になるスロット」。題材を猫や勇者に替えても成り立つ）。
決まり:
- 何を操作して・何が起きて・何が結果に残るか、の3つが同じものだけを、同じ型にする。「ブラウザゲーム」「診断」「便利なツール」「AIで作った」のような、大きな分類や作り方だけの一致は、型にしない。呼び名を長くしただけの大きな分類も同じ（悪い例: 「質問に答えて自分を当てる診断」「指を動かす反射神経ゲーム」「お題に答えるクイズ」）
- 広すぎないかを、作品どうしで確かめる: 2つの作品を並べて「題材を入れ替えただけ」と言えなければ、別の型に分けるか、型にしない（例: 「2択を4回選ぶと16タイプが出る」と「指を置いて耐えた秒数で順位が出る」は、どちらも自分の結果が出るが、操作が違うので同じ型ではない）。1つの型に8つ以上の作品が入ったら、広すぎないか見直す
- 人数の多さより、作りの近さを優先する。2〜4作品の小さな型でよい
- 別々の作品が2つ以上あるものだけを型にする。合う相手のない投稿は、どの型にも入れない（無理にまとめない。1つもなければ空の配列）
- 1つの投稿は、1つの型にだけ入れる
- works には、同じ作品の投稿（作った人の投稿と、それを使った人の投稿など）を1つの配列にまとめ、作品ごとに分けて、投稿の番号（[ ] の中の数字）を書く
- name・how・why に、作品の名前・人の名前・件数・いいねの数を書かない
形式: {"forms":[{"name":"型の呼び名（15文字くらい）","how":"何を操作して、何が起きて、何が結果に残るか（1文）","why":"受けている所（1文）","works":[[投稿の番号,投稿の番号],[投稿の番号]]}]}`,
    user: external(lines.join("\n")),
    validate: (v): v is Record<string, unknown> => isObj(v) && Array.isArray(v.forms),
  });
  const forms = parseForms(out, new Set(rows.map((r) => r.id)));
  // 型を書いてきたのに、使えるものが1つもなければ、失敗として、1日あけてやり直す（型がないという答えは、そのまま残す）
  if (!forms.length && (out.forms as unknown[]).length) throw new Error("答えに、使える型がありませんでした");
  db().prepare("INSERT INTO viral_forms (at, forms) VALUES (?, ?)").run(sqlAt(now), JSON.stringify(forms));
  // 記録は来訪者にも見えるので、型の名前（他人の投稿から AI が書いた文）は入れず、数だけを書く
  const hot = countedForms(now).filter((f) => f.spreading);
  logEvent(null, "system", "viral-forms", `話題の投稿${rows.length}件を型に分けました（型${forms.length}個・いま広がっている型${hot.length}個）`);
  return forms;
}

export function latestForms(): { at: string; forms: ViralForm[] } | null {
  const r = db().prepare("SELECT at, forms FROM viral_forms ORDER BY id DESC LIMIT 1").get() as { at: string; forms: string } | undefined;
  return r ? { at: r.at, forms: JSON.parse(r.forms) as ViralForm[] } : null;
}

// 最後のまとめの型を、いまの数で数え直す（期間を過ぎた投稿・いいねの少ない投稿・消した投稿は数えない）。広がっているもの・最近の人数の多いものから
// recent: 最近 FORM_RECENT_DAYS 日に伸びた投稿の人数 / before: その前の人数（FORM_DAYS 日前まで）
export function countedForms(now = Date.now()): CountedForm[] {
  const last = latestForms();
  if (!last || now - Date.parse(`${last.at.replace(" ", "T")}Z`) > FORM_USE_DAYS * 86_400_000) return [];
  const rows = new Map((db().prepare(
    `SELECT id, url, author, likes, ${POSTED} AS posted FROM viral_posts WHERE status = 'ok' AND COALESCE(likes, 0) >= ? AND ${POSTED} >= datetime(?, ?)`,
  ).all(FORM_LIKES, sqlAt(now), `-${FORM_DAYS} days`) as Omit<Row, "analysis">[]).map((r) => [r.id, r]));
  const day = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric" });
  const since = sqlAt(now - FORM_RECENT_DAYS * 86_400_000);
  return last.forms.map((f) => {
    const got = f.works.flat().flatMap((id) => rows.get(id) ?? []).sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
    const count = (xs: typeof got) => new Set(xs.map((r) => r.author).filter(Boolean)).size;
    const people = count(got), recent = count(got.filter((r) => r.posted >= since)), before = count(got.filter((r) => r.posted < since));
    const workCount = f.works.filter((w) => w.some((id) => rows.has(id))).length;
    const newest = got.map((r) => r.posted).sort().at(-1);
    const date = (at: string) => day.format(new Date(`${at.replace(" ", "T")}Z`));
    return {
      ...f, people, recent, before, workCount, maxLikes: got[0]?.likes ?? 0, latest: newest ? date(newest) : "",
      posts: got.map((r) => ({ id: r.id, url: r.url, author: r.author ?? "", likes: r.likes ?? 0, date: date(r.posted) })),
      spreading: people >= FORM_PEOPLE && workCount >= FORM_WORKS && recent >= FORM_RECENT_PEOPLE,
    };
  }).sort((a, b) => Number(b.spreading) - Number(a.spreading) || b.recent - a.recent || b.people - a.people || b.maxLikes - a.maxLikes);
}

// アイデア出しに渡す型
export const spreadingForms = (now = Date.now()): CountedForm[] => countedForms(now).filter((f) => f.spreading).slice(0, FORM_USE_MAX);

// 広がりの速さ（アイデア出しと画面に出す）
export const formSpeed = (f: Pick<CountedForm, "recent" | "before">) => `最近${FORM_RECENT_DAYS}日で${f.recent}人・その前の${FORM_DAYS - FORM_RECENT_DAYS}日で${f.before}人`;

export function viralFormsText(forms: CountedForm[]): string {
  if (!forms.length) return "";
  return `\n\nいま広がっている型（同じ遊び方・使い方を、題材を替えて何人もが作り、Xで伸びているもの。人数といいねは、直近${FORM_DAYS}日のいいね${FORM_LIKES}以上の投稿を数えたもの。最近の人数が多い順。最近の人数が、その前の半分に満たないものは、落ち着いてきたのかもしれない。参考で、割り当てたねらい・置き場に合うときだけ使い、合わなければ使わない。使うときは、題材・名前・見た目を必ず変え、元の作品にない所を1つ足す。既にある案件との重なりは、すぐあとに書く段階ごとの扱いに従う。1つの型を使うのは1案まで。使う前に、上の「既にある案件」に同じ型（同じ操作で、同じ形の結果が出るもの）がないかを確かめる。あれば、操作と結果の形の両方を変えて別の遊びにするか（案件の段階を問わず、これはよい）、同じ遊びのまま作り直すなら、決まりの「既にある案件との重なり」の段階ごとの扱い（「当たり」と付いた案件なら、題材を変えたシリーズにしてよい。それ以外の動いている案件なら出さない。止めた案件なら、上積みと具体的な手当ての両方があるときだけ）に従う（12/12 に運営者が決めた。型をなぞった案が、自分たちの作品と重なっていた）。使ったときは、その型の番号を forms_used に書く）:\n${external(forms.map((f, i) => `- 型${i + 1}「${f.name}」: ${f.how}${f.why ? ` / 受けている所: ${f.why}` : ""} / 広がり: ${formSpeed(f)}・作品${f.workCount}つ・いちばん伸びたものはいいね${f.maxLikes.toLocaleString("ja-JP")}・最新は${f.latest}`).join("\n"))}`;
}

// 案が使った型（forms_used に書いた番号）を、その回に渡した型の名前にする（12/12 に運営者が決めた。どの案がどの型を使ったかが残らず、型が効いたかを数えられなかった）
// 型はまとめ直すと名前が変わるので、まとめた時刻（at）と一緒に残す。渡していない番号・同じ番号は捨てる。1案に2つまで
export function formsUsedOf(v: unknown, presented: readonly CountedForm[]): string[] {
  if (!Array.isArray(v)) return [];
  const names = v.flatMap((x) => (Number.isSafeInteger(x) && x >= 1 && x <= presented.length ? [presented[x - 1].name] : []));
  return [...new Set(names)].slice(0, 2);
}

// 型を渡した案の数え方（型のカードに出す）。型を渡した回の案だけを数える（forms_used が配列で残っている案）
// - 型ごと: いまのまとめの型を使った案の数・選ばれた数
// - 全体: 型を使った案と使わなかった案の、数・選ばれた数・3社の採点の平均
export type FormUse = { ideas: number; picked: number; avg: number | null };
export function formUseStats(): { byName: Map<string, FormUse>; used: FormUse; unused: FormUse } {
  const last = latestForms();
  const rows = db().prepare("SELECT payload, avg_score, selected FROM idea_candidates WHERE practice = 0 AND explore = 0 AND json_type(payload, '$.forms_used') = 'array'").all() as { payload: string; avg_score: number | null; selected: number }[];
  const empty = (): FormUse & { sum: number; scored: number } => ({ ideas: 0, picked: 0, avg: null, sum: 0, scored: 0 });
  const add = (u: ReturnType<typeof empty>, r: (typeof rows)[number]) => {
    u.ideas++;
    if (r.selected) u.picked++;
    if (typeof r.avg_score === "number" && r.avg_score > 0) { u.sum += r.avg_score; u.scored++; }
  };
  const byName = new Map<string, ReturnType<typeof empty>>();
  const used = empty(), unused = empty();
  for (const r of rows) {
    let p: { forms_used?: unknown; forms_at?: unknown };
    try { p = JSON.parse(r.payload); } catch { continue; }
    const names = Array.isArray(p.forms_used) ? p.forms_used.filter((x): x is string => typeof x === "string") : [];
    add(names.length ? used : unused, r);
    if (last && p.forms_at === last.at) for (const n of names) { if (!byName.has(n)) byName.set(n, empty()); add(byName.get(n)!, r); }
  }
  const done = (u: ReturnType<typeof empty>): FormUse => ({ ideas: u.ideas, picked: u.picked, avg: u.scored ? Math.round((u.sum / u.scored) * 10) / 10 : null });
  return { byName: new Map([...byName].map(([k, v]) => [k, done(v)])), used: done(used), unused: done(unused) };
}

// 見回りから呼ぶ（定期の検索のあと）。前のまとめの日から FORM_EVERY_DAYS 日たっていて、新しい投稿が増えていれば、まとめる
export async function maybeViralForms(now = Date.now(), call: typeof callJson = callJson, block: () => string | null = () => newProjectBlock(undefined, { daily: true })): Promise<boolean> {
  if (aiPaused() || !hasKey("anthropic") || g.__aiLabForms || viralSearching()) return false;
  const last = latestForms();
  // 検索と同じく、日本時間の日付で数える（まとめた時刻がずれても、検索した日の朝にまとめられるように）
  if (!searchDue(last ? `${last.at.replace(" ", "T")}Z` : "", FORM_EVERY_DAYS, now)) return false;
  // 取り込んだ投稿のまとめが終わるまで待つ
  if (db().prepare("SELECT 1 FROM viral_posts WHERE status = 'queued' LIMIT 1").get()) return false;
  if (formRows(now).length < FORM_MIN_POSTS) return false;
  if (last && (db().prepare("SELECT COUNT(*) AS n FROM viral_posts WHERE status = 'ok' AND at >= ?").get(last.at) as { n: number }).n < FORM_MIN_NEW) return false;
  // 失敗したら、1日あけてからやり直す
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'viral-forms-error' AND at >= datetime(?, '-1 day')").get(sqlAt(now))) return false;
  // アイデア出しが休んでいる間は、渡す先がないのでまとめない
  if (block()) return false;
  g.__aiLabForms = true;
  try {
    await writeForms(now, call);
    return true;
  } catch (e) {
    if (!(e instanceof GuardError)) logEvent(null, "system", "viral-forms-error", `話題の投稿を型に分けられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    return false;
  } finally {
    g.__aiLabForms = false;
  }
}
