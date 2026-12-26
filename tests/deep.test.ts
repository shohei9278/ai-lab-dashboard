import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { capRows, cleanRows, deepAllowance, isDeepSpec, isPositionalGroup, parseCsv, parseUploadedData, sampleRows, type DeepField } from "../src/lib/deep";
import { abandonStuck, decide, deepDataStuck, getProject, isDeepIdea, staticToolIssues, uploadDeepData, type Idea } from "../src/lib/loop";
import { pendingApprovals } from "../src/lib/views";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { TOOL_DATA_ROWS_MAX, TOOL_DEEP_CODE_MAX, TOOL_HTML_MAX, normalizeLp } from "../lp-site/src/lp/content";

const FIELDS: DeepField[] = [{ key: "name", label: "市町村名", kind: "fact" }, { key: "mood", label: "雰囲気", kind: "view" }];

test("じっくり案件の枠: データは window.labData に置き、閉じタグで抜けられない。Google Fonts は fonts のときだけ開ける", () => {
  const html = wrapToolHtml("<p>x</p>", { data: [{ name: "</script><script>alert(1)</script>" }], fonts: true });
  assert.ok(html.includes("window.labData="));
  assert.ok(!html.includes("</script><script>alert(1)"));
  assert.ok(html.includes("https://fonts.googleapis.com") && html.includes("https://fonts.gstatic.com"));
  // 紹介イラストは、その場所の画像だけを読めるようにし、window.labAssets で渡す。https でない URL は使わない
  const withIll = wrapToolHtml("<p>x</p>", { illustration: "https://abc.supabase.co/storage/v1/object/public/ill/p40.png" });
  assert.ok(withIll.includes("img-src data: blob: https://abc.supabase.co;"));
  assert.ok(withIll.includes('window.labAssets={"illustration":"https://abc.supabase.co/storage/v1/object/public/ill/p40.png"}'));
  const bad = wrapToolHtml("<p>x</p>", { illustration: "javascript:alert(1)" });
  assert.ok(bad.includes("img-src data: blob:;") && bad.includes("window.labAssets={}"));
  const plain = wrapToolHtml("<p>x</p>");
  assert.ok(!plain.includes("labData") && !plain.includes("fonts.googleapis.com"));
  // 親のページが遅れて受け取れるようになっても、聞き直せば高さを知らせ直す
  assert.ok(plain.includes('e.data.__lab==="ping")h()'));
});

test("じっくり案件の中身: 上限を超えるデータは公開する中身に入れない", () => {
  const base = { headline: "h", subheadline: "s", pains: ["a", "b", "c"], features: [{ title: "t", body: "b", icon: "clock" }, { title: "t", body: "b", icon: "clock" }, { title: "t", body: "b", icon: "clock" }], cta: "c", faq: [] };
  const ok = normalizeLp({ ...base, tool: { html: "<script></script>", shareText: "x", data: [{ name: "札幌市" }], fonts: true } });
  assert.deepEqual(ok.tool?.data, [{ name: "札幌市" }]);
  assert.equal(ok.tool?.fonts, true);
  const big = normalizeLp({ ...base, tool: { html: "<script></script>", shareText: "x", data: Array.from({ length: TOOL_DATA_ROWS_MAX + 1 }, (_, i) => ({ i })) } });
  assert.equal(big.tool?.data, undefined);
  assert.equal(normalizeLp({ ...base, tool: { html: "<script></script>", shareText: "x", fonts: "yes" } }).tool?.fonts, undefined);
  // コードの保存の上限は、データがあっても TOOL_HTML_MAX（Claude Code で作った約64,000文字のじっくり案件のツールが捨てられた。#74）
  const deepCode = `<script>${"x".repeat(64_000)}</script>`;
  assert.ok(normalizeLp({ ...base, tool: { html: deepCode, shareText: "x", data: [{ name: "札幌市" }] } }).tool?.data);
  const tooLong = `<script>${"x".repeat(TOOL_HTML_MAX)}</script>`;
  assert.equal(normalizeLp({ ...base, tool: { html: tooLong, shareText: "x", data: [{ name: "札幌市" }] } }).tool, undefined);
  assert.equal(normalizeLp({ ...base, tool: { html: tooLong, shareText: "x" } }).tool, undefined);
  assert.equal(normalizeLp({ ...base, tool: { html: "  ", shareText: "x" } }).tool, undefined, "空のツールは入れない");
});

test("じっくり案件のコードの決まり: Google Fonts の読み込みだけを許し、ほかの外部ファイルや通信は止める", () => {
  const font = '<link href="https://fonts.googleapis.com/css2?family=Zen+Maru+Gothic&display=swap" rel="stylesheet"><script>1</script>';
  // Google Fonts は、じっくり案件でなくても使ってよい
  assert.deepEqual(staticToolIssues(font, false), []);
  assert.deepEqual(staticToolIssues(font, true), []);
  assert.ok(staticToolIssues('<link href="https://example.com/a.css" rel="stylesheet"><script>1</script>', true).some((x) => x.includes("外部のファイル")));
  assert.ok(staticToolIssues('<script>fetch("https://fonts.googleapis.com/x")</script>', true).some((x) => x.includes("通信")));
  const long = `<script>${"x".repeat(TOOL_DEEP_CODE_MAX)}</script>`;
  assert.ok(staticToolIssues(long, true).some((x) => x.includes("長すぎる")));
  // #64 で止まった長さ（61,139文字）は、そろえた上限（8万文字）なら通る（11/27 に運営者が決めた）
  const like64 = `<script>${"x".repeat(61_139 - 17)}</script>`;
  assert.equal(like64.length, 61_139);
  assert.ok(!staticToolIssues(like64, true).some((x) => x.includes("長すぎる")));
  // AIが1回で書いたツールは、じっくり案件でなくても同じ8万文字まで（そろえる前は、じっくり案件だけが6万文字で、6万文字を超えるものはじっくり案件だけで止まっていた）
  assert.ok(staticToolIssues(long, false, { byAi: true }).some((x) => x.includes("長すぎる")));
  assert.ok(!staticToolIssues(like64, false, { byAi: true }).some((x) => x.includes("長すぎる")));
  // Claude Code で作ったツールは、12万文字まで（12/21 に運営者が決めた。#86 の第12版が 79,977文字で、コメントを削って収めていた）
  assert.ok(!staticToolIssues(long, false).some((x) => x.includes("長すぎる")));
  assert.ok(staticToolIssues(`<script>${"x".repeat(TOOL_HTML_MAX)}</script>`, false).some((x) => x.includes("長すぎる")));
});


test("決まりのチェック: 行のコメント（//）の後ろに文が続いてコメントにされている形を見つける（提案箱 #273。#108 の第3版の2つの行）", () => {
  const msg = (h: string) => staticToolIssues(h).filter((x) => x.includes("行のコメント"));
  // #108 の第3版の形
  const v3 = "<script>\nconst fill = new THREE.PointLight(0xffffff, 0.6); // 横からの補助の光 fill.position.set(-4, 6, 2); scene.add(fill);\nswirl.renderOrder = 2; // 高い段でも渦が欠けないように swirl.frustumCulled = false;\n</script>";
  const found = msg(v3);
  assert.equal(found.length, 1);
  assert.match(found[0], /コメントと文を別の行に分ける/);
  assert.match(found[0], /fill\.position\.set/);
  assert.match(found[0], /swirl\.frustumCulled/);
  assert.equal(msg("<script>\n// 説明 a.b.c(1);\n</script>").length, 1);
  assert.equal(msg("<script>\n// 説明 x.y = false;\n</script>").length, 1);
  // ふつうのコメント・コードを書いた例のコメント・URL では出さない
  assert.deepEqual(msg("<script>\n// 渦が欠けないようにする\nswirl.frustumCulled = false; // 高い段でも欠けないように\n</script>"), []);
  assert.deepEqual(msg("<script>\n// ctx.fillText(...) で結果を描く\n// 例: x.y == 1 のとき;\n</script>"), []);
  assert.deepEqual(msg('<script>\nconst u = "https://example.com/説明 a.b(1);";\n// fill.position.set(0, 1, 2);\n</script>'), []);
  // テンプレートリテラル・文字列・正規表現・HTML の本文の同じ文字は、行のコメントではないので出さない（PR #553 の ai-review の指摘）
  assert.deepEqual(msg("<p>// 説明 a.b(1);</p>\n<script>\nconst help = `使い方\n// 説明 a.b(1);\n`;\n</script>"), []);
  assert.deepEqual(msg("<script>\nconst t = `${x ? \"// 説明 a.b(1);\" : \"\"}\n// 説明 c.d(1);\n`;\nconst r = /\\/\\/ 説明 a.b(1);/;\n</script>"), []);
  // テンプレートリテラルの ${ … } の中の本当のコメントは見る
  assert.equal(msg("<script>\nconst t = `${(() => {\n  // 説明 a.b(1);\n  return 1;\n})()}`;\n</script>").length, 1);
  // 最初の候補の前に日本語がなくても、日本語の説明に続く後ろの候補があれば出す（PR #553 の ai-review の指摘）
  assert.equal(msg("<script>\n// ctx.save() のあとに状態を戻す ctx.restore();\n</script>").length, 1);
  // 条件文の直後の正規表現の中の // は、行のコメントではないので出さない。割り算の後ろの本当の行のコメントは出す（PR #553 の2回目の ai-review の指摘）
  assert.deepEqual(msg("<script>\nif (ok) /[// 説明 a.b(1);]/.test(s);\n</script>"), []);
  assert.equal(msg("<script>\nconst h = function () {} / 2; // 説明 a.b(1);\n</script>").length, 1);
  // 実行されないもの（textarea の中に見せる例・JSON などの type のスクリプト）は見ない。module のスクリプトは見る
  assert.deepEqual(msg("<textarea><script>\n// 説明 a.b(1);\n</script></textarea>\n<script>const x = 1;</script>"), []);
  assert.deepEqual(msg('<script type="text/plain">\n// 説明 a.b(1);\n</script><script>const x = 1;</script>'), []);
  assert.equal(msg('<script type="module">\n// 説明 a.b(1);\n</script>').length, 1);
  // src のあるスクリプトの本文（実行されない）・HTML 形式のコメント・先頭の #! は見ない（PR #553 の3回目の ai-review の指摘）
  assert.deepEqual(msg('<script src="app.js">\n// 説明 a.b(1);\n</script>'), []);
  assert.deepEqual(msg("<script>\n<!-- 説明 a.b(1);\nconst x = 1;\n</script>"), []);
  assert.deepEqual(msg("<script>#!説明 a.b(1);\nconst x = 1;\n</script>"), []);
});
test("じっくり案件のデータ: 項目がそろった行だけを残し、同じ行を除き、例は等間隔に取る", () => {
  const rows = cleanRows([{ name: "札幌市", mood: "にぎやか" }, { name: "小樽市" }, { name: "函館市", mood: 3 }, "x", { name: "札幌市", mood: "にぎやか" }], FIELDS);
  assert.deepEqual(rows, [{ name: "札幌市", mood: "にぎやか" }, { name: "函館市", mood: 3 }, { name: "札幌市", mood: "にぎやか" }]);
  assert.equal(capRows(rows).length, 2);
  assert.deepEqual(sampleRows([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5), [1, 3, 5, 7, 9]);
  assert.equal(isDeepSpec({ fields: FIELDS, groups: ["北海道"], per_group: "全市町村", note: "説明" }), true);
  assert.equal(isDeepSpec({ fields: [{ key: "Name", label: "x", kind: "fact" }], groups: ["a"], per_group: "", note: "" }), false);
  assert.equal(isDeepSpec({ fields: [FIELDS[0], FIELDS[0]], groups: ["a"], per_group: "", note: "" }), false);
});

test("じっくり案件: tool で要るデータが書かれた案だけ。直近7日の上限で数える", () => {
  const idea = { title: "t", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5 } as Idea;
  assert.equal(isDeepIdea({ ...idea, kind: "tool", deep: "全国の市町村" }), true);
  assert.equal(isDeepIdea({ ...idea, kind: "lp", deep: "全国の市町村" }), false);
  assert.equal(isDeepIdea({ ...idea, kind: "tool", deep: " " }), false);
  saveSettings({ deepPerWeek: 2 });
  const before = deepAllowance();
  db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep) VALUES ('じっくり', 't', 'p', 's', 'h', 'r', 'idea', 'm', 'tool', 1)").run();
  assert.equal(deepAllowance(), Math.max(0, before - 1));
  saveSettings({ deepPerWeek: 0 });
  assert.equal(deepAllowance(), 0);
  saveSettings({ deepPerWeek: 1 });
});

test("じっくり案件のデータの確認: 中身の例は運営者にだけ見せ、却下すると案件を見送る", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_need) VALUES ('運命の町', 't', 'p', 's', 'h', 'r', 'idea', 'm', 'tool', 1, '全国の市町村')").run().lastInsertRowid);
  const spec = { fields: FIELDS, groups: ["北海道"], per_group: "全市町村", note: "説明" };
  const dataId = Number(db().prepare("INSERT INTO deep_data (project_id, spec, rows) VALUES (?, ?, ?)").run(pid, JSON.stringify(spec), JSON.stringify([{ name: "札幌市", mood: "にぎやか" }])).lastInsertRowid);
  const aid = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'data', 'データを確かめる', '理由', ?)").run(pid, JSON.stringify({ dataId })).lastInsertRowid);
  const owner = pendingApprovals(pid, true).find((a) => a.id === aid)!;
  assert.equal(owner.data?.count, 1);
  assert.deepEqual(owner.data?.sample, [{ name: "札幌市", mood: "にぎやか" }]);
  assert.equal(owner.project.deep, true);
  const guest = pendingApprovals(pid).find((a) => a.id === aid)!;
  assert.equal(guest.data?.count, 1);
  assert.equal(guest.data?.sample, undefined);
  await decide(aid, "reject");
  assert.equal((db().prepare("SELECT stage FROM projects WHERE id = ?").get(pid) as { stage: string }).stage, "rejected");
  assert.equal((db().prepare("SELECT status FROM deep_data WHERE id = ?").get(dataId) as { status: string }).status, "rejected");
});

test("じっくり案件のデータ（2回目の直し）: 空欄は残し、名前が空の行は捨てる。位置の範囲で分けた設計は受け付けない", () => {
  const f3: DeepField[] = [{ key: "kanji", label: "字", kind: "fact" }, { key: "grade", label: "学年", kind: "fact" }, { key: "variants", label: "許容字体", kind: "fact" }];
  const rows = cleanRows([{ kanji: "囲", grade: 5, variants: "" }, { kanji: "", grade: 1, variants: "" }, { kanji: "叱", grade: "中学以降", variants: null }], f3);
  assert.deepEqual(rows, [{ kanji: "囲", grade: 5, variants: "" }, { kanji: "叱", grade: "中学以降", variants: "" }]);
  assert.equal(isPositionalGroup("4年（配当表の掲載順 153〜202字目）"), true);
  assert.equal(isPositionalGroup("あ行"), false);
  // ai-review の指摘: 言い方を変えた位置の範囲も見分ける。ふつうのグループは止めない
  for (const g of ["配当表の掲載順 153〜202", "No.153-202", "１５３〜２０２字目", "40番目〜80番目", "#41-80", "通し番号 1～60"]) assert.equal(isPositionalGroup(g), true, g);
  for (const g of ["北海道（道央）", "1〜3年", "11月1-15日", "Nov 1-15", "No.12 の章"]) assert.equal(isPositionalGroup(g), false, g);
  assert.equal(isDeepSpec({ fields: f3, groups: ["1年（1〜40字目）"], per_group: "", note: "" }), false);
});

test("人が入れるデータ: CSV の見出しは項目の名前か key に合わせ、引用符の中のカンマや改行も読む", () => {
  assert.deepEqual(parseCsv('a,b\n"x,1","y\n2"\n'), [["a", "b"], ["x,1", "y\n2"]]);
  const spec = { fields: FIELDS, groups: ["g"], per_group: "", note: "" };
  const csv = parseUploadedData("﻿市町村名,mood,関係ない列\n札幌市,にぎやか,x\n,空の名前,x\n函館市,,x\n", spec);
  assert.deepEqual(csv.rows, [{ name: "札幌市", mood: "にぎやか" }, { name: "函館市", mood: "" }]);
  const json = parseUploadedData(JSON.stringify([{ name: "小樽市", mood: "坂が多い" }]), spec);
  assert.equal(json.rows.length, 1);
  const free = parseUploadedData("字,学年\n一,1\n", null);
  assert.deepEqual(free.fields.map((f) => f.label), ["字", "学年"]);
  assert.deepEqual(free.rows, [{ col1: "一", col2: "1" }]);
  assert.throws(() => parseUploadedData("mood\nにぎやか\n", spec), /市町村名/);
  assert.throws(() => parseUploadedData("{x", spec), /JSON/);
  // ai-review の指摘: 見出しが重なると列が消えるので止める。作った key と見出しがぶつかっても、key は重ならない
  assert.throws(() => parseUploadedData("name,name\n札幌市,函館市\n", null), /重なっています/);
  assert.throws(() => parseUploadedData(",,name\na,b,c\n", null), /空の見出しが2つ以上/);
  assert.equal(parseUploadedData(",name\na,b\n", null).fields.length, 2);
  const clash = parseUploadedData("日本語,col1\nあ,い\n", null);
  assert.equal(new Set(clash.fields.map((f) => f.key)).size, 2);
  assert.deepEqual(clash.fields.map((f) => f.key), ["col1", "col2"]);
  assert.deepEqual(clash.rows, [{ col1: "あ", col2: "い" }]);
});

test("じっくり案件の下書きの失敗: 判断待ちに理由を出し、データがないうちは承認できず、人が入れたデータに差し替えられる", async () => {
  const pid = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_need) VALUES ('手紙ひらき帳', 't', 'p', 's', 'h', 'r', 'idea', 'm', 'tool', 1, '常用漢字')").run().lastInsertRowid);
  assert.equal(deepDataStuck(getProject(pid)!), true);
  // 大きなデータが要らないじっくり案件は、データの下書きがないので、止まっていてもデータからやり直さない
  const plain = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_plan) VALUES ('演出つき診断', 't', 'p', 's', 'h', 'r', 'idea', 'm', 'tool', 1, '結果の演出')").run().lastInsertRowid);
  assert.equal(deepDataStuck(getProject(plain)!), false);
  const aid = Number(db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason, payload) VALUES (?, 'data', '作れませんでした', '理由', ?)").run(pid, JSON.stringify({ error: "データの下書きを1件も作れませんでした" })).lastInsertRowid);
  assert.equal(deepDataStuck(getProject(pid)!), false);
  const v = pendingApprovals(pid, true).find((a) => a.id === aid)!;
  assert.equal(v.data?.id, null);
  assert.match(v.data?.error ?? "", /1件も/);
  await assert.rejects(decide(aid, "approve"), /確かめるデータがありません/);
  assert.equal((db().prepare("SELECT status FROM approvals WHERE id = ?").get(aid) as { status: string }).status, "pending");
  assert.equal(uploadDeepData(aid, "字,学年\n一,1\n二,1\n"), 2);
  const after = pendingApprovals(pid, true).find((a) => a.id === aid)!;
  assert.equal(after.data?.count, 2);
  assert.ok(after.proposal.includes("人が入れたもの"));
});

test("作成が止まった案件を見送る: 止まった案件だけを見送りにし、記録は残す", () => {
  const ins = (stage: string) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, deep_need) VALUES ('止まった', 't', 'p', 's', 'h', 'r', ?, 'm', 'tool', 1, '漢字')").run(stage).lastInsertRowid);
  const stuck = ins("idea");
  abandonStuck(stuck, "前の作りで作った案件のため");
  assert.equal(getProject(stuck)!.stage, "rejected");
  const ev = db().prepare("SELECT actor, message FROM events WHERE project_id = ? AND kind = 'abandon'").get(stuck) as { actor: string; message: string };
  assert.equal(ev.actor, "human");
  assert.match(ev.message, /前の作りで作った案件のため/);
  assert.throws(() => abandonStuck(stuck, ""), /作成が止まった案件だけ/);
  const live = ins("live");
  assert.throws(() => abandonStuck(live, ""), /作成が止まった案件だけ/);
  const waiting = ins("idea");
  db().prepare("INSERT INTO approvals (project_id, kind, proposal, reason) VALUES (?, 'idea', 'p', 'r')").run(waiting);
  assert.throws(() => abandonStuck(waiting, ""), /作成が止まった案件だけ/);
});
