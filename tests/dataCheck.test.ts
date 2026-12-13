import "./setup";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, test } from "node:test";
import { GET, POST } from "../src/app/api/data-jobs/[id]/route";
import { checkText, cleanCheck, dataProblems, judgeData, type DeepCheck } from "../src/lib/dataCheck";
import { dataRequestText, dataWait } from "../src/lib/dataRoutine";
import { db, type ApprovalRow } from "../src/lib/db";
import { dataFactsText, type DeepField, type DeepSpec } from "../src/lib/deep";

// クラウドの Claude Code が作ったデータの中身を、受け取るときにコードで確かめる（12/13 に運営者が決めた。#99 で単位の混ざり・値の跳ね・品物の消え方が続いたため）

const FIELDS: DeepField[] = ["item_id", "name", "unit", "year", "price"].map((key) => ({ key, label: key, kind: "fact" as const }));
const CHECK: DeepCheck = { id: "item_id", same: ["unit"], order: "year", value: "price", must: ["銭湯"] };
const r = (item_id: string, year: number, price: number, unit = "1kg", name = item_id) => ({ item_id, name, unit, year, price });
const GOOD = [r("rice", 1950, 100), r("rice", 1960, 150), r("rice", 1970, 280), r("sento", 1950, 10, "1回", "銭湯"), r("sento", 1960, 17, "1回", "銭湯"), r("sento", 1970, 30, "1回", "銭湯")];

test("中身の確かめ: 項目にない key は捨て、並べる key と数の key は両方そろったときだけ使う", () => {
  assert.equal(cleanCheck({ id: "nope" }, FIELDS), undefined);
  assert.equal(cleanCheck("x", FIELDS), undefined);
  assert.deepEqual(cleanCheck({ id: "item_id", same: ["unit", "nope", "item_id"], order: "year", value: "", must: ["銭湯", "", 3] }, FIELDS), { id: "item_id", same: ["unit"], order: "year", must: ["銭湯"] }); // 並べる key だけでも残す（件数の少なさを見る）
  assert.deepEqual(cleanCheck(CHECK, FIELDS), CHECK);
});

test("中身の確かめ: そろったデータは通し、check がなければ何も確かめない", () => {
  assert.deepEqual(dataProblems(GOOD, CHECK), []);
  assert.deepEqual(dataProblems([r("a", 1950, 1, "1kg"), r("a", 1951, 100, "1g")], undefined), []);
});

test("中身の確かめ: 単位の混ざりは理由では通さず、跳ね・少なさ・抜け・前の版から消えたものは、理由を書けば通す", () => {
  const rows = [
    r("egg", 1961, 88, "400g"), r("egg", 1962, 23, "100g"), r("egg", 1963, 24, "100g"), // 単位の混ざりと、値の跳ね
    r("milk", 2009, 628), r("milk", 2011, 217), r("milk", 2012, 220), // 値の跳ね（半分より下）
    r("subway", 2023, 180), // 件数が少ない
  ];
  const keys = dataProblems(rows, CHECK, { rows: [r("taxi", 2017, 410), r("egg", 1961, 88)] }).map((p) => p.key);
  assert.deepEqual(keys.sort(), ["そろわない:egg:unit", "少ない:subway", "抜け:銭湯", "消えた:taxi", "跳ね:egg:1961→1962", "跳ね:milk:2009→2011"].sort());
  const explained = { "跳ね:egg:1961→1962": "理由", "跳ね:milk:2009→2011": "配達の瓶から店の紙パックに変わった", "少ない:subway": "理由", "抜け:銭湯": "表がない", "消えた:taxi": "指示で外した" };
  const j = judgeData(rows, CHECK, { rows: [r("taxi", 2017, 410)] }, explained);
  assert.ok("error" in j);
  assert.match(j.error, /理由では通せません[^]*そろわない:egg:unit/);
  assert.doesNotMatch(j.error, /跳ね:milk/); // 理由を書いたものは、もう返さない
  const fixed = rows.map((x) => (x.item_id === "egg" ? { ...x, unit: "1kg" } : x));
  const ok = judgeData(fixed, CHECK, { rows: [r("taxi", 2017, 410)] }, { ...explained, "関係ない:x": "y", "跳ね:milk:2009→2011": "  配達の瓶から\n店の紙パックに変わった " });
  assert.ok("explained" in ok);
  assert.equal(ok.explained["跳ね:milk:2009→2011"], "配達の瓶から 店の紙パックに変わった");
  assert.equal(ok.explained["関係ない:x"], undefined); // 見つかった問題の理由だけを残す
});

test("中身の確かめ: 空の id・空の混ざった単位・数でない値は理由では通さず、0 をまたぐ変化も跳ねとして見る。前の版は前の版の key で読む", () => {
  const rows = [
    { ...r("x", 1950, 1), item_id: " " }, // id が空
    r("rice", 1950, 100), r("rice", 1960, 110, ""), r("rice", 1970, 120), // 単位が空の行が混ざる
    r("soba", 1950, 100), { ...r("soba", 1960, 0), price: "" }, r("soba", 1970, 500), // 数でない値（空）をはさむと、前後を比べる
    r("tea", 1950, 100), r("tea", 1960, 0), r("tea", 1970, 0), // 0 になる変化
    r("sento", 1950, 10, "1回", "銭湯"), r("sento", 1960, 11, "1回", "銭湯"), r("sento", 1970, 12, "1回", "銭湯"),
  ];
  const keys = dataProblems(rows, CHECK, { rows: [{ product_id: "taxi" }, { product_id: "rice" }], id: "product_id" }).map((p) => p.key).sort();
  assert.deepEqual(keys, ["そろわない:rice:unit", "数でない:soba", "消えた:taxi", "空:item_id", "跳ね:soba:1950→1970", "跳ね:tea:1950→1960"].sort());
  assert.deepEqual(dataProblems(GOOD, CHECK, { rows: [{ other: "a" }] }).map((p) => p.key), ["前の版:item_id"]); // 前の版を読めないときは黙って省かない
  const long = "x".repeat(120);
  const j = judgeData([r(long, 1950, 1), r(long, 1960, 10), r(long, 1970, 11), ...GOOD], CHECK, null, { [`跳ね:${long}:1950→1960`]: "値上げ" });
  assert.ok("explained" in j); // 長い名前も、返したとおりの名前で通る
});

test("中身の確かめ: 負の数どうしは大きさの比で見て、同じ順の行が2つあっても別の跳ねは別の名前にする。新しい版に check がなくても、前の版の key で消えたものを見る", () => {
  const temp = { id: "item_id", order: "year", value: "price" };
  assert.deepEqual(dataProblems([r("t", 1, -10), r("t", 2, -11), r("t", 3, -30)], temp).map((p) => p.key), ["跳ね:t:2→3"]);
  assert.deepEqual(dataProblems([r("a", 2010, 10), r("a", 2011, 30), r("a", 2011, 100)], temp).map((p) => p.key), ["跳ね:a:2010→2011", "跳ね:a:2011→2011"]);
  assert.deepEqual(dataProblems([r("a", 1, 10), r("a", "1月" as unknown as number, 10), r("a", 2, 10)], temp), []); // 数と文字が混ざっても、行の順によらず同じ並び
  assert.deepEqual(dataProblems([r("rice", 1950, 1)], undefined, { rows: [r("taxi", 1950, 1)], id: "item_id" }).map((p) => p.key), ["消えた:taxi"]);
  assert.deepEqual(dataProblems([{ x: 1 }], undefined, { rows: [r("taxi", 1950, 1)] }).map((p) => p.key), ["前の版:比べられない"]);
  assert.deepEqual(dataProblems(GOOD, CHECK, { rows: [r("rice", 1950, 1), { ...r("x", 1, 1), item_id: "" }] }).map((p) => p.key), ["前の版:item_id"]); // 読めない行が一部でもあれば理由を求める
});

test("中身の確かめ: 理由のない問題は、名前と書き方を付けて返す。並べる key は数でも文字でも順に並べる", () => {
  const j = judgeData([r("rice", 1950, 100), r("rice", 1960, 300), r("rice", 1970, 310), r("sento", 1950, 10, "1回", "銭湯"), r("sento", 1960, 11, "1回", "銭湯"), r("sento", 1970, 12, "1回", "銭湯")], CHECK, null, undefined);
  assert.ok("error" in j);
  assert.match(j.error, /1件の直す所/);
  assert.match(j.error, /跳ね:rice:1950→1960: rice の price が 1950の 100 から 1960の 300 に飛んでいます/);
  assert.match(j.error, /"explained": \{"跳ね:rice:1950→1960"/);
  const byText = dataProblems([r("a", 0, 10), r("a", 0, 11), r("a", 0, 12)].map((x, i) => ({ ...x, year: ["2001年", "1999年", "2000年"][i] })), { id: "item_id", order: "year", value: "price" });
  assert.deepEqual(byText, []); // 文字の年も順に並べてから比べる（並べないと 2001年の10 → 1999年の11 で比べてしまう）
});

test("中身の確かめ: 並べる key だけでも件数を見る。跳ねの名前はデータ全体で重ならず、同じ順の行は数の順に置く。文に並べるのは合わせて40件まで", () => {
  assert.deepEqual(dataProblems([r("a", 1950, 1)], { id: "item_id", order: "year" }).map((p) => p.key), ["少ない:a"]);
  const temp = { id: "item_id", order: "year", value: "price" };
  const keys = dataProblems([r("a", "b:1950" as unknown as number, 1), r("a", "c" as unknown as number, 10), r("a", "d" as unknown as number, 10), r("a:b", 1950, 1), r("a:b", "c" as unknown as number, 10), r("a:b", "d" as unknown as number, 10)], temp).map((p) => p.key);
  assert.equal(new Set(keys).size, keys.length); // 別の品物の跳ねが同じ名前にならない
  const one = dataProblems([r("x", 2010, 10), r("x", 2011, 100), r("x", 2011, 30)], temp).map((p) => p.text);
  const two = dataProblems([r("x", 2010, 10), r("x", 2011, 30), r("x", 2011, 100)], temp).map((p) => p.text);
  assert.deepEqual(one, two); // 行の順が変わっても、同じ名前は同じ跳ねを指す
  const many = [...Array.from({ length: 30 }, (_, i) => [r(`u${i}`, 1, 1, "1kg"), r(`u${i}`, 2, 1, "1g"), r(`u${i}`, 3, 1, "1kg")]).flat(), ...Array.from({ length: 30 }, (_, i) => [r(`j${i}`, 1, 1), r(`j${i}`, 2, 10), r(`j${i}`, 3, 10)]).flat()];
  const j = judgeData(many, { id: "item_id", same: ["unit"], order: "year", value: "price" }, null, {});
  assert.ok("error" in j);
  assert.equal(j.error.split("\n").filter((l) => /^- [^ほ]/.test(l)).length, 40);
  assert.equal(j.problems.length, 60);
});

test("中身の確かめ: 依頼文に、受け取るときに確かめることを書く", () => {
  assert.equal(checkText(undefined, false), "");
  const t = checkText(CHECK, true);
  assert.match(t, /item_id の中で、unit が1つにそろっているか/);
  assert.match(t, /2倍を超えて/);
  assert.match(t, /銭湯/);
  assert.match(t, /前の版にあった item_id が、なくなっていないか/);
  assert.doesNotMatch(checkText(CHECK, false), /前の版/);
  assert.match(checkText(CHECK, false), /0 になる・0 から変わる・プラスとマイナスが入れ替わる/);
  assert.match(checkText(undefined, true, "item_id"), /前の版にあった item_id が/); // 新しい版に check がなくても、前の版の key で確かめることを書く
  assert.match(checkText(undefined, true), /前の版:比べられない/);
});

// ---- ルーティンの入口での確かめ ----

const LAB = "d".repeat(40);
const KEY = "job-key";
const KEY_HASH = crypto.createHash("sha256").update(KEY).digest("hex");
const SPEC: DeepSpec = { fields: FIELDS, groups: ["a"], per_group: "", note: "値段の一覧", sources: [], check: CHECK };
const SRC = { name: "小売物価統計調査", url: "https://example.org/cpi", license: "政府標準利用規約", use: "値段" };

beforeEach(() => {
  process.env.LAB_DATA_TOKEN = LAB;
  process.env.LAB_TOOL_TOKEN = "t".repeat(40);
  db().prepare("DELETE FROM approvals").run();
});

function waiting(prevRows?: object[]) {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_need) VALUES ('千円札', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 1, '値段')").run().lastInsertRowid);
  const prevDataId = prevRows ? Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows, status) VALUES (?, ?, ?, 'revised')").run(pid, JSON.stringify(SPEC), JSON.stringify(prevRows)).lastInsertRowid) : undefined;
  const specId = Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows, status) VALUES (?, ?, '[]', 'spec')").run(pid, JSON.stringify(SPEC)).lastInsertRowid);
  const id = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'data', 'x', 'r', ?)").run(pid, JSON.stringify({ specId, waiting: "routine", jobKey: KEY_HASH, ...(prevDataId ? { prevDataId, comment: "タクシーは外す" } : {}) })).lastInsertRowid);
  return { pid, id, prevDataId };
}
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const headers = { authorization: `Bearer ${LAB}`, "x-job-key": KEY };
const post = (id: number, body: unknown) => POST(new Request(`http://x/api/data-jobs/${id}`, { method: "POST", headers, body: JSON.stringify(body) }), params(id));
const get = (id: number, q = "") => GET(new Request(`http://x/api/data-jobs/${id}${q}`, { headers }), params(id));
const row = (id: number) => db().prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;

test("データのルーティン: 中身の確かめに通らないデータは 400 で理由を返し、理由を書いて入れ直せば受け取る。理由は人の確認と設計書に渡る", async () => {
  const { id } = waiting();
  const bad = [...GOOD, r("milk", 2009, 628), r("milk", 2011, 217), r("milk", 2012, 220)];
  const res = await post(id, { rows: bad, sources: [SRC], checks: "数えた" });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; problems: string[] };
  assert.match(body.error, /跳ね:milk:2009→2011/);
  assert.deepEqual(body.problems, ["跳ね:milk:2009→2011"]); // 問題の名前は、全部を problems で返す
  assert.equal(dataWait(row(id).payload).dataId, undefined); // まだ受け取っていない
  assert.equal((await post(id, { rows: bad, sources: [SRC], checks: "数えた", explained: { "跳ね:milk:2009→2011": "2011年から店の紙パックに変わった" } })).status, 202);
  const saved = db().prepare("SELECT spec, rows FROM deep_data WHERE id = ?").get(dataWait(row(id).payload).dataId!) as { spec: string; rows: string };
  const spec = JSON.parse(saved.spec) as DeepSpec;
  assert.deepEqual(spec.from?.explained, { "跳ね:milk:2009→2011": "2011年から店の紙パックに変わった" });
  assert.match(dataFactsText({ spec, rows: JSON.parse(saved.rows) }), /跳ね:milk:2009→2011: 2011年から店の紙パックに変わった/);
});

test("データのルーティン: 修正の作り直しでは、前の版を ?prev=1 で読め、前の版から消えたものは理由がないと受け取らない", async () => {
  const prev = [...GOOD, r("taxi", 2017, 410), r("taxi", 2019, 420), r("taxi", 2022, 500)];
  const { id } = waiting(prev);
  const text = dataRequestText(row(id));
  assert.match(text, /## 前の版のデータ（9件）/);
  assert.match(text, new RegExp(`/api/data-jobs/${id}\\?prev=1`));
  assert.match(text, /前の版にあった item_id が、なくなっていないか/);
  const got = await get(id, "?prev=1");
  assert.equal(got.status, 200);
  assert.deepEqual(((await got.json()) as { rows: unknown[] }).rows, prev);
  const res = await post(id, { rows: GOOD, sources: [SRC], checks: "数えた" });
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /消えた:taxi/);
  assert.equal((await post(id, { rows: GOOD, sources: [SRC], checks: "数えた", explained: { "消えた:taxi": "運営者の指示で外した" } })).status, 202);
});

test("データのルーティン: 前の版がない依頼では ?prev=1 は 404 で、依頼文にも前の版の節を書かない", async () => {
  const { id } = waiting();
  assert.equal((await get(id, "?prev=1")).status, 404);
  assert.doesNotMatch(dataRequestText(row(id)), /前の版のデータ/);
});
