import { isObj, isStr } from "./ai";
import type { DeepField, DeepRow } from "./deep";

// クラウドの Claude Code が作ったデータの中身を、受け取るときにコードで確かめる（12/13 に運営者が決めた）
// #99（生まれた年の千円札）で、同じ品物の中で単位が年によって変わる・値段が何倍にも飛ぶ・作り直すたびに品物が消える、が続いた
// どれも数えれば分かるので、ダッシュボードの CI と同じく、受け取るときに確かめて、だめならルーティンに理由を返す（ルーティンは直して入れ直す）
// 何を確かめるかは、項目を決める AI が check に書く（データごとに、同じものを表す key・そろうべき key が違うため）
// 値の跳ねや、件数の少なさ・消えた品物は、本当にそうなことがある（はがきの値上げ・新しい調査の品目など）。そのときは、ルーティンが理由を書けば通す。理由は人の確認に出す

// id: 同じものを表す key（品物ID など）/ same: 同じ id の中でそろうべき key（単位など）
// order・value: 同じ id の中を並べる key（年など。これだけでも件数の少なさを見る）と、比べる数の key（値段など。order と両方あるときだけ跳ねを見る）/ must: 抜けてはいけないもの（どれかの行の文字の値に含まれる言葉）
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
    ...(order && order !== id ? { order } : {}),
    ...(order && value && order !== value && order !== id && value !== id ? { value } : {}),
    ...(must.length ? { must } : {}),
  };
}

// 理由で通せない問題（直すしかない）と、理由を書けば通す問題。key は、ルーティンが explained に書く名前
export type DataProblem = { key: string; text: string; fixOnly?: boolean };

const show = (v: unknown) => (v === "" || v === undefined ? "（空）" : String(v));
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
// 並べる順: 数は数の大きさで、文字は文字の順で並べ、数を文字より先に置く（混ざっていても、行の順によらず同じ並びになる）
const before = (a: unknown, b: unknown) => {
  const x = num(a), y = num(b), fx = Number.isFinite(x), fy = Number.isFinite(y);
  if (fx && fy) return x - y;
  if (fx !== fy) return fx ? -1 : 1;
  return String(a).localeCompare(String(b));
};

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";
// 2つの数が、JUMP_RATIO 倍を超えて離れているか（同じ符号どうしは大きさの比で見る。0 への出入りと、符号が変わる変化は、離れているとみなす）
const jumped = (a: number, b: number) => {
  if (a === b) return false;
  if (a === 0 || b === 0 || a > 0 !== b > 0) return true;
  const x = Math.abs(a), y = Math.abs(b);
  return y / x > JUMP_RATIO || x / y > JUMP_RATIO;
};

// prev: 修正を指示された前の版の行と、その版で同じものを表した key（作り直したときに、前の版にあった id が消えていないかを見る）
export function dataProblems(rows: DeepRow[], checkIn: DeepCheck | undefined, prev?: { rows: DeepRow[]; id?: string } | null): DataProblem[] {
  // 新しい版に check がなくても、前の版の id の key が新しい版にあれば、消えたものだけは確かめる
  const check = checkIn ?? (prev?.id && rows.some((r) => prev.id! in r) ? { id: prev.id } : undefined);
  if (!check) return prev?.rows.length ? [{ key: "前の版:比べられない", text: "前の版と同じものを表す key が決まっておらず、消えたものを確かめられません。前の版と見比べ、消したものがないかを理由に書いてください" }] : [];
  const out: DataProblem[] = [];
  const groups = new Map<string, DeepRow[]>();
  const seen = new Set<string>(); // 問題の名前（データ全体で重ならないようにする）
  const noId = rows.filter((r) => blank(r[check.id])).length;
  if (noId) out.push({ key: `空:${check.id}`, text: `${check.id} が空の行が ${noId}件あります。書くか、その行を外してください`, fixOnly: true });
  for (const r of rows) {
    if (blank(r[check.id])) continue;
    const id = String(r[check.id]);
    const g = groups.get(id);
    if (g) g.push(r); else groups.set(id, [r]);
  }
  for (const [id, g] of groups) {
    for (const k of check.same ?? []) {
      const vals = [...new Set(g.map((r) => (blank(r[k]) ? "（空）" : String(r[k]))))];
      if (vals.length > 1) out.push({ key: `そろわない:${id}:${k}`, text: `${id} の ${k} が ${vals.slice(0, 4).join("・")}${vals.length > 4 ? " ほか" : ""} と混ざっています。1つにそろえる（換算する）か、そろえられない行を外してください`, fixOnly: true });
    }
    if (!check.order) continue;
    const { order, value } = check;
    if (g.length < MIN_PER_ID) out.push({ key: `少ない:${id}`, text: `${id} が ${g.length}件だけです（${g.map((r) => show(r[order])).join("・")}）` });
    if (!value) continue;
    // 同じ順の行は数の小さい順に置く（入れ直しで行の順が変わっても、同じ名前が同じ跳ねを指すように）
    const sorted = [...g].sort((a, b) => before(a[order], b[order]) || before(a[value], b[value]));
    const bad = sorted.filter((r) => !Number.isFinite(num(r[value])));
    if (bad.length) out.push({ key: `数でない:${id}`, text: `${id} の ${value} が数でない行が ${bad.length}件あります（${bad.slice(0, 5).map((r) => show(r[order])).join("・")}）。数にするか、その行を外してください`, fixOnly: true });
    const nums = sorted.filter((r) => Number.isFinite(num(r[value])));
    for (let i = 1; i < nums.length; i++) {
      const a = num(nums[i - 1][value]), b = num(nums[i][value]);
      if (!jumped(a, b)) continue;
      // 名前に、どこからどこへの跳ねかを入れる（同じ順の行が2つあっても、別の跳ねは別の名前にする）
      const base = `跳ね:${id}:${show(nums[i - 1][order])}→${show(nums[i][order])}`;
      let key = base;
      for (let n = 2; seen.has(key); n++) key = `${base}#${n}`;
      seen.add(key);
      out.push({ key, text: `${id} の ${value} が ${show(nums[i - 1][order])}の ${a} から ${show(nums[i][order])}の ${b} に飛んでいます` });
    }
  }
  if (check.must?.length) {
    const texts = rows.map((r) => Object.values(r).filter((v) => typeof v === "string").join(" "));
    for (const w of check.must) if (!texts.some((t) => t.includes(w))) out.push({ key: `抜け:${w}`, text: `「${w}」がどの行にもありません` });
  }
  if (prev?.rows.length) {
    // 前の版は、前の版で同じものを表した key で読む（作り直しで key の名前が変わっても、消えたものを見落とさないように）
    const key = prev.id ?? check.id;
    const was = new Set(prev.rows.filter((r) => !blank(r[key])).map((r) => String(r[key])));
    const unread = prev.rows.filter((r) => blank(r[key])).length;
    if (unread) out.push({ key: `前の版:${key}`, text: `前の版の ${unread}件の行は ${key} が空で、消えたかを確かめられません。前の版と見比べ、消したものがないかを理由に書いてください` });
    for (const id of was) if (!groups.has(id)) out.push({ key: `消えた:${id}`, text: `前の版にあった ${id} がなくなっています` });
  }
  return out;
}

// ルーティンが書いた理由（{"跳ね:milk:2011": "理由"}）のうち、見つかった問題の名前とまったく同じものだけを、文字の形にそろえる
export function cleanExplained(v: unknown, keys: Set<string>): Record<string, string> {
  if (!isObj(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, w] of Object.entries(v)) {
    if (!keys.has(k)) continue;
    const why = isStr(w) ? w.replace(/\s+/g, " ").trim().slice(0, WHY_MAX) : "";
    if (why) out[k] = why;
  }
  return out;
}

// 確かめて、残った問題があれば、ルーティンに返す文を作る。なければ、通した問題の理由だけを返す
export function judgeData(rows: DeepRow[], check: DeepCheck | undefined, prev: { rows: DeepRow[]; id?: string } | null | undefined, explainedRaw: unknown): { error: string; problems: string[] } | { explained: Record<string, string> } {
  const problems = dataProblems(rows, check, prev);
  const given = cleanExplained(explainedRaw, new Set(problems.filter((p) => !p.fixOnly).map((p) => p.key)));
  const left = problems.filter((p) => p.fixOnly || !given[p.key]);
  if (!left.length) return { explained: given };
  const fix = left.filter((p) => p.fixOnly), why = left.filter((p) => !p.fixOnly);
  // 文に並べるのは、直すものと理由で通せるものを合わせて SHOW_MAX 件まで（直すものを先に）
  const fixShown = fix.slice(0, SHOW_MAX), whyShown = why.slice(0, SHOW_MAX - fixShown.length);
  const list = (xs: DataProblem[], all: DataProblem[]) => xs.map((p) => `- ${p.key}: ${p.text}`).join("\n") + (all.length > xs.length ? `\n- ほか${all.length - xs.length}件` : "");
  // 文には SHOW_MAX 件まで並べ、問題の名前は全部を problems で返す（名前を知るために、入れ直しの回数を使わなくて済むように）
  return {
    problems: left.map((p) => p.key),
    error: `中身の確かめで、${left.length}件の直す所があります（全部の名前は、応答の problems にあります）。\n`
      + (fix.length ? `\n直してください（理由では通せません）:\n${list(fixShown, fix)}\n` : "")
      + (why.length ? `\n直すか、正しい値なら、本文の explained に理由を書いて入れ直してください（例: {"explained": {"${why[0].key}": "2017年に初乗りの距離が短くなったため"}}・1つ${WHY_MAX}文字まで）。理由は運営者の確認に出ます:\n${list(whyShown, why)}\n` : ""),
  };
}

// 依頼文に書く、受け取るときに確かめること
// prevId: 前の版で同じものを表した key（新しい版に check がないときは、これで消えたものを見る）
export function checkText(checkIn: DeepCheck | undefined, revising: boolean, prevId?: string): string {
  const check = checkIn ?? (revising && prevId ? { id: prevId } : undefined);
  if (!check) return revising ? `\n\n## 入れたときにダッシュボードが確かめること\n- 前の版と同じものを表す key が決まっていないので、前の版から消えたものを確かめられません。前の版と見比べ、消したものがないかを、本文の explained に {"前の版:比べられない": "理由"} で書きます` : "";
  const lines = [
    check.same?.length ? `- 同じ ${check.id} の中で、${check.same.join("・")} が1つにそろっているか（そろわないものは受け取りません）` : "",
    `- ${check.id} が空の行がないか${check.same?.length ? `、${check.same.join("・")} が空の行が混ざっていないか` : ""}（受け取りません）`,
    check.order ? `- ${check.order} が${MIN_PER_ID}件より少ない ${check.id}（本当にそうなら理由を書く）` : "",
    check.order && check.value ? `- ${check.value} が数か（数でない行は受け取りません）\n- 同じ ${check.id} を ${check.order} の順（数は数の大きさ、文字は文字の順で、数が先）に並べたとき、${check.value} が前の行から${JUMP_RATIO}倍を超えて上がる・下がる所。0 になる・0 から変わる・プラスとマイナスが入れ替わる所も含む（本当にそうなら理由を書く）` : "",
    check.must?.length ? `- 次の言葉が、どれかの行に入っているか: ${check.must.join("・")}（入れられないなら理由を書く）` : "",
    revising ? `- 前の版にあった ${prevId ?? check.id} が、なくなっていないか（消すなら理由を書く。前の版で ${prevId ?? check.id} が空の行があれば、見比べて理由を書く）` : "",
  ].filter(Boolean);
  return lines.length ? `\n\n## 入れたときにダッシュボードが確かめること\n${lines.join("\n")}\n理由は、本文の explained に {"問題の名前": "理由"} で書きます（問題の名前は、確かめで 400 と一緒に返る problems の名前をそのまま使う。例: 跳ね:<${check.id}>:<前の${check.order ?? "順"}>→<次の${check.order ?? "順"}>）` : "";
}
