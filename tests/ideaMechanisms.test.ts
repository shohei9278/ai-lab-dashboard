import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { IDEA_MECHANISMS, getProject, ideaUsesMechanism, isIdeaMechanism, toolGateNote, toolSendsNote } from "../src/lib/loop";
import { needsOf } from "../src/lib/needs";
import { saveApiApprovals, apiNeedsOf } from "../src/lib/toolApiApproval";

// アイデアの指示を、仕組みが使える今に合わせた（11/29。運営者が「漏れがないかよく確認して」と言った）
// 手で出すアイデア出しの「使う仕組み」

test("使う仕組み: その場で AI・みんなで共有する保存・外部の API の3つ。案が要るものに書いたかで見分ける", () => {
  assert.deepEqual(Object.keys(IDEA_MECHANISMS), ["ai", "store", "api"]);
  for (const v of ["ai", "store", "api"]) assert.equal(isIdeaMechanism(v), true);
  for (const v of ["asset", "other", "", "constructor", null, 1]) assert.equal(isIdeaMechanism(v), false, String(v));
  assert.equal(ideaUsesMechanism({ needs: [{ kind: "ai", what: "一言返す", why: "見せたくなる" }] }, "ai"), true);
  assert.equal(ideaUsesMechanism({ needs: [{ kind: "ai", what: "一言返す", why: "" }] }, "store"), false);
  assert.equal(ideaUsesMechanism({ needs: undefined }, "ai"), false);
  assert.equal(ideaUsesMechanism({ needs: [{ kind: "ai", what: "" }] } as never, "ai"), false); // 中身のない要るものは数えない
});

test("ツールのチェック: 人が許した窓口だけ、使っても問題にしないと伝える", () => {
  const add = (needs: unknown[], done: number) => Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, needs, needs_done) VALUES ('t', 't', 'p', 's', 'h', 'r', 'idea', 'claude', 'tool', 1, ?, ?)").run(JSON.stringify(needsOf(needs)), done).lastInsertRowid);
  assert.equal(toolGateNote(getProject(add([{ kind: "ai", what: "a", why: "" }], 0))!), "");
  assert.match(toolGateNote(getProject(add([{ kind: "ai", what: "a", why: "" }, { kind: "store", what: "b", why: "" }], 1))!), /window\.labAi\.ask.*window\.labShared/);
  const spec = { name: "weather", purpose: "天気", provider: "Open-Meteo", docs_url: "https://open-meteo.com/en/docs", url: "https://api.open-meteo.com/v1/forecast", params: [], fixed: {}, key: null, sends: "なし", returns: [{ path: "a", type: "string" }], daily_max: 10, price_jpy: 0, cache_sec: 0 };
  const id = add([{ kind: "api", what: "天気", why: "", api: spec }], 1);
  assert.equal(toolGateNote(getProject(id)!), ""); // 承認していない
  saveApiApprovals(id, [{ spec: apiNeedsOf(getProject(id)!)[0].spec!, keyId: null, rev: 1 }]);
  assert.match(toolGateNote(getProject(id)!), /window\.labApi\.call（人が承認した外部の API: weather）/);
  // 紹介ページ・設計書に渡す、送るもの（許した仕組みだけ）
  assert.match(toolSendsNote(getProject(id)!), /外部の API: Open-Meteoに「なし」を送る（天気）/);
  assert.equal(toolSendsNote(getProject(add([{ kind: "ai", what: "a", why: "" }], 0))!), "");
  assert.match(toolSendsNote(getProject(add([{ kind: "ai", what: "a", why: "" }], 1))!), /訪問者が入れた文を、答えを作るために AI に送る/);
});

test("AI への指示に、仕組みが使えない・まだない前提の古い書き方が残っていない", () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const stale: [string, RegExp][] = [
    ["src/lib/loop.ts", /今は使えない|今はまだない仕組み|仕組みがなくても作れる案には needs を書かない|外部の通信なしで本当に作れる|外部のAPIやサーバー、ログイン|1ページで完結する動くツール|外部のファイル・画像・API・CDN は使わない/],
    ["src/lib/weekly.ts", /後回しにしている/],
    ["src/lib/wants.ts", /まだ作っていない（運営者が後回しにした）/],
    ["src/lib/apiWishes.ts", /今は通信を止めたまま/],
    ["src/components/ApiWishes.tsx", /今は外への通信を止めたまま/],
  ];
  for (const [p, re] of stale) assert.doesNotMatch(read(p), re, p);
  // 仕組みは「人が許せば使える」と書き、効くときは needs に書くよう後押しする
  const loop = read("src/lib/loop.ts");
  assert.match(loop, /案の needs に書いて人が許したときだけ使える/);
  assert.match(loop, /遠慮せずに needs に書く/);
  assert.match(loop, /needs に書いた仕組みは使える前提で見る/);
});
