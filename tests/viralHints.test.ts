import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { wantsForIdeas, wantsText } from "../src/lib/userWants";
import { getProject, insertProject, type Idea } from "../src/lib/loop";
import { VIRAL_IDEA_COUNT, VIRAL_MANUAL_FIRST, backfillViralShots, viralRefText, viralUsedOf, firstLinkOf, ideaViral, parseLinkMeta, recentOk, viralHints } from "../src/lib/viralPosts";
import { okHost, privateAddress, publicHttpUrl, shootPage } from "../src/lib/pageShot";

// shot: リンク先の画面を撮れたか（1）・撮れなかった（0）・撮る前の投稿（null）。既定は撮れた
const add = (n: number, source: "manual" | "search", likes: number, opts: { status?: string; daysAgo?: number; shot?: 0 | 1 | null } = {}) =>
  db().prepare(`INSERT INTO viral_posts (tweet_id, url, source, status, likes, at, page_shot, analysis) VALUES (?, ?, ?, ?, ?, datetime('now', ?), ?, ?)`)
    .run(`8000000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, source, opts.status ?? "ok", likes, `-${opts.daysAgo ?? 1} days`, opts.shot === undefined ? 1 : opts.shot,
      JSON.stringify({ genre: `g${n}`, format: "f", hook: "h", visual: "v", why: `w${n}`, takeaway: "t", angle: `a${n}` }));

test("話題の投稿（運営者が決めた）: 運営者が貼った投稿は、いいねが少なくても新しい順に先に渡し、残りをいいね順で埋める", () => {
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 1; i <= 10; i++) add(i, "search", 1000 + i);
  add(101, "manual", 3);
  add(102, "manual", 0);
  add(103, "manual", 50, { status: "error" }); // 読めなかったものは渡さない
  add(104, "manual", 9, { daysAgo: 61 }); // 60日より前は渡さない
  const got = recentOk(8).map((a) => a.genre);
  assert.deepEqual(got, ["g102", "g101", "g10", "g9", "g8", "g7", "g6", "g5"]);
  assert.match(viralHints("sns"), /w102.*\n.*w101/);
});

test("話題の投稿（運営者が決めた）: 運営者が貼った投稿が多ければ、渡す8件すべてを貼った投稿の新しい順にする", () => {
  assert.equal(VIRAL_MANUAL_FIRST, 8);
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 1; i <= 3; i++) add(i, "search", 1000 + i);
  for (let i = 1; i <= 7; i++) add(200 + i, "manual", i);
  assert.deepEqual(recentOk(8).map((a) => a.genre), ["g207", "g206", "g205", "g204", "g203", "g202", "g201", "g3"]);
  for (let i = 8; i <= 10; i++) add(200 + i, "manual", i);
  const got = recentOk(8).map((a) => a.genre);
  assert.deepEqual(got, ["g210", "g209", "g208", "g207", "g206", "g205", "g204", "g203"]);
  // 渡す数より少なく頼んだときは、その数まで
  assert.deepEqual(recentOk(4).map((a) => a.genre), ["g210", "g209", "g208", "g207"]);
});

const used = (n: number, minutesAgo: number) =>
  db().prepare("UPDATE viral_posts SET idea_used_at = datetime('now', ?) WHERE tweet_id = ?").run(`-${minutesAgo} minutes`, `8000000000${String(n).padStart(5, "0")}`);
const usedOf = () => (db().prepare("SELECT analysis FROM viral_posts WHERE idea_used_at IS NOT NULL").all() as { analysis: string }[]).map((r) => JSON.parse(r.analysis).genre).sort();

test("話題の投稿（運営者が決めた）: アイデア出しには、まだ渡していない投稿を先に12件渡し、足りなければ渡したことのある投稿で埋める", () => {
  assert.equal(VIRAL_IDEA_COUNT, 12);
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 1; i <= 10; i++) add(i, "search", 1000 + i);
  for (let i = 1; i <= 4; i++) add(100 + i, "manual", i);
  add(99, "manual", 5, { status: "error" });
  // リンク先の画面を撮れなかった・まだ撮っていない投稿は、アイデア出しには渡さない（12/4 に運営者が決めた）
  add(97, "manual", 5, { shot: 0 });
  add(98, "search", 99999, { shot: null });
  // 渡したことがあるもの（貼った投稿の新しいもの・いいねの多いもの）は、まだ渡していないものより後
  used(104, 60 * 24);
  used(10, 60 * 24);
  used(9, 60 * 24);
  const got = ideaViral().map((a) => a.genre);
  assert.deepEqual(got, ["g103", "g102", "g101", "g8", "g7", "g6", "g5", "g4", "g3", "g2", "g1", "g104"]);
  // 選んだものに印が付く
  assert.ok(usedOf().includes("g103") && usedOf().includes("g1"));
});

test("話題の投稿: 1回のアイデア出しでは、各社に同じ投稿を渡す（30分以内の印は、まだ渡していないとして数える）。次の回は残りを先に渡す", () => {
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 1; i <= 20; i++) add(i, "search", 1000 + i);
  const a = ideaViral(4).map((x) => x.genre);
  const b = ideaViral(4).map((x) => x.genre);
  assert.deepEqual(a, ["g20", "g19", "g18", "g17"]);
  assert.deepEqual(b, a);
  // 次の日の回: 前の回の4件は後ろに回る
  for (const n of [20, 19, 18, 17]) used(n, 60 * 24);
  assert.deepEqual(ideaViral(4).map((x) => x.genre), ["g16", "g15", "g14", "g13"]);
  // 全部渡したことがあっても、空にせず埋める（貼った投稿の新しい順 → いいね順）
  db().prepare("UPDATE viral_posts SET idea_used_at = datetime('now', '-1 day')").run();
  assert.deepEqual(ideaViral(3).map((x) => x.genre), ["g20", "g19", "g18"]);
  assert.match(viralHints("idea"), /g20/);
});

test("話題の投稿のリンク先: 本文の最初のリンク（X の投稿へのリンクは飛ばす）", () => {
  assert.equal(firstLinkOf("作りました https://x.com/a/status/1 と https://example.com/app?x=1 です"), "https://example.com/app?x=1");
  assert.equal(firstLinkOf("引用 https://twitter.com/a/status/1"), null);
  assert.equal(firstLinkOf("リンクなし"), null);
});

test("話題の投稿のリンク先: 題名・説明・OGP画像を取り出す（属性の順番・引用符・文字の印・相対パス・長さ）", () => {
  const html = `<html><head><title>  予備の題名 </title>
    <meta content="It's a &amp; b" property="og:title">
    <meta name='description' content='説明 "引用" 付き'>
    <meta property="og:image" content="/card.png">
  </head></html>`;
  assert.deepEqual(parseLinkMeta(html, "https://example.com/app/"), {
    url: "https://example.com/app/", title: "It's a & b", description: '説明 "引用" 付き', image: "https://example.com/card.png",
  });
  // og:title がなければ <title>。何もなければ null。長すぎる説明は切る
  const m = parseLinkMeta(`<title>アプリ</title><meta property="og:description" content="${"あ".repeat(400)}">`, "https://e.com/");
  assert.equal(m.title, "アプリ");
  assert.equal(m.description?.length, 300);
  assert.equal(m.image, null);
  assert.deepEqual(parseLinkMeta("<html></html>", "https://e.com/"), { url: "https://e.com/", title: null, description: null, image: null });
  // 別の meta の値を取り違えない
  assert.equal(parseLinkMeta(`<meta name="x" content="a"><meta name="description" content="b">`, "https://e.com/").description, "b");
});

const want = (n: number, likes: number, opts: { status?: string; daysAgo?: number } = {}) =>
  Number(db().prepare("INSERT INTO user_wants (tweet_id, url, text, likes, status, problem, at) VALUES (?, ?, 't', ?, ?, ?, datetime('now', ?))")
    .run(`9000000000${String(n).padStart(5, "0")}`, `https://x.com/i/web/status/${n}`, likes, opts.status ?? "ok", `困りごと${n}`, `-${opts.daysAgo ?? 1} days`).lastInsertRowid);

test("「欲しい」の声（運営者が決めた）: まだ渡していない声を先に、足りなければ渡したことのある声で埋める（どちらもいいね順）。1回のアイデア出しでは各社に同じ声", () => {
  db().prepare("DELETE FROM user_wants").run();
  const ids = new Map<number, number>();
  for (let i = 1; i <= 5; i++) ids.set(i, want(i, 100 + i));
  want(6, 999, { status: "rejected" });
  want(7, 999, { daysAgo: 61 });
  const a = wantsForIdeas(2).map((w) => w.problem);
  assert.deepEqual(a, ["困りごと5", "困りごと4"]);
  assert.deepEqual(wantsForIdeas(2).map((w) => w.problem), a, "30分以内の印は、まだ渡していないとして数える");
  db().prepare("UPDATE user_wants SET idea_used_at = datetime('now', '-1 day') WHERE idea_used_at IS NOT NULL").run();
  assert.deepEqual(wantsForIdeas(4).map((w) => w.problem), ["困りごと3", "困りごと2", "困りごと1", "困りごと5"]);
  // 案件になった声は渡さない
  db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, want_id) VALUES ('声から', 't', 'p', 's', 'h', 'r', 'live', 'claude', ?)").run(ids.get(3));
  assert.equal(wantsForIdeas(10).some((w) => w.problem === "困りごと3"), false);
});

test("「欲しい」の声（運営者が決めた）: 役に立つ・需要を確かめるの回だけ渡す（ねらいを決めない回は渡す）", () => {
  db().prepare("DELETE FROM user_wants").run();
  want(1, 10);
  assert.equal(wantsText(["spread", "return"]), "");
  assert.match(wantsText(["spread", "useful"]), /困りごと1/);
  assert.match(wantsText(["demand"]), /使うのは、ねらいが役に立つ（useful）か需要を確かめる（demand）の案だけ/);
  assert.match(wantsText([]), /困りごと1/);
});

test("リンク先の画面を撮る（運営者が決めた）: 社内・手元のアドレスには行かない（名前が指すアドレスも確かめる）", async () => {
  for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2001:4860:4860::8888"]) assert.equal(privateAddress(ip), false, ip);
  assert.equal(publicHttpUrl("https://example.com/app"), true);
  for (const u of ["http://localhost:3000", "http://ai-lab.railway.internal/", "http://10.1.2.3/", "http://[::1]/", "ftp://example.com/", "javascript:alert(1)", "http://intranet/", "こわれた"]) assert.equal(publicHttpUrl(u), false, u);
  // 名前が社内のアドレスを指すときは行かない。引けない名前も行かない
  assert.equal(await okHost("evil.example", async () => [{ address: "10.0.0.5" }]), false);
  assert.equal(await okHost("mixed.example", async () => [{ address: "8.8.8.8" }, { address: "192.168.0.1" }]), false);
  assert.equal(await okHost("good.example", async () => [{ address: "93.184.216.34" }]), true);
  assert.equal(await okHost("none.example", async () => { throw new Error("ENOTFOUND"); }), false);
  // 行けない所は、ブラウザを開かずに撮れなかったことにする
  assert.equal(await shootPage("http://127.0.0.1:9/"), null);
});

test("話題の投稿の撮り直し: 読み直せなかった投稿は、前のまとめのまま撮れなかったとして残す（何度も試さない）", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(301, "search", 100, { shot: null });
  add(302, "search", 100, { shot: null, daysAgo: 61 }); // 60日より前は撮り直さない
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: "NOT_FOUND" }), { status: 404 })) as typeof fetch;
  try {
    assert.equal(await backfillViralShots(), 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  const rows = db().prepare("SELECT tweet_id, status, page_shot FROM viral_posts ORDER BY tweet_id").all() as { tweet_id: string; status: string; page_shot: number | null }[];
  assert.deepEqual(rows.map((r) => [r.status, r.page_shot]), [["ok", 0], ["ok", null]]);
});

test("話題の投稿（運営者が決めた）: アイデア出しには無理に使わせない。番号と運営者が選んだ印を付け、借りた案だけ番号を書かせる", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(401, "manual", 1);
  add(402, "search", 500);
  const text = viralHints("idea");
  assert.match(text, /参考にしてよいが、合わなければ使わない/);
  assert.match(text, /切り口を実際に借りた案だけ、viral_used に投稿の番号を書く。何も借りない案があってよい/);
  const id401 = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("800000000000401") as { id: number }).id;
  const id402 = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("800000000000402") as { id: number }).id;
  assert.match(text, new RegExp(`【投稿${id401}】［運営者が選んだ］`));
  assert.match(text, new RegExp(`【投稿${id402}】(?!［運営者が選んだ］)`));
});

test("話題の投稿（運営者が決めた）: 案が借りた投稿の番号を案件に残し、作るときにそのまとめを渡す（読めた投稿の番号だけ）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  add(501, "manual", 1);
  add(502, "search", 1, { status: "error" });
  const ok = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("800000000000501") as { id: number }).id;
  const bad = (db().prepare("SELECT id FROM viral_posts WHERE tweet_id = ?").get("800000000000502") as { id: number }).id;
  assert.deepEqual(viralUsedOf([ok, ok, bad, 999999, "1", -1, 1.5]), [ok]);
  assert.deepEqual(viralUsedOf(null), []);
  const idea = { aim: "useful", genre: "計算", title: "借りた案", target: "学生", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5, kind: "tool", viral_used: [ok, bad] } as unknown as Idea;
  const p = getProject(insertProject(idea, "", { mode: "manual", why: "設定", confidence: null }, "manual", "claude-opus-5-5"))!;
  assert.equal(p.viral_refs, JSON.stringify([ok]));
  const t = viralRefText(p);
  assert.match(t, /切り口を借りた、Xで伸びた投稿のまとめ/);
  assert.match(t, /g501.*伸びた理由: w501 \/ 切り口: a501/);
  assert.match(t, /題材・名前・見た目・機能の組み合わせはまねしない/);
  // 借りていない案は、何も残さず、何も渡さない
  const none = getProject(insertProject({ ...idea, title: "借りない案", viral_used: [] } as Idea, "", { mode: "manual", why: "設定", confidence: null }, "manual", "claude-opus-5-5"))!;
  assert.equal(none.viral_refs, null);
  assert.equal(viralRefText(none), "");
});
