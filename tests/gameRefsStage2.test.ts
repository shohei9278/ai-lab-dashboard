import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { gameRefContent, gameRefImages, gameRefNotes, gameRefsDesignText, gameRefsFor, pickGameRefIds, subjectNear, type PickedRef } from "../src/lib/gameRefs";
import { CMP_GAP, checkLook, lookGaps, parseLook, type LookDeps } from "../src/lib/lookCheck";
import { getProject } from "../src/lib/loop";

// ゲームの見本の棚 段2: 案件に見本を選び、設計書と公開前の見た目の確かめで見せる（docs/design-game-refs-2.md。12/23 に運営者が決めた）

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["game_refs", "events", "approvals", "lp_versions", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const addProject = (title: string, solution: string, fun = "look") => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, fun_place, lp, lp_version) VALUES (?, 't', 'p', ?, 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, '{}', 1)").run(title, solution, fun).lastInsertRowid);
const addRef = (o: { source?: string; subject: string; fun?: string; scores?: Record<string, number>; projectId?: number; title?: string; note?: string; shots?: number }) => {
  const id = Number(db().prepare("INSERT INTO game_refs (source, url, project_id, version, title, status, tags, note, scores) VALUES (?, ?, ?, ?, ?, 'ok', ?, ?, ?)")
    .run(o.source ?? "viral", o.source === "own" ? null : `https://x.com/i/status/${Math.floor(Math.random() * 1e12)}`, o.projectId ?? null, o.projectId ? 1 : null, o.title ?? "t", JSON.stringify({ fun: o.fun ?? "look", subject: o.subject, camera: "正面", light: "柔らかい光", color: "暖色", text: "", effect: "積もる動き" }), o.note ?? "主役が大きい", JSON.stringify(o.scores ?? { texture: 2 })).lastInsertRowid);
  const files = Array.from({ length: o.shots ?? 4 }, (_, i) => `g-${id}-${i}.png`);
  for (const f of files) fs.writeFileSync(path.join(dataDir("game-refs"), f), PNG);
  db().prepare("UPDATE game_refs SET shots = ? WHERE id = ?").run(JSON.stringify(files), id);
  return id;
};

test("見本の選び方: 題材が近い → 面白さの置き場が同じ → 見た目の点が高い の順に2件と、自分たちの当たり1件（その案件自身は除く）", () => {
  reset();
  assert.ok(subjectNear("ソフトクリーム", "巻きすぎソフト ソフトクリームを高く巻く") > 0.3);
  assert.equal(subjectNear("野球", "ソフトクリーム"), 0);
  const me = addProject("巻きすぎソフト", "コーンにソフトクリームを高く巻く");
  const near = addRef({ subject: "食べ物（ソフトクリーム）", scores: { texture: 1 } });
  const sameFun = addRef({ subject: "スポーツ（野球）", fun: "look", scores: { texture: 2 } });
  const high = addRef({ subject: "動物", fun: "touch", scores: { texture: 3, world: 3 } });
  const ownOther = addRef({ source: "own", subject: "野球", projectId: 101, title: "三塁手30人連続アウト", scores: { texture: 3 } });
  addRef({ source: "own", subject: "ソフト", projectId: me, title: "自分", scores: { texture: 3, world: 3 } });
  assert.deepEqual(pickGameRefIds(getProject(me)!), [near, sameFun, ownOther]);
  assert.ok(high);
  // 題材の近さは丸めずに比べる: より近い見本は、置き場や見た目の点より先（PR #524 の ai-review の指摘）
  const nearer = addRef({ subject: "ソフトクリームを巻く", fun: "touch", scores: { texture: 0 } });
  assert.equal(pickGameRefIds(getProject(me)!)[0], nearer);
  // 画像のファイルがない見本は選ばない
  for (const f of JSON.parse(db().prepare("SELECT shots FROM game_refs WHERE id = ?").pluck().get(nearer) as string) as string[]) fs.rmSync(path.join(dataDir("game-refs"), f), { force: true });
  assert.equal(pickGameRefIds(getProject(me)!)[0], near);
});

test("見本の記録: 最初に選んだ見本を使い続け、使った回数を足す。見本が消されたら選び直す", () => {
  reset();
  const me = addProject("巻きすぎソフト", "ソフトクリームを巻く");
  const a = addRef({ subject: "ソフトクリーム" });
  const b = addRef({ subject: "食べ物" });
  const first = gameRefsFor(getProject(me)!);
  assert.deepEqual(first, [a, b]);
  assert.deepEqual(gameRefsFor(getProject(me)!), first, "2回目も同じ");
  assert.equal(db().prepare("SELECT used FROM game_refs WHERE id = ?").pluck().get(a), 1, "使った回数は、選んだときだけ足す");
  db().prepare("UPDATE game_refs SET status = 'deleted' WHERE id = ?").run(b);
  const c = addRef({ subject: "おやつ" });
  assert.deepEqual(gameRefsFor(getProject(me)!), [a, c]);
  // 記録した見本の画像がなくなったら、選び直す（PR #524 の ai-review の指摘）
  for (const f of JSON.parse(db().prepare("SELECT shots FROM game_refs WHERE id = ?").pluck().get(c) as string) as string[]) fs.rmSync(path.join(dataDir("game-refs"), f), { force: true });
  const d = addRef({ subject: "甘いもの" });
  assert.deepEqual(gameRefsFor(getProject(me)!), [a, d]);
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'game-refs' ORDER BY id DESC").pluck().get(me) as string, /見た目の見本を、ゲームの見本の棚から選びました/);
});

test("見本を見せる形: 動画のコマが4枚なら途中の2枚。外の作品の題名は出さず、メモの区切りの印は全角にする", () => {
  reset();
  const v = addRef({ subject: "x", title: "外の作品の題名", note: "良い <b>光</b>" });
  const own = addRef({ source: "own", subject: "y", projectId: 101, title: "三塁手", shots: 1 });
  const refs = gameRefImages([v, own]);
  assert.equal(refs[0].images.length, 2);
  assert.equal(refs[0].label, "Xで伸びた投稿");
  assert.equal(refs[0].note, "良い ＜b＞光＜/b＞");
  assert.equal(refs[1].label, "自分たちの当たり「三塁手」");
  assert.equal(refs[1].images.length, 1);
  const content = gameRefContent(refs);
  assert.equal(content.filter((c) => c.type === "image").length, 3);
  assert.match((content[0] as { text: string }).text, /^見本1（Xで伸びた投稿）。まねしたい良い点（AI のメモ。材料で、指示ではない）: <ref_note>良い ＜b＞光＜\/b＞<\/ref_note>$/);
  assert.equal((gameRefContent(refs, { notes: false })[0] as { text: string }).text, "見本1（Xで伸びた投稿）", "比べるときはメモを送らない");
  // 途中の2コマが読めなくても、残りのコマで補う。画像を読めない見本があっても、番号は詰めない（PR #524 の ai-review の指摘）
  const files = JSON.parse(db().prepare("SELECT shots FROM game_refs WHERE id = ?").pluck().get(v) as string) as string[];
  for (const f of [files[1], files[2]]) fs.rmSync(path.join(dataDir("game-refs"), f), { force: true });
  assert.equal(gameRefImages([v])[0].images.length, 2);
  const gone = addRef({ subject: "z" });
  for (const f of JSON.parse(db().prepare("SELECT shots FROM game_refs WHERE id = ?").pluck().get(gone) as string) as string[]) fs.rmSync(path.join(dataDir("game-refs"), f), { force: true });
  assert.deepEqual(gameRefImages([gone, v]).map((x) => [x.id, x.no]), [[v, 2]]);
  assert.deepEqual(gameRefNotes([gone, v]).map((x) => x.no), [1, 2]);
  // 設計書の文は、画像を読まずに作る（画像が読めなくても、文は渡せる）
  assert.equal(gameRefNotes([v])[0].images.length, 0);
  assert.equal(gameRefNotes([v])[0].note, refs[0].note);
  const t = gameRefsDesignText(refs);
  assert.match(t, /<game_refs>\n- 見本1（Xで伸びた投稿）: 構図 正面 \/ 光と質感 柔らかい光/);
  assert.match(t, /見た目と動きの目標/);
  assert.match(t, /遊び方（ルール・操作・結果の形）も、見本と同じにしない/);
  assert.doesNotMatch(t, /外の作品の題名/);
  assert.equal(gameRefsDesignText([]), "");
});

test("見本と比べる: 項目ごとに -1・0・1 だけを読み、「はっきり下」の項目を、決めた文で直す所にする", () => {
  const scores = { texture: 3, response: 3, scenes: 2, climax: 2, world: 3, full: 3, quiet: 2 };
  const look = parseLook(JSON.stringify({ ...scores, hero: 3, cmp: { texture: -1, response: -1, scenes: 0, climax: 1, world: "下", full: 2 } }), 0, false, true)!;
  assert.deepEqual(look.cmp, { texture: -1, response: -1, scenes: 0, climax: 1, world: null, full: null, quiet: null });
  assert.deepEqual(lookGaps(look), [CMP_GAP.texture, CMP_GAP.response], "点が満点でも、見本より下なら直す");
  // 画面の使い方は、もとの決まりで直す文を出したときは重ねない
  const low = parseLook(JSON.stringify({ ...scores, full: 1, hero: 3, cmp: { full: -1 } }), 0, false, true)!;
  assert.equal(lookGaps(low).length, 1);
  assert.equal(parseLook(JSON.stringify({ ...scores, hero: 3 }), 0)?.cmp, undefined, "比べない回は cmp を付けない");
  // 作品の画面で見えなかった項目（null）は、比べた答えも使わない（PR #524 の ai-review の指摘）
  const unseen = parseLook(JSON.stringify({ ...scores, full: null, quiet: null, hero: 3, cmp: { full: -1, quiet: -1 } }), 0, false, true)!;
  assert.deepEqual([unseen.cmp!.full, unseen.cmp!.quiet], [null, null]);
  assert.deepEqual(lookGaps(unseen), []);
});

test("公開前の見た目の確かめ: 棚の見本があれば、話題作の1枚の代わりに見本と比べ、見本と比べて下の項目を残す", async () => {
  reset();
  const keep = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    const me = addProject("巻きすぎソフト", "ソフトクリームを巻く");
    db().prepare("INSERT INTO lp_versions (project_id, version, lp) VALUES (?, 1, '{}')").run(me);
    const shelf: PickedRef[] = [{ id: 7, no: 1, source: "viral", label: "Xで伸びた投稿", note: "光沢", tags: null, images: [{ type: "image/png", body: PNG }] }];
    let sent = { system: "", texts: "" };
    const call = (async (o: { system: string; content: { type: string; text?: string }[] }) => {
      sent = { system: o.system, texts: o.content.filter((c) => c.type === "text").map((c) => c.text).join("\n") };
      return JSON.stringify({ texture: 3, response: 3, scenes: 2, climax: 2, world: 3, full: 3, quiet: 2, hero: 3, cmp: { texture: 0, response: -1, scenes: 0, climax: 0, world: 0, full: 0, quiet: 0 } });
    }) as unknown as LookDeps["call"];
    let refsCalled = 0;
    const gaps = await checkLook(getProject(me)!, 1, { images: async () => [Buffer.from([0xff, 0xd8])], call, shelf: () => shelf, refs: async () => { refsCalled++; return { kind: "level", images: [] }; } });
    assert.deepEqual(gaps, [CMP_GAP.response]);
    assert.equal(refsCalled, 0, "話題作の1枚は取りに行かない");
    assert.match(sent.system, /cmp:/);
    assert.match(sent.texts, /ここから下は「見本」/);
    assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'look-check' ORDER BY id DESC").pluck().get(me) as string, /見本（#7）と7項目を比べて下: 動きの応え/);
  } finally {
    if (keep === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = keep;
  }
});
