import "./setup";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { IDEA_MECHANISMS, askedIdeaFits, askedIdeaFitsBeforeAlign, getProject, ideaUsesMechanism, isIdeaMechanism, sendsNothing, toolGateNote, toolSendsNote, type Idea } from "../src/lib/loop";
import { IDEA_MECHANISMS as SHARED, alignIdeaAims } from "../src/lib/aims";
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

test("使う仕組みを頼んだときは、ねらいごとの件数で切る前に、頼みに沿わない案を外す（PR #255 の ai-review の指摘）", () => {
  const idea = (title: string, needs: unknown[]) => ({ aim: "spread", kind: "tool", title, deep: "作り込む", needs }) as unknown as Idea;
  // 沿わない案が先、沿う案があと。ねらい（広がる）の枠は1件
  const raw = [idea("使わない案", []), idea("AI を使う案", [{ kind: "ai", what: "一言返す", why: "見せたくなる" }])];
  const naive = alignIdeaAims(raw, ["spread"]).ideas.filter((x) => askedIdeaFits(x as Idea, true, "ai"));
  assert.equal(naive.length, 0); // 前の順番では、1件も残らなかった
  const fixed = alignIdeaAims(raw.filter((x) => askedIdeaFitsBeforeAlign(x, true, "ai")), ["spread"]).ideas.filter((x) => askedIdeaFits(x as Idea, true, "ai"));
  assert.deepEqual(fixed.map((x) => x.title), ["AI を使う案"]);
  // 形を書き間違えた案（広がるのに lp）も、ねらいに合わせて tool に直ってから見るので、落とさない（PR #255 の ai-review の指摘）
  const wrongKind = { ...idea("形を書き間違えた案", [{ kind: "ai", what: "一言返す", why: "" }]), kind: "lp" } as Idea;
  assert.equal(askedIdeaFits(wrongKind, true, "ai"), false); // 直す前に見ると落ちる
  const kept = alignIdeaAims([wrongKind].filter((x) => askedIdeaFitsBeforeAlign(x, true, "ai")), ["spread"]).ideas.filter((x) => askedIdeaFits(x as Idea, true, "ai"));
  assert.deepEqual(kept.map((x) => [x.title, x.kind]), [["形を書き間違えた案", "tool"]]);
  assert.equal(askedIdeaFits(idea("x", []), false), true);
  assert.equal(askedIdeaFits({ ...idea("x", []), deep: undefined } as Idea, true), false);
});

test("使う仕組みの名前は、画面とサーバーで同じところ（aims.ts）を使う（PR #255 の ai-review の指摘）", () => {
  assert.equal(IDEA_MECHANISMS, SHARED);
  const form = fs.readFileSync(new URL("../src/components/IdeaForm.tsx", import.meta.url), "utf8");
  assert.match(form, /IDEA_MECHANISMS as MECHANISM_LABEL, IDEA_MECHANISM_KEYS/);
  assert.doesNotMatch(form, /const MECHANISM_LABEL\s*=/);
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
  // 送る情報が「なし」なら、問い合わせるだけで入力は送らない、と書き分ける（PR #255 の ai-review の指摘）
  assert.match(toolSendsNote(getProject(id)!), /外部の API: Open-Meteoに問い合わせる（訪問者の入力は送らない）（天気）/);
  assert.doesNotMatch(toolSendsNote(getProject(id)!), /「なし」を送る/);
  for (const v of ["なし", "無し", "送らない", " なし "]) assert.equal(sendsNothing(v), true, v);
  for (const v of ["訪問者が選んだ街の緯度", "なしではない入力", "入力した単語", "なし。ただし、訪問者が選んだ地域コードは送る", "なし（地域コードは送る）"]) assert.equal(sendsNothing(v), false, v);
  for (const v of ["なし。", "特になし"]) assert.equal(sendsNothing(v), true, v);
  assert.equal(toolSendsNote(getProject(add([{ kind: "ai", what: "a", why: "" }], 0))!), "");
  assert.match(toolSendsNote(getProject(add([{ kind: "ai", what: "a", why: "" }], 1))!), /訪問者が入れた文を、答えを作るために AI に送る/);
  // 共有の保存は、そのツールが実際に使う数だけを書かせる（投票だけのツールに「スコアを保存する」と書かない。PR #255 の ai-review の指摘）
  const store = toolSendsNote(getProject(add([{ kind: "store", what: "投票", why: "" }], 1))!);
  assert.match(store, /ツールが実際に使うものだけ/);
  assert.doesNotMatch(store, /選んだ番号とスコアの数を、ほかの訪問者と共有するために保存する/);
});

test("AI への指示に、仕組みが使えない・まだない前提の古い書き方が残っていない", () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const stale: [string, RegExp][] = [
    ["src/lib/loop.ts", /は、まだない仕組み（|今は使えない|今はまだない仕組み|仕組みがなくても作れる案には needs を書かない|外部の通信なしで本当に作れる|外部のAPIやサーバー、ログイン|1ページで完結する動くツール|外部のファイル・画像・API・CDN は使わない/],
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
  // 共有の保存を使う案には、一時的な保持を求めない（PR #255 の ai-review の指摘）
  assert.match(loop, /needs に store を書く案は、ほかの訪問者と何を共有・保存するか/);
  // 採点は「本当に作れるか」で見ない（実験枠を枠なしにする第2段で、今ある仕組みで作れるかでは減点しないに変えた。docs/design-idea-free.md）
  assert.match(loop, /今ある仕組みで作れるかでは減点しない/);
});
