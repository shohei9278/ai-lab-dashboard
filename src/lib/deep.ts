import { callJson, isObj, isStr } from "./ai";
import { autoSettings } from "./autopilot";
import { JUMP_RATIO, cleanCheck, type DeepCheck } from "./dataCheck";
import { db } from "./db";
import { external } from "./untrusted";
import { TOOL_DATA_MAX, TOOL_DATA_ROWS_MAX } from "../../lp-site/src/lp/content";

// じっくり案件: 大きなデータ・Google Fonts・見た目を磨く段を使ってよい、時間とお金をかける枠
// データはAIが下書きし、人が確かめてからツールに渡す（このファイルは下書きを作るところまで。流れは loop.ts）

// key: データの1件の中の名前（英数字）/ label: 人が読む名前
// kind: fact = 確かめられる事実（地名・公式の数など）/ view = 遊びのための見立て（性格との結びつきなど）
export type DeepField = { key: string; label: string; kind: "fact" | "view" };
// sources: 使えそうな公開の表（設計した AI が挙げた候補）/ goal: 要る件数と、抜けてはいけないもの
// from: データの出どころ（クラウドの Claude Code か人が入れたもの）。checks: 確かめたこと・credit: ツールの画面に出す出典
// explained: 受け取るときの確かめ（check。dataCheck.ts）で見つかり、ルーティンが理由を書いて通したもの（{"跳ね:milk:2011": "理由"}）
export type DeepSource = { name: string; url: string; license: string; use: string };
export type DeepSpec = { fields: DeepField[]; groups: string[]; per_group: string; note: string; sources?: DeepSource[]; goal?: string; check?: DeepCheck; from?: { sources: DeepSource[]; checks: string; credit: string; explained?: Record<string, string>; gaps?: string[] } };

// 公開の表の一覧を、決めた形にそろえる（名前のないものは捨てる。URL は https だけ。5つまで）
export function cleanSources(v: unknown): DeepSource[] {
  const str = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const url = (x: unknown) => { try { const u = new URL(str(x, 500)); return u.protocol === "https:" && !u.username && !u.password ? u.href : ""; } catch { return ""; } };
  return (Array.isArray(v) ? v : []).filter(isObj).map((s) => ({ name: str(s.name, 100), url: url(s.url), license: str(s.license, 150), use: str(s.use, 150) })).filter((s) => s.name).slice(0, 5);
}

// 設計書を書く AI と、作る Claude Code に渡す、実際のデータの様子（件数・確かめたこと）と、画面に出す出典
export function dataFactsText(d: { spec: DeepSpec; rows: DeepRow[] } | null): string {
  if (!d) return "";
  const f = d.spec.from;
  return `\n実際に使うデータ（人が承認したもの。window.labData）: ${d.rows.length}件。項目: ${d.spec.fields.map((x) => `${x.label}（${x.key}）`).join("・")}${f?.checks ? `\nデータの確かめ（抜け・注意。ないものがあるときに困らない作りにする）:\n${external(f.checks)}` : ""}${f?.explained && Object.keys(f.explained).length ? `\nデータの中で、値が大きく飛ぶ所・件数が少ないものなどの理由（調べ方が変わった所は、画面で小さく断る）:\n${external(Object.entries(f.explained).slice(0, 40).map(([k, v]) => `${k}: ${v}`).join("\n"))}${Object.keys(f.explained).length > 40 ? `\n（ほか${Object.keys(f.explained).length - 40}件は省いた。データの確認の画面で読める）` : ""}` : ""}${f?.credit ? `\nツールの画面に、次の出典を必ず小さく出す（データを使う条件。文は変えない）:\n${external(f.credit)}` : ""}`;
}
export type DeepRow = Record<string, string | number | boolean>;

export const DEEP_GROUP_MAX = 60; // グループの数の上限（グループごとにAIを1回呼ぶ）
export const DEEP_ROWS_PER_GROUP = 60; // 1つのグループで出す件数の上限（出力が途中で切れないように）
const PARALLEL = 6;

// 直近7日に作ったじっくり案件の数から、あと何件作ってよいか
export function deepAllowance(s = autoSettings()): number {
  // 人の作業待ち（人が許す仕組み・人が用意するものが要るもの）は、週の上限に数えない（別に、同時に何件までと数える）
  // 人の作業待ちから作り始めたものは、作った日ではなく「済み」にした日から数える（長く待ったものも、作り始めた週に数える）
  const n = (db().prepare("SELECT COUNT(*) AS n FROM projects p WHERE p.deep = 1 AND p.demo = 0 AND p.oshi = 0 AND COALESCE(p.needs_done_at, p.oshi_decided_at, p.created_at) >= datetime('now', '-7 days') AND NOT (p.needs IS NOT NULL AND p.needs_done = 0 AND p.stage = 'idea')").get() as { n: number }).n;
  return Math.max(0, s.deepPerWeek - n);
}

// 人が確かめるときに見せる例。偏らないように、全体から等間隔に取る
export function sampleRows<T>(rows: T[], n: number): T[] {
  if (rows.length <= n) return rows;
  const step = rows.length / n;
  return Array.from({ length: n }, (_, i) => rows[Math.floor(i * step)]);
}

const KEY = /^[a-z][a-z0-9_]{0,30}$/;
// 表の位置の範囲で分けたグループ（「153〜202字目」など）を見分ける。こう分けた設計は、形が正しくないとしてAIにやり直させる（中身を挙げられず、空の一覧が返ってくるため）
// 全角の数字・記号は半角にそろえてから見る（「１５３〜２０２字目」も見分ける）
// - 数の範囲に、位置を表す言葉が付いている（「153〜202字目」「40番目〜80番目」）
// - 位置を表す語と、数の範囲が一緒にある（「掲載順 153〜202」「No.153-202」）
const POSITION_SUFFIX = "(?:字目|番目|件目|行目|位)";
const RANGE = "\\d+\\s*" + POSITION_SUFFIX + "?\\s*[〜~\\-–—ー]\\s*\\d+";
export const isPositionalGroup = (g: string) => {
  const t = g.normalize("NFKC");
  return new RegExp(`\\d+\\s*${POSITION_SUFFIX}\\s*[〜~\\-–—ー]|${RANGE}\\s*${POSITION_SUFFIX}`).test(t)
    || (/掲載順|配当順|並び順|通し番号|番号|順番|位置|No\.\s*\d|#\s*\d/i.test(t) && new RegExp(RANGE).test(t));
};

export function isDeepSpec(v: unknown): v is DeepSpec {
  return isObj(v) && Array.isArray(v.fields) && v.fields.length >= 1 && v.fields.length <= 12
    && v.fields.every((f) => isObj(f) && isStr(f.key) && KEY.test(f.key) && isStr(f.label) && (f.kind === "fact" || f.kind === "view"))
    && new Set(v.fields.map((f) => (f as DeepField).key)).size === v.fields.length
    && Array.isArray(v.groups) && v.groups.length >= 1 && v.groups.length <= DEEP_GROUP_MAX && v.groups.every(isStr) && !v.groups.some((g) => isPositionalGroup(g as string))
    && isStr(v.per_group) && isStr(v.note);
}

// 行から、決めた項目の形にそろったものだけを残す（値は文字・数・真偽だけ。長すぎる文字は切る）
// 空欄（"" や null）は「該当なし」として残す（例: 別の字体がない漢字）。最初の項目（その行が何かを表す名前など）が空の行と、項目が欠けた行は捨てる
// max: 1回で受け取る件数の上限（AIの1グループ分。人が入れるときは全体の上限）
export function cleanRows(raw: unknown, fields: DeepField[], max = DEEP_ROWS_PER_GROUP): DeepRow[] {
  if (!Array.isArray(raw)) return [];
  const out: DeepRow[] = [];
  for (const r of raw.slice(0, max)) {
    if (!isObj(r)) continue;
    const row: DeepRow = {};
    let ok = true;
    for (const f of fields) {
      const v = r[f.key];
      if (typeof v === "string") row[f.key] = v.trim().slice(0, 200);
      else if (v === null) row[f.key] = "";
      else if (typeof v === "number" && Number.isFinite(v)) row[f.key] = v;
      else if (typeof v === "boolean") row[f.key] = v;
      else { ok = false; break; }
    }
    if (ok && row[fields[0].key] !== "") out.push(row);
  }
  return out;
}

// CSV を行の配列にする（"…" で囲んだ値の中のカンマ・改行・"" に対応）
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

// 人が入れたデータ（CSV か JSON）を、決めた項目の形にする。spec があれば、見出しを項目の key か label に合わせる
// spec がない（AIが設計の前に失敗した）ときは、CSV の見出し・JSON の最初の行の名前から項目を作る（すべて事実の項目として扱う）
export function parseUploadedData(text: string, spec: DeepSpec | null): { fields: DeepField[]; rows: DeepRow[] } {
  const t = text.trim();
  if (!t) throw new Error("データが空です");
  let objs: Record<string, unknown>[];
  let headers: string[];
  if (t.startsWith("[") || t.startsWith("{")) {
    let v: unknown;
    try { v = JSON.parse(t); } catch { throw new Error("JSON として読めませんでした"); }
    const arr = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.rows) ? v.rows : null;
    if (!arr || !arr.length || !isObj(arr[0])) throw new Error("JSON は、1件ずつの配列（または {\"rows\": [...]}）にしてください");
    objs = arr.filter(isObj);
    headers = Object.keys(objs[0]);
  } else {
    const table = parseCsv(t);
    if (table.length < 2) throw new Error("CSV は、1行目に見出し、2行目からデータを書いてください");
    headers = table[0].map((h) => h.trim());
    // 同じ見出しが2つあると、どちらかの列が消えるので止める（空の見出しが2つ以上あるときも同じ）
    const dup = headers.find((h, i) => headers.indexOf(h) !== i);
    if (dup !== undefined) throw new Error(dup ? `見出し「${dup}」が重なっています。見出しはそれぞれ別の名前にしてください` : "空の見出しが2つ以上あります。見出しはそれぞれ名前を付けてください");
    objs = table.slice(1).map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])));
  }
  let fields: DeepField[];
  let keyOf: (h: string) => string | null;
  if (spec) {
    fields = spec.fields;
    keyOf = (h) => spec.fields.find((f) => f.key === h || f.label === h)?.key ?? null;
  } else {
    // key は重ならないようにする（「日本語,col1」のように、作った key と見出しがぶつかるときは、後ろに番号を付ける）
    const taken = new Set<string>();
    fields = headers.slice(0, 12).map((h, i) => {
      let key = KEY.test(h) && !taken.has(h) ? h : `col${i + 1}`;
      for (let n = 2; taken.has(key); n++) key = `col${i + 1}_${n}`;
      taken.add(key);
      return { key, label: h || `列${i + 1}`, kind: "fact" as const };
    });
    keyOf = (h) => fields[headers.indexOf(h)]?.key ?? null;
  }
  const used = new Set(headers.map(keyOf).filter((k): k is string => !!k));
  if (!used.has(fields[0].key)) throw new Error(`見出しに「${fields[0].label}」（${fields[0].key}）がありません。見出しは項目の名前か key にしてください`);
  const mapped = objs.map((o) => {
    const r: Record<string, unknown> = Object.fromEntries(fields.map((f) => [f.key, ""]));
    for (const [h, v] of Object.entries(o)) {
      const k = keyOf(h);
      if (k) r[k] = typeof v === "number" || typeof v === "boolean" ? v : v == null ? "" : String(v);
    }
    return r;
  });
  const rows = capRows(cleanRows(mapped, fields, Number.MAX_SAFE_INTEGER));
  if (!rows.length) throw new Error("取り込める行がありませんでした");
  return { fields, rows };
}

// 全体の件数と大きさを上限に収め、同じ行（全項目が同じ）を除く
export function capRows(rows: DeepRow[]): DeepRow[] {
  const seen = new Set<string>();
  const out: DeepRow[] = [];
  let size = 2;
  for (const r of rows) {
    const s = JSON.stringify(r);
    if (seen.has(s)) continue;
    if (out.length >= TOOL_DATA_ROWS_MAX || size + s.length + 1 > TOOL_DATA_MAX) break;
    seen.add(s);
    out.push(r);
    size += s.length + 1;
  }
  return out;
}

const RULES = `守ること:
- 事実（kind: fact）の項目には、実在すると確信できるものだけを書く。地名・名称は正式な表記にする。分からないもの・自信がないものは入れない（件数が減ってもよい）
- 見立て（kind: view）の項目は、遊びのための主観の見立てであり、事実のように書かない。特定の地域・人・団体をおとしめる見立てはしない
- 個人の名前・連絡先など、個人を特定できる情報は入れない`;

// じっくり案件のデータの下書きを作る: まず項目とグループの設計を決め、グループごとに中身を作る
// comment: 人の修正指示（作り直すとき）。prev: 前の設計（作り直すときに、直す所だけ変えるため）
type DataProject = { id: number; title: string; target: string; solution: string; deep_need: string | null };
// 項目・要る件数・使えそうな公開の表を決める（1回 十数円）。中身はここでは作らない
export async function designDeepData(p: DataProject, comment?: string, prev?: DeepSpec): Promise<DeepSpec> {
  const spec = await callJson<DeepSpec>({
    purpose: "じっくり案件のデータの設計",
    projectId: p.id,
    system: `あなたはWebツールで使うデータを設計する担当です。ツールが読む1つの一覧（配列）の、1件ごとの項目と、作るときの分け方（グループ）を決めます。
- 項目は12個まで。key は英小文字・数字・_ だけ。ツールの機能に要るものだけにする
- グループは、一覧を${DEEP_GROUP_MAX}個までに分けたもの（例: 都道府県ごと）。1つのグループに入る件数が${DEEP_ROWS_PER_GROUP}件を超えないように分ける（大きい所は「北海道（道央）」のようにさらに分ける）
- グループは、名前を見ただけで中身を自分で挙げられる分け方にする（例: 都道府県・読みの行（あ行・か行）・分野）。「公式の表の何番目から何番目」のような、表の並び順や位置の範囲では分けない（位置は確かめられず、中身を挙げられない）
- sources: 公的な表・公開のデータベースなど、正しい答えが決まっている一覧から作れるデータなら、元にできる公開の表を、使いやすい順に5つまで書く（name＝正式な名前、url＝ダウンロードや説明のページ。確かな https の URL だけで、分からなければ空、license＝使ってよい条件。分からなければ空、use＝どの項目に使うか）。AI が書くより、表から作るほうが正しい。遊びのための見立てが中心で、元になる表がないデータは [] にする
- goal: 要る件数と、抜けてはいけないもの（例: 4〜100年前のどの年にも1件以上・47都道府県の全部）。ツールの売りが成り立たなくなる抜けを、数えられる形で書く
- check: できたデータを、受け取るときにコードで確かめるための指定。同じもの（品物など）が何行にも出るデータで書く。1つのものが1行だけのデータなら省く
  - id: 同じものを表す key（例: 品物ID）
  - same: 同じ id の中で、どの行も同じ値になるはずの key（例: 単位。年によって単位が変わると、比べられなくなる）
  - order と value: 同じ id の中を並べる key（例: 年）と、並べて比べる数の key（例: 値段）。前の行から${JUMP_RATIO}倍を超えて上がる・下がる所を確かめる
  - must: 抜けると売りが成り立たなくなるもの（どれかの行の値に含まれる言葉。例: 銭湯・はがき）。30個まで
- 全体で${TOOL_DATA_ROWS_MAX}件まで
${RULES}
形式: {"fields":[{"key":"name","label":"市町村名","kind":"fact"},{"key":"mood","label":"町の雰囲気（見立て）","kind":"view"}],"groups":["北海道（道央）","青森県"],"per_group":"各グループで1件ずつ出すもの（例: そのグループの全市町村）","sources":[{"name":"","url":"","license":"","use":""}],"goal":"","check":{"id":"","same":[],"order":"","value":"","must":[]},"note":"このデータの説明。どこが事実で、どこが見立てか"}`,
    user: `ツール名: ${p.title}\n対象: ${p.target}\n何ができるツールか: ${p.solution}\n要るデータ（アイデアに書かれたもの）: ${p.deep_need ?? "（書かれていない）"}${prev ? `\n\n前の設計:\n${JSON.stringify(prev)}` : ""}${comment ? `\n\n人の修正指示: ${comment}` : ""}`,
    validate: isDeepSpec,
  });
  // 前のデータの出どころ（from）は引き継がない（作り直すデータのものではないため）
  const check = cleanCheck(spec.check, spec.fields);
  return { fields: spec.fields, groups: spec.groups, per_group: spec.per_group, note: spec.note, sources: cleanSources(spec.sources), goal: typeof spec.goal === "string" ? spec.goal.trim().slice(0, 400) : "", ...(check ? { check } : {}) };
}

// 決めた項目で、グループごとに API の AI に中身を書かせる（公開の表がなく、クラウドの Claude Code にもつながっていないときだけ。書く量が多いので、1回 数百円かかる）
export async function draftDeepData(p: DataProject, spec: DeepSpec, comment?: string): Promise<{ spec: DeepSpec; rows: DeepRow[] }> {
  const rows: DeepRow[][] = Array.from({ length: spec.groups.length }, () => []);
  const failed: string[] = [];
  const keys = spec.fields.map((f) => `${f.key}（${f.label}・${f.kind === "fact" ? "事実" : "見立て"}）`).join(" / ");
  for (let i = 0; i < spec.groups.length; i += PARALLEL) {
    await Promise.all(spec.groups.slice(i, i + PARALLEL).map(async (group, j) => {
      try {
        const out = await callJson<{ rows: unknown[] }>({
          purpose: "じっくり案件のデータの下書き",
          projectId: p.id,
          system: `あなたはWebツールで使うデータを作る担当です。決められた項目で、指定されたグループの分だけを作ります。
- 1件ごとに、すべての項目を埋める（値は文字・数・真偽のどれか）
- このグループの分は${DEEP_ROWS_PER_GROUP}件まで
${RULES}
形式: {"rows":[{"項目のkey":"値"}]}`,
          user: `ツール名: ${p.title}\nデータの説明: ${spec.note}\n項目: ${keys}\n各グループで出すもの: ${spec.per_group}\n今回のグループ: ${group}${comment ? `\n\n人の修正指示: ${comment}` : ""}`,
          validate: (v): v is { rows: unknown[] } => isObj(v) && Array.isArray(v.rows),
        });
        rows[i + j] = cleanRows(out.rows, spec.fields);
      } catch {
        failed.push(group);
      }
    }));
  }
  const all = capRows(rows.flat());
  if (!all.length) throw new Error("データの下書きを1件も作れませんでした");
  if (failed.length) spec.note = `${spec.note}（作れなかったグループ: ${failed.slice(0, 10).join("・")}${failed.length > 10 ? ` ほか${failed.length - 10}件` : ""}）`;
  return { spec, rows: all };
}
