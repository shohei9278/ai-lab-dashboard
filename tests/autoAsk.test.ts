import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db, getSettings, saveSettings } from "../src/lib/db";
import { addReviewFindings, GROWTH_SCENE, REVIEW_SCENE } from "../src/lib/codeReview";
import { ASK_EVERY_MS, autoAskStatus, DAILY_MAX, HUMAN_PR_MAX, maybeAutoAsk, nextAutoAsk } from "../src/lib/autoAsk";
import { HUMAN_MARK } from "../scripts/auto-merge-rules";
import { startAiFix, syncAiFixPrs } from "../src/lib/aiFix";
import { scoringExisting } from "../src/lib/weekly";

// コードの見直しの攻めの提案と、見直しの提案の自動の依頼（運営者が決めた。人の出番を減らす4つ目）

const FIRE = "https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEF/fire";
const clear = () => db().prepare("DELETE FROM plan_requests").run();
const old = (id: number) => db().prepare("UPDATE plan_requests SET created_at = datetime('now', '-2 days') WHERE id = ?").run(id);
// 似た提案はまとめて入れない仕組みがあるので、題ごとに中身をはっきり変える
const TEXT: Record<string, [string, string]> = {
  届く先を増やす: ["lp-site の一覧に、ジャンルごとのまとめページを足して検索から来られるようにする", "訪問の9割がSNSからで、検索からの入口がない"],
  シェアの導線を足す: ["ツールの結果の画面に、結果の画像つきで X に送れるボタンを足す", "結果を出した人のシェアが0件のまま"],
  通知を足す: ["週のまとめを Discord に送る", "運営者が週の動きを見落とす"],
  x: ["何かを変える", "何かを読んだ"],
  守りの直し: ["src/lib/publish.ts の取り込みの失敗を記録する", "catch で捨てている"],
  攻めの機能: ["公開サイトに、新着のツールを知らせる RSS を足す", "再訪の入口がない"],
  守りA: ["src/lib/funnel.ts の集計を日本時間にそろえる", "UTC で切っている"],
  攻めA: ["遊んだ結果を友だちと比べるランキングを足す", "また来る理由が弱い"],
  守りB: ["src/lib/weekly.ts のテストを足す", "採点の並びにテストがない"],
  守りC: ["src/lib/sns.ts の投稿の失敗を Discord に知らせる", "投稿の失敗に気づけない"],
};
const fix = (t: string) => ({ title: t, how: TEXT[t][0], why: TEXT[t][1] });
const grow = (t: string) => ({ ...fix(t), kind: "growth" });

test("攻めの提案: kind=growth は「攻め」として入り、1回に2件まで。知らない kind は入れない", () => {
  clear();
  const r = addReviewFindings([grow("届く先を増やす"), grow("シェアの導線を足す"), grow("通知を足す"), { ...fix("x"), kind: "other" }]);
  assert.equal(r.added.length, 2);
  assert.match(r.skipped.join("\n"), /攻めの2件を超えた/);
  assert.match(r.skipped.join("\n"), /kind は fix/);
  const scenes = (db().prepare("SELECT scene FROM plan_requests ORDER BY id").all() as { scene: string }[]).map((x) => x.scene);
  assert.deepEqual(scenes, [GROWTH_SCENE, GROWTH_SCENE]);
});

test("見直しの数（11/27 に運営者が毎日・1回4件にした）: 1回に4件まで。前の日の回（20時間より前）の分は数えない", () => {
  clear();
  const r = addReviewFindings([fix("守りA"), fix("守りC"), grow("届く先を増やす"), grow("シェアの導線を足す")]);
  assert.equal(r.added.length, 4);
  // 1回に5件以上送っても、5件目からは読まない
  assert.match(addReviewFindings([fix("x"), fix("x"), fix("x"), fix("x"), fix("x")]).skipped.join("\n"), /4件を超えた分（1件）は読んでいない/);
  // 同じ日のうちにもう一度入れようとしても、入らない
  const again = addReviewFindings([grow("通知を足す")]);
  assert.equal(again.added.length, 0);
  assert.match(again.skipped.join("\n"), /1回の見直しで入れられる/);
  // 前の日の回（起動が数分早くずれて、24時間たっていない）の分は数えない
  db().prepare("UPDATE plan_requests SET created_at = datetime('now', '-23 hours', '-50 minutes')").run();
  assert.equal(addReviewFindings([grow("通知を足す")]).added.length, 1);
});

test("攻めの提案: 定例会議で3社が採点する（守りは採点しない）", () => {
  clear();
  const [f] = addReviewFindings([fix("守りの直し")]).added;
  const [g] = addReviewFindings([grow("攻めの機能")]).added;
  const ids = scoringExisting().map((r) => r.id);
  assert.ok(ids.includes(g));
  assert.ok(!ids.includes(f));
});

test("自動の依頼: 守りは1日たってから、攻めは5点以上（7点以上が先）。一度に1件で、進んでいる間は次を頼まない。守りが先", () => {
  clear();
  const [f] = addReviewFindings([fix("守りA")]).added;
  const [g] = addReviewFindings([grow("攻めA")]).added;
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  // 守りは、入ったばかりは頼まない（運営者が見送れるように）。攻めは点がまだない
  assert.equal(nextAutoAsk(), null);
  old(f);
  assert.equal(nextAutoAsk()?.row.id, f);
  // 守りを頼んで PR が開いている間は、攻めも頼まない。提案を見送っても、PR が開いていれば数える
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now'), ai_fix_note = '自動: x', ai_fix_pr = 1, ai_fix_pr_state = 'open', status = 'declined' WHERE id = ?").run(f);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (NULL, 'system', 'auto-ask-fix', '提案箱の「攻めの提案を見直す」を、自動で頼みました')").run();
  assert.equal(nextAutoAsk(), null);
  // PR がマージされたら、次は攻め（攻めは入ってからの待ちなし）。5点未満は頼まない。5〜7点は、7点以上がなければ頼む（運営者が決めた）
  db().prepare("UPDATE plan_requests SET ai_fix_pr_state = 'merged', status = 'done' WHERE id = ?").run(f);
  db().prepare("UPDATE plan_requests SET score = 4.5 WHERE id = ?").run(g);
  assert.equal(nextAutoAsk(), null);
  db().prepare("UPDATE plan_requests SET score = 6.5 WHERE id = ?").run(g);
  assert.deepEqual([nextAutoAsk()?.row.id, nextAutoAsk()?.why], [g, "自動: コードの見直しの攻めの提案で、定例会議の採点で6.5点（7点未満。7点以上の提案がなくなったので頼む）"]);
  db().prepare("UPDATE plan_requests SET score = 7.4 WHERE id = ?").run(g);
  assert.deepEqual([nextAutoAsk()?.row.id, nextAutoAsk()?.why], [g, "自動: コードの見直しの攻めの提案で、定例会議の採点で7.4点"]);
  // 種類ごとの上限はない。前の PR が終わっていれば、守りを攻めより先に頼む
  const [f2] = addReviewFindings([fix("守りB")]).added;
  old(f2);
  assert.equal(nextAutoAsk()?.row.id, f2);
  assert.ok(REVIEW_SCENE);
});

test("自動の依頼: 設定でオフ・緊急停止・ルーティンがつながっていないときは頼まない。頼んだら記録する", async () => {
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const [f] = addReviewFindings([fix("守りC")]).added;
  old(f);
  process.env.CLAUDE_ROUTINE_FIRE_URL = FIRE;
  process.env.CLAUDE_ROUTINE_TOKEN = "t";
  const calls: string[] = [];
  const ok = async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_x" }), { status: 200 });
  };
  const keep = getSettings();
  // PR の状態の読み直しに失敗している間は頼まない。成功したら頼める
  db().prepare("INSERT INTO plan_requests (title, target, source, status, ai_fix_at) VALUES ('前に頼んだ改善', 'system', 'meeting', 'open', datetime('now', '-2 days'))").run();
  const down = async () => new Response("", { status: 503 });
  await assert.rejects(syncAiFixPrs(down, true));
  assert.equal(await maybeAutoAsk(ok, true), false);
  await syncAiFixPrs(async () => new Response("[]", { status: 200 }), true);
  saveSettings({ autoAskReview: false });
  assert.equal(await maybeAutoAsk(ok, true), false);
  saveSettings({ autoAskReview: true, killSwitch: true });
  assert.equal(await maybeAutoAsk(ok, true), false);
  saveSettings({ killSwitch: false });
  assert.equal(await maybeAutoAsk(ok, true), true);
  assert.equal(calls.length, 1);
  const r = db().prepare("SELECT ai_fix_note, ai_fix_url FROM plan_requests WHERE id = ?").get(f) as { ai_fix_note: string; ai_fix_url: string };
  assert.match(r.ai_fix_note, /^自動: /);
  assert.equal(r.ai_fix_url, "https://claude.ai/code/session_x");
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'auto-ask-fix'").get() as { n: number }).n, 1);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'auto-ask-growth'").get() as { n: number }).n, 0);
  saveSettings({ autoAskReview: keep.autoAskReview, killSwitch: keep.killSwitch });
  delete process.env.CLAUDE_ROUTINE_TOKEN;
});

test("自動の依頼: 見回りは15分に1回。頼める提案があり、頼んでいる途中のものがなくても、前に見てから15分たつまでは force なしでは頼まない（PR #200 の ai-review の指摘）", async () => {
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const [f] = addReviewFindings([fix("守りA")]).added;
  old(f);
  process.env.CLAUDE_ROUTINE_FIRE_URL = FIRE;
  process.env.CLAUDE_ROUTINE_TOKEN = "t";
  await syncAiFixPrs(async () => new Response("[]", { status: 200 }), true);
  const keep = getSettings();
  saveSettings({ autoAskReview: true, killSwitch: false });
  const calls: string[] = [];
  const ok = async (_url: string, init: RequestInit) => {
    calls.push(String(init.body));
    return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_y" }), { status: 200 });
  };
  assert.equal(ASK_EVERY_MS, 15 * 60_000);
  const g = globalThis as unknown as { __aiLabAutoAskAt?: number };
  // 時計を止めて、14分では頼まず、15分ちょうどで頼むことを見る
  const now = Date.now();
  const realNow = Date.now;
  Date.now = () => now;
  try {
    g.__aiLabAutoAskAt = now - 14 * 60_000;
    assert.equal(await maybeAutoAsk(ok), false);
    assert.equal(calls.length, 0);
    g.__aiLabAutoAskAt = now - 15 * 60_000;
    assert.equal(await maybeAutoAsk(ok), true);
  } finally {
    Date.now = realNow;
  }
  assert.equal(calls.length, 1);
  saveSettings({ autoAskReview: keep.autoAskReview, killSwitch: keep.killSwitch });
  delete process.env.CLAUDE_ROUTINE_TOKEN;
});

test("自動の依頼: 見送った提案でも、PR が開いている間は次を頼まず（日がたっても）、PR の状態は読み直す", async () => {
  clear();
  const [f] = addReviewFindings([fix("守りA")]).added;
  const [f2] = addReviewFindings([fix("守りB")]).added;
  old(f2);
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  // 40日前に頼み、PR が開いたまま、提案は見送った
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now', '-40 days'), ai_fix_pr = 3, ai_fix_pr_state = 'open', status = 'declined' WHERE id = ?").run(f);
  assert.equal(nextAutoAsk(), null);
  // GitHub で閉じられたら、それを読み直して、次を頼めるようになる（返事は見送りのまま）
  const gh = async (url: string) => {
    const head = decodeURIComponent(new URL(url).searchParams.get("head") ?? "");
    return new Response(JSON.stringify(head.endsWith(`proposal-${f}`) ? [{ number: 3, state: "closed", merged_at: null }] : []), { status: 200 });
  };
  await syncAiFixPrs(gh, true);
  const r = db().prepare("SELECT status, ai_fix_pr_state FROM plan_requests WHERE id = ?").get(f) as { status: string; ai_fix_pr_state: string };
  assert.deepEqual(r, { status: "declined", ai_fix_pr_state: "closed" });
  assert.equal(nextAutoAsk()?.row.id, f2);
});

test("自動の依頼: 自動マージが人に回した PR だけが開いていれば次を頼み、人に回ったまま2件開いていれば頼まない（提案箱 #301）", async () => {
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  // 前に頼んで PR が開いている2件（直接入れる。見直しの提案は1回に入れられる数が決まっているため）
  const asked = db().prepare("INSERT INTO plan_requests (title, target, source, status, ai_fix_at, ai_fix_pr, ai_fix_pr_state) VALUES (?, 'system', 'meeting', 'open', datetime('now', ?), ?, 'open')");
  const a = Number(asked.run("人に回った改善", "-6 days", 519).lastInsertRowid);
  const b = Number(asked.run("進めている改善", "-2 days", 520).lastInsertRowid);
  const [next] = addReviewFindings([fix("守りC")]).added;
  old(next);
  const handed = new Date(Date.now() - 6 * 86_400_000 + 3_600_000).toISOString();
  const human = { user: { login: "github-actions[bot]" }, body: `🙋 自動ではマージしません: プロンプトを変えている。人が見て判断してください。\n\n${HUMAN_MARK}`, created_at: handed };
  // 印を書けるのは見回り（github-actions[bot]）だけ。ほかの人が書いた印は数えない
  const fake = { user: { login: "someone" }, body: HUMAN_MARK, created_at: handed };
  // 印より前に、時刻の外れた印があっても、あとの印から確かめる（PR #590 のレビューの指摘）
  const early = { ...human, created_at: new Date(Date.parse(handed) - 3 * 86_400_000).toISOString() };
  let commentsB: unknown[] = [fake];
  // 印を書いた時刻に動いていた、main の自動マージの実行と、そのログ（PR #590 のレビューの指摘）
  const legit = { id: 77, event: "workflow_run", head_branch: "claude/proposal-9", path: ".github/workflows/auto-merge.yml", status: "completed", run_started_at: new Date(Date.parse(handed) - 60_000).toISOString(), updated_at: new Date(Date.parse(handed) + 60_000).toISOString() };
  let runs: unknown[] = [legit];
  const stamp = (d: string) => `${d.slice(0, 19)}.1234567Z`;
  const logOf = (...prs: number[]) => [`\uFEFF${stamp(handed)} ##[group]Run npx tsx scripts/auto-merge.ts`, ...prs.map((p) => `${stamp(handed)} #${p}: human（プロンプトを変えている）`), `${stamp(handed)} #600: wait（人に回したまま）`].join("\n");
  let log = logOf(519, 520);
  let logStatus = 200;
  const urls: string[] = [];
  const gh = async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/actions/workflows/auto-merge.yml/runs")) return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
    if (u.pathname.endsWith("/actions/runs/77/jobs")) return new Response(JSON.stringify({ jobs: [{ id: 5 }] }), { status: 200 });
    if (u.pathname.endsWith("/actions/jobs/5/logs")) return new Response(log, { status: logStatus });
    if (u.pathname.endsWith("/issues/519/comments")) return new Response(JSON.stringify([{ user: { login: "github-actions[bot]" }, body: "レビュー" }, human]), { status: 200 });
    if (u.pathname.endsWith("/issues/520/comments")) return new Response(JSON.stringify(commentsB), { status: 200 });
    const head = decodeURIComponent(u.searchParams.get("head") ?? "");
    return new Response(JSON.stringify(head.endsWith(`proposal-${a}`) ? [{ number: 519, state: "open", merged_at: null }] : head.endsWith(`proposal-${b}`) ? [{ number: 520, state: "open", merged_at: null }] : []), { status: 200 });
  };
  // 確かめた PR は、確かめ直さないので、確かめ直させるときは消す
  const reset = () => db().prepare("UPDATE plan_requests SET ai_fix_human = NULL WHERE id IN (?, ?)").run(a, b);
  await syncAiFixPrs(gh, true);
  // #520 は人に回っていない（進めている）ので、まだ頼まない
  assert.equal(nextAutoAsk(), null);
  assert.equal(autoAskStatus().busy?.pr, 520);
  // #520 が閉じたら、人に回った #519 だけが開いているので、次を頼む
  const ghClosed = async (url: string) => {
    const u = new URL(url);
    if (decodeURIComponent(u.searchParams.get("head") ?? "").endsWith(`proposal-${b}`)) return new Response(JSON.stringify([{ number: 520, state: "closed", merged_at: null }]), { status: 200 });
    return gh(url);
  };
  await syncAiFixPrs(ghClosed, true);
  assert.equal(nextAutoAsk()?.row.id, next);
  const st = autoAskStatus();
  assert.equal(st.busy, null);
  assert.equal(st.humanMax, HUMAN_PR_MAX);
  assert.deepEqual(st.human.map((h) => [h.id, h.pr, h.days]), [[a, 519, 5]]);
  // 人に回ったまま開いている PR が2件になったら、頼まない
  assert.equal(HUMAN_PR_MAX, 2);
  commentsB = [early, human];
  await syncAiFixPrs(gh, true);
  assert.equal(nextAutoAsk(), null);
  assert.deepEqual(autoAskStatus().human.map((h) => h.pr), [519, 520]);
  // 一度確かめた PR は、次の読み直しでログを読み直さない
  urls.length = 0;
  await syncAiFixPrs(gh, true);
  assert.ok(!urls.some((x) => x.includes("/actions/")));
  assert.deepEqual(autoAskStatus().human.map((h) => h.pr), [519, 520]);
  // 印があっても、その時刻の main の自動マージのログに、その PR を人に回した行がなければ信じない（PR の中の workflow が書いた印。PR #590 のレビューの指摘）
  // 別の PR を人に回した行・時刻の外れた実行・PR が書き換えて動かした実行（pull_request・ほかのブランチを指した workflow_dispatch）・別の workflow・ログが消えたとき
  const cases: [unknown[], string, number][] = [
    [[legit], logOf(), 200],
    [[legit], logOf(5190, 5200), 200],
    [[], logOf(519, 520), 200],
    [[{ ...legit, event: "pull_request" }], logOf(519, 520), 200],
    [[{ ...legit, event: "workflow_dispatch", head_branch: "claude/proposal-1" }], logOf(519, 520), 200],
    [[{ ...legit, path: ".github/workflows/x.yml" }], logOf(519, 520), 200],
    [[{ ...legit, updated_at: new Date(Date.parse(handed) - 30_000).toISOString() }], logOf(519, 520), 200],
    [[legit], logOf(519, 520), 410],
  ];
  for (const [r, l, status] of cases) {
    reset();
    runs = r;
    log = l;
    logStatus = status;
    await syncAiFixPrs(gh, true);
    assert.equal(nextAutoAsk(), null);
    assert.deepEqual(autoAskStatus().human.map((h) => h.pr), []);
  }
  logStatus = 200;
  log = logOf(519, 520);
  // main を指した workflow_dispatch・schedule・まだ動いている実行の間に書かれた印は信じる
  for (const r of [{ ...legit, event: "workflow_dispatch", head_branch: "main" }, { ...legit, event: "schedule", head_branch: "main" }, { ...legit, status: "in_progress", updated_at: legit.run_started_at }]) {
    reset();
    runs = [r];
    await syncAiFixPrs(gh, true);
    assert.deepEqual(autoAskStatus().human.map((h) => h.pr), [519, 520]);
  }
  runs = [legit];
  // 実行の記録・仕事・ログを読めないときは、読み直しの失敗にする
  for (const part of ["/runs", "/jobs", "/logs"]) {
    reset();
    const broken = async (url: string) => (new URL(url).pathname.endsWith(part) ? new Response("", { status: 502 }) : gh(url));
    await assert.rejects(syncAiFixPrs(broken, true));
  }
  // コメントを読めないときは、読み直しの失敗にする（数えそこねて2件目を頼まない）
  reset();
  const down = async (url: string) => (new URL(url).pathname.includes("/comments") ? new Response("", { status: 502 }) : gh(url));
  await assert.rejects(syncAiFixPrs(down, true));
  await syncAiFixPrs(async () => new Response("[]", { status: 200 }), true);
});

test("PR の状態の読み直し: 閉じた PR の行が多くても、PR が開いている行を先に読む（自動の依頼が止まり続けない）", async () => {
  clear();
  const add = db().prepare("INSERT INTO plan_requests (title, target, source, status, ai_fix_at, ai_fix_pr, ai_fix_pr_state) VALUES (?, 'system', 'review', 'open', datetime('now', ?), ?, ?)");
  for (let i = 0; i < 20; i++) add.run(`閉じた${i}`, "-1 days", 100 + i, "closed");
  const open = Number(add.run("開いている", "-20 days", 7, "open").lastInsertRowid);
  const heads: string[] = [];
  const gh = async (url: string) => {
    heads.push(decodeURIComponent(new URL(url).searchParams.get("head") ?? ""));
    return new Response("[]", { status: 200 });
  };
  await syncAiFixPrs(gh, true);
  assert.equal(heads.length, 20);
  assert.ok(heads[0].endsWith(`proposal-${open}`), heads[0]);
});

test("攻めの提案: 攻めの上限に達していても、同じ趣旨の提案が返事待ちなら「何回出たか」は数える", () => {
  clear();
  const [g] = addReviewFindings([grow("届く先を増やす"), grow("シェアの導線を足す")]).added;
  // 題は違うが、中身が同じ趣旨（同じ題のときは、数えずに入れないだけ）
  const r = addReviewFindings([{ ...grow("届く先を増やす"), title: "検索から来られる入口を足す" }]);
  assert.deepEqual(r.added, []);
  assert.match(r.skipped.join("\n"), /同じ題か同じ趣旨の提案がすでにある/);
  assert.equal((db().prepare("SELECT repeats FROM plan_requests WHERE id = ?").get(g) as { repeats: number }).repeats, 1);
});

test("自動の依頼: 依頼を送っている間は、人の依頼も自動の依頼も、次を送らない（同時に2件動かさない）", async () => {
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const add = db().prepare("INSERT INTO plan_requests (title, how, why, target, source, scene, created_at) VALUES (?, 'h', 'w', 'system', 'review', ?, datetime('now', '-2 days'))");
  const [a, b] = ["守りA", "守りB"].map((t) => Number(add.run(t, REVIEW_SCENE).lastInsertRowid));
  process.env.CLAUDE_ROUTINE_FIRE_URL = FIRE;
  process.env.CLAUDE_ROUTINE_TOKEN = "t";
  let release!: () => void;
  const wait = new Promise<void>((ok) => { release = ok; });
  let calls = 0;
  const slow = async () => {
    calls++;
    await wait;
    return new Response(JSON.stringify({ claude_code_session_url: "https://claude.ai/code/session_y" }), { status: 200 });
  };
  const first = startAiFix(a, "人が頼んだ", slow);
  await assert.rejects(startAiFix(b, "人がもう1件", slow), /送っている途中/);
  assert.equal(await maybeAutoAsk(slow, true), false);
  release();
  await first;
  assert.equal(calls, 1);
  // 送り終わったら、次は頼める（ただし自動は、頼んだばかりの依頼があるので待つ）
  assert.equal(nextAutoAsk(), null);
  delete process.env.CLAUDE_ROUTINE_TOKEN;
});

test("提案箱の自動の依頼: AIの社員や会議の提案は採点の点の高い順（7点以上が先・5点以上まで）に、運営者の提案は1時間たってから頼む（全部で1日 DAILY_MAX 件まで）", () => {
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const add = db().prepare("INSERT INTO plan_requests (title, how, why, target, source, score, created_at) VALUES (?, 'h', 'w', ?, ?, ?, datetime('now', ?))");
  const low = Number(add.run("点が低い提案", "system", "scene", 6.9, "-2 days").lastInsertRowid);
  add.run("運営者へのお願い", "human", "meeting", 9, "-2 days");
  const fresh = Number(add.run("運営者が書いたばかり", "system", "human", null, "-10 minutes").lastInsertRowid);
  // 5〜7点の提案は、ほかに頼むものがなければ頼む（頼まれも見送られもせずにたまっていたため）
  assert.equal(nextAutoAsk()?.row.id, low);
  const high = Number(add.run("点の高い提案", "system", "voice", 7.5, "-1 hours").lastInsertRowid);
  assert.deepEqual([nextAutoAsk()?.row.id, nextAutoAsk()?.kind, nextAutoAsk()?.why], [high, "auto-box", "自動: 提案箱の提案で、定例会議の採点で7.5点"]);
  // 運営者が書いた提案は、1時間たったら、点の高い提案より先に頼む
  db().prepare("UPDATE plan_requests SET created_at = datetime('now', '-2 hours') WHERE id = ?").run(fresh);
  assert.deepEqual([nextAutoAsk()?.row.id, nextAutoAsk()?.why], [fresh, "自動: 運営者が書いた提案で、1時間たっても見送られなかった"]);
  // 種類に関係なく、全部で1日 DAILY_MAX（10）件まで（9件なら、まだ頼める）
  assert.equal(DAILY_MAX, 10);
  const ev = db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (NULL, 'system', ?, 'x')");
  for (const k of ["auto-ask-box", "auto-ask-fix", "auto-ask-growth", "auto-ask-box", "auto-ask-fix", "auto-ask-box", "auto-ask-fix", "auto-ask-growth", "auto-ask-box"]) ev.run(k);
  assert.equal(nextAutoAsk()?.row.id, fresh);
  ev.run("auto-ask-box");
  assert.equal(nextAutoAsk(), null);
  // 1日より前のものは数えない
  db().prepare("UPDATE events SET at = datetime('now', '-25 hours') WHERE kind LIKE 'auto-ask-%'").run();
  assert.equal(nextAutoAsk()?.row.id, fresh);
  assert.ok(low);
});

test("ルーティンの見送り: 合言葉がないと 401。頼んでから3日以内・PR がまだない提案だけを見送りにする", async () => {
  const { POST } = await import("../src/app/api/code-review/skip/route");
  const TOKEN = "s".repeat(40);
  process.env.LAB_REVIEW_TOKEN = TOKEN;
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const call = (body: unknown, headers: Record<string, string> = auth) => POST(new Request("http://x/api/code-review/skip", { method: "POST", headers, body: JSON.stringify(body) }));
  clear();
  const add = db().prepare("INSERT INTO plan_requests (title, target, source, status, ai_fix_at, ai_fix_pr) VALUES (?, 'system', 'scene', 'open', datetime('now', ?), ?)");
  const asked = Number(add.run("頼んだ提案", "-1 hours", null).lastInsertRowid);
  const withPr = Number(add.run("PR がある提案", "-1 hours", 5).lastInsertRowid);
  const old = Number(add.run("前に頼んだ提案", "-5 days", null).lastInsertRowid);
  const notAsked = Number(db().prepare("INSERT INTO plan_requests (title, target, source) VALUES ('頼んでいない提案', 'system', 'scene')").run().lastInsertRowid);
  assert.equal((await call({ id: asked, reason: "すでに入っている" }, { "content-type": "application/json" })).status, 401);
  for (const id of [withPr, old, notAsked]) assert.equal((await call({ id, reason: "r" })).status, 400, String(id));
  assert.equal((await call({ id: asked, reason: "" })).status, 400);
  assert.equal((await call({ id: asked, reason: "すでに入っている（src/lib/x.ts の12行目）" })).status, 200);
  const r = db().prepare("SELECT status, note FROM plan_requests WHERE id = ?").get(asked) as { status: string; note: string };
  assert.deepEqual(r, { status: "declined", note: "Claude Code が見て、直さなくて良いと判断した: すでに入っている（src/lib/x.ts の12行目）" });
  assert.equal((db().prepare("SELECT status FROM plan_requests WHERE id = ?").get(notAsked) as { status: string }).status, "open");
  // 見送ったら、すぐ次を頼める（頼んで1日以内でも、作業中と数えない）。PR が開いているものは、今までどおり作業中
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  db().prepare("UPDATE plan_requests SET ai_fix_at = NULL, ai_fix_pr = NULL WHERE id IN (?, ?)").run(withPr, old);
  db().prepare("UPDATE plan_requests SET score = 8 WHERE id = ?").run(notAsked);
  assert.equal(nextAutoAsk()?.row.id, notAsked);
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now'), ai_fix_pr = 9, ai_fix_pr_state = 'open', status = 'declined' WHERE id = ?").run(withPr);
  assert.equal(nextAutoAsk(), null);
  delete process.env.LAB_REVIEW_TOKEN;
});

test("自動の依頼の様子（運営者が決めた）: 進んでいるもの・直近24時間の数と上限・上限のときの再開の日時・次に頼む提案・止めている理由を出す", async () => {
  const { autoAskStatus } = await import("../src/lib/autoAsk");
  const { saveSettings } = await import("../src/lib/db");
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const add = db().prepare("INSERT INTO plan_requests (title, how, why, target, source, score, created_at) VALUES (?, 'h', 'w', 'system', 'scene', ?, datetime('now', '-2 days'))");
  const a = Number(add.run("次に頼む提案", 8).lastInsertRowid);
  add.run("その次", 6);
  add.run("頼まない", 3);
  let st = autoAskStatus();
  assert.deepEqual([st.busy, st.asked, st.resumeAt, st.next?.id, st.waiting], [null, 0, null, a, 2]);
  // 上限に達したら、いちばん古い依頼から24時間後に再開する
  const ev = db().prepare("INSERT INTO events (project_id, actor, kind, message, at) VALUES (NULL, 'system', 'auto-ask-box', 'x', datetime('now', ?))");
  for (const ago of ["-20 hours", "-19 hours", "-18 hours", "-17 hours", "-15 hours", "-10 hours", "-5 hours", "-3 hours", "-2 hours", "-1 hours"]) ev.run(ago);
  st = autoAskStatus();
  assert.deepEqual([st.asked, st.max], [10, 10]);
  assert.ok(st.resumeAt && Math.abs(Date.parse(st.resumeAt) - (Date.now() + 4 * 3_600_000)) < 120_000, st.resumeAt ?? "");
  // 頼んで進んでいるものを出す
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now'), ai_fix_pr = 7, ai_fix_pr_state = 'open' WHERE id = ?").run(a);
  st = autoAskStatus();
  assert.deepEqual([st.busy?.id, st.busy?.pr], [a, 7]);
  // 止めている理由
  saveSettings({ autoAskReview: false });
  assert.match(autoAskStatus().off ?? "", /オフ/);
  saveSettings({ autoAskReview: true });
});

test("自動の依頼: PR ができないまま3時間たったら、待つのをやめて次を頼む（頼んだ提案は頼み直さない）。待っている間は、いつまで待つかを出す", async () => {
  const { autoAskStatus, NO_PR_WAIT_HOURS } = await import("../src/lib/autoAsk");
  clear();
  db().prepare("DELETE FROM events WHERE kind LIKE 'auto-ask%'").run();
  const add = db().prepare("INSERT INTO plan_requests (title, how, why, target, source, score, created_at) VALUES (?, 'h', 'w', 'system', 'scene', ?, datetime('now', '-2 days'))");
  const silent = Number(add.run("黙って終わった", 9).lastInsertRowid);
  const next = Number(add.run("次の提案", 8).lastInsertRowid);
  assert.equal(NO_PR_WAIT_HOURS, 3);
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now', '-1 hours') WHERE id = ?").run(silent);
  assert.equal(nextAutoAsk(), null, "PR がまだないうちは待つ");
  const st = autoAskStatus();
  assert.equal(st.busy?.id, silent);
  assert.ok(st.busy?.giveUpAt && Math.abs(Date.parse(st.busy.giveUpAt) - (Date.now() + 2 * 3_600_000)) < 120_000, st.busy?.giveUpAt ?? "");
  db().prepare("UPDATE plan_requests SET ai_fix_at = datetime('now', '-4 hours') WHERE id = ?").run(silent);
  assert.equal(nextAutoAsk()?.row.id, next, "3時間たったら次を頼む。頼んだ提案は頼み直さない");
  assert.equal(autoAskStatus().busy, null);
});
