import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dataDir, db } from "../src/lib/db";
import { fillGameRefLook, gameRefNotes, gameRefsFor, parseGameRefTagging, pickGameRefIds, processGameRefQueue, refLookLabel } from "../src/lib/gameRefs";
import { getProject } from "../src/lib/loop";

// ゲームの見本に、表現（3D・2D・写真 など）と作風（リアル・デフォルメ など）を記録し、見本選びと見た目の確かめに使う（12/27 に運営者が決めた）

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["game_refs", "events", "approvals", "lp_versions", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const addProject = (moment?: unknown) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, fun_place, lp, lp_version, moment) VALUES ('巻きすぎソフト', 't', 'p', 'ソフトクリームを高く巻く', 'h', 'r', 'lp', 'claude', 'tool', 'spread', 'look', '{}', 1, ?)").run(moment ? JSON.stringify(moment) : null).lastInsertRowid);
const addRef = (o: { subject: string; medium?: string | null; style?: string | null; source?: string }) => {
  const tags: Record<string, unknown> = { fun: "look", subject: o.subject, camera: "", light: "", color: "", text: "", effect: "" };
  if (o.medium !== undefined) tags.medium = o.medium;
  if (o.style !== undefined) tags.style = o.style;
  const id = Number(db().prepare("INSERT INTO game_refs (source, url, title, status, tags, note, scores) VALUES (?, ?, 't', 'ok', ?, 'n', '{}')")
    .run(o.source ?? "viral", `https://x.com/i/status/${Math.floor(Math.random() * 1e12)}`, JSON.stringify(tags)).lastInsertRowid);
  const files = [0, 1].map((i) => `g-${id}-${i}.png`);
  for (const f of files) fs.writeFileSync(path.join(dataDir("game-refs"), f), PNG);
  db().prepare("UPDATE game_refs SET shots = ? WHERE id = ?").run(JSON.stringify(files), id);
  return id;
};
const tagsOf = (id: number) => JSON.parse(db().prepare("SELECT tags FROM game_refs WHERE id = ?").pluck().get(id) as string) as Record<string, unknown>;

test("見本の表現と作風: タグ付けの答えから読み、決めた値でなければ null。名前は「3D（立体）・リアル」", () => {
  const t = parseGameRefTagging({ title: "t", fun: "look", subject: "s", note: "良い", medium: "3d", style: "real", scores: {} })!;
  assert.equal(t.tags.medium, "3d");
  assert.equal(t.tags.style, "real");
  const u = parseGameRefTagging({ title: "t", fun: "look", subject: "s", note: "良い", medium: "油絵", scores: {} })!;
  assert.equal(u.tags.medium, null);
  assert.equal(u.tags.style, null);
  assert.equal(refLookLabel({ medium: "3d", style: "real" }), "3D（立体）・リアル");
  assert.equal(refLookLabel({ medium: null, style: "deformed" }), "表現は不明・デフォルメ");
  assert.equal(refLookLabel({ medium: null, style: null }), "");
});

test("見本の表現と作風: 前に入った見本には、見回りで付け足す（ほかのタグは変えない）。付けられなければ3回で不明の印を付ける", async () => {
  reset();
  const a = addRef({ subject: "料理" });
  const b = addRef({ subject: "野球" });
  const done = addRef({ subject: "動物", medium: "2d", style: "deformed" });
  let calls = 0;
  await processGameRefQueue({ look: async () => { calls++; return { medium: "3d", style: "real" }; } });
  assert.equal(calls, 2);
  assert.deepEqual([tagsOf(a).medium, tagsOf(a).style, tagsOf(a).subject], ["3d", "real", "料理"]);
  assert.equal(tagsOf(b).medium, "3d");
  assert.equal(tagsOf(done).medium, "2d");
  // もう付けた見本は選ばない
  await processGameRefQueue({ look: async () => { calls++; return { medium: "photo", style: "real" }; } });
  assert.equal(calls, 2);
  // 付けられない見本は、3回で「分からない」（null）にして、もう選ばない
  const c = addRef({ subject: "花" });
  for (let i = 0; i < 3; i++) await processGameRefQueue({ look: async () => { throw new Error("落ちた"); } });
  assert.ok("medium" in tagsOf(c));
  assert.equal(tagsOf(c).medium, null);
  // 1件だけ付け直す関数も、付け足しの対象のときだけ書く
  await fillGameRefLook({ id: a, shots: JSON.stringify([`g-${a}-0.png`]) }, { look: async () => ({ medium: "pixel", style: "minimal" }) });
  assert.equal(tagsOf(a).medium, "3d");
});

test("見本の選び方: 設計書で決めた見た目の方向があれば、同じ作風・表現の見本を先に選ぶ。名前にも表現と作風を添える", () => {
  reset();
  const me = addProject();
  const near2d = addRef({ subject: "ソフトクリーム", medium: "2d", style: "deformed" });
  const far3d = addRef({ subject: "野球", medium: "3d", style: "real" });
  const far3d2 = addRef({ subject: "動物", medium: "3d", style: "real" });
  // 方向がなければ、今までどおり題材が近い順
  assert.equal(pickGameRefIds(getProject(me)!)[0], near2d);
  // 方向があれば、同じ作風の見本が先
  assert.deepEqual(pickGameRefIds(getProject(me)!, 2, { medium: "3d", style: "real" }).sort(), [far3d, far3d2].sort());
  assert.match(gameRefNotes([far3d])[0].label, /Xで伸びた投稿・3D（立体）・リアル/);
});

test("見本の記録: 設計書を書いたあとで見た目の方向が決まり、選んだ見本に同じ作風のものがなければ、選び直す（同じ作風の見本が棚になければ、そのまま）", () => {
  reset();
  const near2d = addRef({ subject: "ソフトクリーム", medium: "2d", style: "deformed" });
  const near2db = addRef({ subject: "ソフトクリームの店", medium: "2d", style: "deformed" });
  const me = addProject();
  assert.deepEqual(gameRefsFor(getProject(me)!).sort(), [near2d, near2db].sort());
  // 方向が「3D・リアル」に決まったが、棚に同じ作風の見本がない: そのまま
  db().prepare("UPDATE projects SET moment = ? WHERE id = ?").run(JSON.stringify({ what: "w", real: [], checks: [], look: { medium: "3d", style: "real", why: "y" } }), me);
  assert.deepEqual(gameRefsFor(getProject(me)!).sort(), [near2d, near2db].sort());
  // 同じ作風の見本が棚に入った: 選び直す
  const r3d = addRef({ subject: "野球", medium: "3d", style: "real" });
  const ids = gameRefsFor(getProject(me)!);
  assert.ok(ids.includes(r3d));
  assert.match(db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'game-refs' ORDER BY id DESC LIMIT 1").pluck().get(me) as string, /見た目の方向（3D（立体）・リアル）に合わせて、見た目の見本を選び直しました/);
  // もう同じ作風の見本があるので、次は選び直さない
  assert.deepEqual(gameRefsFor(getProject(me)!), ids);
  // 見せた回数は、新しく選んだ見本にだけ足す（残った見本は1回のまま）
  const used = (id: number) => db().prepare("SELECT used FROM game_refs WHERE id = ?").pluck().get(id) as number;
  assert.equal(used(r3d), 1);
  for (const id of ids.filter((x) => x !== r3d)) assert.equal(used(id), 1);
  // 呼ぶ側が、設計書を保存する前の古い行を渡しても、表の方向で決める
  const me2 = addProject();
  gameRefsFor({ id: me2, title: "巻きすぎソフト", solution: "ソフトクリームを高く巻く", fun_place: "look" });
  db().prepare("UPDATE projects SET moment = ? WHERE id = ?").run(JSON.stringify({ what: "w", real: [], checks: [], look: { medium: "3d", style: "real", why: "y" } }), me2);
  assert.ok(gameRefsFor({ id: me2, title: "巻きすぎソフト", solution: "ソフトクリームを高く巻く", fun_place: "look" }).includes(r3d));
});
