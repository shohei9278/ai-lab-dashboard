import { isObj, isStr } from "./ai";
import type { DeepField, DeepRow } from "./deep";

// クラウドの Claude Code が作ったデータの中身を、受け取るときにコードで確かめる（12/13 に運営者が決めた）
// #99（生まれた年の千円札）で、同じ品物の中で単位が年によって変わる・値段が何倍にも飛ぶ・作り直すたびに品物が消える、が続いた
// どれも数えれば分かるので、ダッシュボードの CI と同じく、受け取るときに確かめて、だめならルーティンに理由を返す（ルーティンは直して入れ直す）
// 何を確かめるかは、項目を決める AI が check に書く（データごとに、同じものを表す key・そろうべき key が違うため）
// 値の跳ねや、件数の少なさ・消えた品物は、本当にそうなことがある（はがきの値上げ・新しい調査の品目など）。そのときは、ルーティンが理由を書けば通す。理由は人の確認に出す

// id: 同じものを表す key（品物ID など）/ same: 同じ id の中でそろうべき key（単位など）
// order・value: 同じ id の中を並べる key（年など）と、比べる数の key（値段など）/ must: 抜けてはいけないもの（どれかの行の文字の値に含まれる言葉）
export type DeepCheck = { id: string; same?: string[]; order?: string; value?: string; must?: string[] };

export const JUMP_RATIO = 2; // 前の行から、この倍を超えて上がる・下がる所を、跳ねとして確かめる
export const MIN_PER_ID = 3; // 並べる key があるとき、1つの id にこれより少ない件数しかないものを確かめる
const MUST_MAX = 30;
const WHY_MAX = 150;
const SHOW_MAX = 40; // 返す理由に並べる問題の数

// 設計した AI の check を、決めた項目にある key だけの形にそろえる。使えなければ undefined
export function cleanCheck(v: unknown, fields: DeepField[]): DeepCheck | undefined {
  if (!isObj(v)) return undefined;
  const keys = new Set(fields.map((f) => f.key));
  const key = (x: unknown) => (isStr(x) && keys.has(x) ? x : undefined);
  const id = key(v.id);
  if (!id) return undefined;
  const same = (Array.isArray(v.same) ? v.same : []).map(key).filter((x): x is string => !!x && x !== id);
  const order = key(v.order), value = key(v.value);
  const must = (Array.isArray(v.must) ? v.must : []).filter(isStr).map((s) => s.trim().slice(0, 30)).filter(Boolean).slice(0, MUST_MAX);
  return {
    id,
    ...(same.length ? { same: [...new Set(same)] } : {}),
    ...(order && value && order !== value && order !== id && value !== id ? { order, value } : {}),
    ...(must.length ? { must } : {}),
  };
}

// 理由で通せない問題（直すしかない）と、理由を書けば通す問題。key は、ルーティンが explained に書く名前
export type DataProblem = { key: string; text: string; fixOnly?: boolean };

const show = (v: unknown) => (v === "" || v === undefined ? "（空）" : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const before = (a: unknown, b: unknown) => {
  const x = num(a), y = num(b);
  return Number.isFinite(x) && Number.isFinite(y) ? x - y : String(a).localeCompare(String(b));
};

// prev: 修正を指示された前の版の行（作り直したときに、前の版にあった id が消えていないかを見る）
export function dataProblems(rows: DeepRow[], check: DeepCheck | undefined, prev?: DeepRow[] | null): DataProblem[] {
  if (!check) return [];
  const out: DataProblem[] = [];
  const groups = new Map<string, DeepRow[]>();
  for (const r of rows) {
    const id = String(r[check.id] ?? "");
    if (!id) continue;
    const g = groups.get(id);
    if (g) g.push(r); else groups.set(id, [r]);
  }
  for (const [id, g] of groups) {
    for (const k of check.same ?? []) {
      const vals = [...new Set(g.map((r) => r[k]).filter((v) => v !== "" && v !== undefined).map(String))];
      if (vals.length > 1) out.push({ key: `そろわない:${id}:${k}`, text: `${id} の ${k} が ${vals.slice(0, 4).join("・")}${vals.length > 4 ? " ほか" : ""} と混ざっています。1つにそろえる（換算する）か、そろえられない行を外してください`, fixOnly: true });
    }
    if (!check.order || !check.value) continue;
    const { order, value } = check;
    if (g.length < MIN_PER_ID) out.push({ key: `少ない:${id}`, text: `${id} が ${g.length}件だけです（${g.map((r) => show(r[order])).join("・")}）` });
    const sorted = [...g].sort((a, b) => before(a[order], b[order]));
    for (let i = 1; i < sorted.length; i++) {
      const a = num(sorted[i - 1][value]), b = num(sorted[i][value]);
      if (!(a > 0 && b > 0)) continue;
      if (b / a > JUMP_RATIO || a / b > JUMP_RATIO) out.push({ key: `跳ね:${id}:${show(sorted[i][order])}`, text: `${id} の ${value} が ${show(sorted[i - 1][order])}の ${a} から ${show(sorted[i][order])}の ${b} に飛んでいます` });
    }
  }
  if (check.must?.length) {
    const texts = rows.map((r) => Object.values(r).filter((v) => typeof v === "string").join(" "));
    for (const w of check.must) if (!texts.some((t) => t.includes(w))) out.push({ key: `抜け:${w}`, text: `「${w}」がどの行にもありません` });
  }
  if (prev?.length) {
    const was = new Set(prev.map((r) => String(r[check.id] ?? "")).filter(Boolean));
    for (const id of was) if (!groups.has(id)) out.push({ key: `消えた:${id}`, text: `前の版にあった ${id} がなくなっています` });
  }
  return out;
}

// ルーティンが書いた理由（{"跳ね:milk:2011": "理由"}）を、文字だけの形にそろえる
export function cleanExplained(v: unknown): Record<string, string> {
  if (!isObj(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, w] of Object.entries(v).slice(0, 300)) {
    const why = isStr(w) ? w.replace(/\s+/g, " ").trim().slice(0, WHY_MAX) : "";
    if (why) out[k.slice(0, 80)] = why;
  }
  return out;
}

// 確かめて、残った問題があれば、ルーティンに返す文を作る。なければ、通した問題の理由だけを返す
export function judgeData(rows: DeepRow[], check: DeepCheck | undefined, prev: DeepRow[] | null | undefined, explainedRaw: unknown): { error: string } | { explained: Record<string, string> } {
  const problems = dataProblems(rows, check, prev);
  const given = cleanExplained(explainedRaw);
  const left = problems.filter((p) => p.fixOnly || !given[p.key]);
  if (!left.length) return { explained: Object.fromEntries(problems.map((p) => [p.key, given[p.key]])) };
  const fix = left.filter((p) => p.fixOnly), why = left.filter((p) => !p.fixOnly);
  const list = (xs: DataProblem[]) => xs.slice(0, SHOW_MAX).map((p) => `- ${p.key}: ${p.text}`).join("\n") + (xs.length > SHOW_MAX ? `\n- ほか${xs.length - SHOW_MAX}件` : "");
  return {
    error: `中身の確かめで、${left.length}件の直す所があります。\n`
      + (fix.length ? `\n直してください（理由では通せません）:\n${list(fix)}\n` : "")
      + (why.length ? `\n直すか、正しい値なら、本文の explained に理由を書いて入れ直してください（例: {"explained": {"${why[0].key}": "2017年に初乗りの距離が短くなったため"}}・1つ${WHY_MAX}文字まで）。理由は運営者の確認に出ます:\n${list(why)}\n` : ""),
  };
}

// 依頼文に書く、受け取るときに確かめること
export function checkText(check: DeepCheck | undefined, revising: boolean): string {
  if (!check) return "";
  const lines = [
    check.same?.length ? `- 同じ ${check.id} の中で、${check.same.join("・")} が1つにそろっているか（そろわないものは受け取りません）` : "",
    check.order && check.value ? `- 同じ ${check.id} を ${check.order} の順に並べたとき、${check.value} が前の行から${JUMP_RATIO}倍を超えて上がる・下がる所（本当にそうなら理由を書く）\n- ${check.order} が${MIN_PER_ID}件より少ない ${check.id}（本当にそうなら理由を書く）` : "",
    check.must?.length ? `- 次の言葉が、どれかの行に入っているか: ${check.must.join("・")}（入れられないなら理由を書く）` : "",
    revising ? `- 前の版にあった ${check.id} が、なくなっていないか（消すなら理由を書く）` : "",
  ].filter(Boolean);
  return lines.length ? `\n\n## 入れたときにダッシュボードが確かめること\n${lines.join("\n")}\n理由は、本文の explained に {"問題の名前": "理由"} で書きます（問題の名前は、確かめで返る名前。例: 跳ね:<${check.id}>:<${check.order ?? "順"}>）` : "";
}
