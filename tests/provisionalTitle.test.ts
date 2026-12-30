import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { dropProvisionalTitle, getProject } from "../src/lib/loop";
import { bandTitle } from "../src/lib/playVideo";
import { hasProvisional, stripProvisional } from "../src/lib/provisionalTitle";

// 名前の「（仮）」（12/30 に運営者が決めた。運営者の企画から作った #128・#129・#130 の名前に付いたまま、動画の帯や公開サイトに出ていた）

test("（仮）を外す: 全角・半角・前後の空白。外すと空になるなら元のまま", () => {
  assert.equal(stripProvisional("ボロボロスマホ大掃除（仮）"), "ボロボロスマホ大掃除");
  assert.equal(stripProvisional("パリィ五人抜き (仮)"), "パリィ五人抜き");
  assert.equal(stripProvisional("一発（ 仮 ）消しゴム落とし"), "一発消しゴム落とし");
  assert.equal(stripProvisional("仮面ライダー風の遊び"), "仮面ライダー風の遊び");
  assert.equal(stripProvisional("（仮）"), "（仮）");
  assert.equal(hasProvisional("初日の出 ― 町"), false);
  assert.equal(hasProvisional("大掃除（仮）"), true);
  // 印がない名前は、前後の空白も変えない。印だけの名前も、印があるとみなす（PR の手元のレビューの指摘）
  assert.equal(stripProvisional("　大掃除 "), "　大掃除 ");
  assert.equal(hasProvisional(" 大掃除 "), false);
  assert.equal(hasProvisional("（仮）"), true);
  assert.equal(hasProvisional("（仮）"), true, "続けて呼んでも同じ");
});

test("版を入れたら名前の（仮）を外して経過に残し、外に出す所（動画の帯・公開サイト）でも外す", () => {
  const id = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('ボロボロスマホ大掃除（仮）', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')").run().lastInsertRowid);
  dropProvisionalTitle(id);
  assert.equal(getProject(id)!.title, "ボロボロスマホ大掃除");
  const ev = db().prepare("SELECT message FROM events WHERE project_id = ? AND kind = 'title-provisional'").pluck().all(id) as string[];
  assert.deepEqual(ev, ["作り始めたので、名前の「（仮）」を外しました（前: ボロボロスマホ大掃除（仮））"]);
  // 2回目は何もしない
  dropProvisionalTitle(id);
  assert.equal((db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'title-provisional'").pluck().get(id) as number), 1);
  // 印がない名前は、版を入れても変えず、経過にも残さない
  const plain = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('　大掃除 ', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')").run().lastInsertRowid);
  dropProvisionalTitle(plain);
  assert.equal(getProject(plain)!.title, "　大掃除 ");
  assert.equal((db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'title-provisional'").pluck().get(plain) as number), 0);
  assert.equal(bandTitle("パリィ五人抜き（仮）"), "パリィ五人抜き");
  assert.equal(bandTitle("初日の出、うちの町は何番目？ ― 全国1900の町"), "初日の出、うちの町は何番目？");
  // 版を入れる2か所（ツールの版・LP の版）で、版と同じトランザクションの中で呼ぶ
  const loop = readFileSync(new URL("../src/lib/loop.ts", import.meta.url), "utf8");
  assert.equal(loop.match(/\.run\([^\n]*\);\n\s+dropProvisionalTitle\((p\.id|projectId)\);/g)?.length, 2);
  const pub = readFileSync(new URL("../src/lib/publish.ts", import.meta.url), "utf8");
  assert.match(pub, /title: stripProvisional\(p\.title\),/);
});
