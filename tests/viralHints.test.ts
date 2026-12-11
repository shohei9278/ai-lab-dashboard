import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { wantsForIdeas, wantsText } from "../src/lib/userWants";
import { getProject, ideaMaterials, insertProject, keepIdeaRefs, type Idea } from "../src/lib/loop";
import { VIRAL_IDEA_COUNT, VIRAL_MANUAL_FIRST, VIRAL_AUTO_SHOT_SINCE, backfillViralShots, listViral, viralIdeaText, viralRefText, viralUsedOf, firstLinkOf, ideaViral, parseLinkMeta, recentOk, viralHints } from "../src/lib/viralPosts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { okUrl, privateAddress, publicHttpUrl, publicOnly, safeGet, safeLookup } from "../src/lib/pageShot";
import { MICROLINK_FREE_PER_DAY, imageKindOf, microlinkAvailable, microlinkBlockedToday, microlinkShot, microlinkUsedToday } from "../src/lib/microlinkShot";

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

test("話題の投稿: 次の回は、まだ渡していないものを先に渡す。見るだけのときは印を付けない。全部渡したことがあっても空にしない", () => {
  db().prepare("DELETE FROM viral_posts").run();
  for (let i = 1; i <= 20; i++) add(i, "search", 1000 + i);
  assert.deepEqual(ideaViral(4, false).map((x) => x.genre), ["g20", "g19", "g18", "g17"]);
  assert.deepEqual(usedOf(), [], "見るだけのときは印を付けない");
  assert.deepEqual(ideaViral(4).map((x) => x.genre), ["g20", "g19", "g18", "g17"]);
  // 次の回: 前の回の4件は後ろに回る
  assert.deepEqual(ideaViral(4).map((x) => x.genre), ["g16", "g15", "g14", "g13"]);
  // 全部渡したことがあっても、空にせず埋める（貼った投稿の新しい順 → いいね順）
  db().prepare("UPDATE viral_posts SET idea_used_at = datetime('now', '-1 day')").run();
  assert.deepEqual(ideaViral(3).map((x) => x.genre), ["g20", "g19", "g18"]);
  assert.match(viralHints("idea"), /g/);
});

test("話題の投稿: 運営者が貼った投稿がたまっていても、12件のうち3件は、自動の検索で拾った、伸びの速い投稿に空ける（12/11 に運営者が決めた）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  const aged = (n: number, days: number) => db().prepare("UPDATE viral_posts SET posted_at = datetime(at, ?) WHERE tweet_id = ?").run(`-${days} days`, `8000000000${String(n).padStart(5, "0")}`);
  const pick = (limit = 12) => ideaViral(limit, false).map((a) => a.genre);
  for (let i = 1; i <= 20; i++) add(100 + i, "manual", i);
  // いいねの合計ではなく、投稿されてから取り込むまでの1日あたりで比べる
  add(1, "search", 9000); aged(1, 9); // 1日1000
  add(2, "search", 4000); aged(2, 2); // 1日2000
  add(3, "search", 30000); aged(3, 3); // 1日10000
  add(4, "search", 1500); aged(4, 0.1); // 1日たっていないものは、1日として数える（1500）
  // 空けた枠に入れないもの: いいねが少ない・古い・もう渡した・いいねの記録がない
  add(5, "search", 999); aged(5, 0.1);
  add(6, "search", 90000, { daysAgo: 15 }); aged(6, 2);
  add(7, "search", 90000); aged(7, 2); used(7, 60 * 24);
  add(8, "search", 0);
  const got = pick();
  assert.equal(got.length, 12);
  assert.deepEqual(got.filter((g) => /^g\d$/.test(g)).sort(), ["g2", "g3", "g4"]);
  assert.deepEqual(got.slice(0, 9), Array.from({ length: 9 }, (_, i) => `g${120 - i}`), "残りは、これまでどおり運営者が貼った投稿の新しい順");
  // 渡す数が少ないときは同じ割合。渡したら、次の回は次に速いものが入る
  assert.deepEqual(pick(4).filter((g) => /^g\d$/.test(g)), ["g3"]);
  ideaViral();
  assert.deepEqual(pick().filter((g) => /^g\d$/.test(g)), ["g1"], "速い投稿が足りなければ、運営者が貼った投稿で埋める");
  assert.equal(pick().length, 12);
  // 頼むねらいがあれば、空けた枠には、そのねらいの参考になる投稿だけを入れる（ねらいの分からない投稿は入れない）
  db().prepare("UPDATE viral_posts SET idea_used_at = NULL").run();
  const aim = (n: number, v: string) => db().prepare("UPDATE viral_posts SET analysis = json_set(analysis, '$.aim', ?) WHERE tweet_id = ?").run(v, `8000000000${String(n).padStart(5, "0")}`);
  aim(1, "spread"); aim(2, "useful"); aim(3, "earn");
  const forAims = (...aims: string[]) => ideaViral(12, false, aims).map((x) => x.genre).filter((g) => /^g\d$/.test(g)).sort();
  assert.deepEqual(forAims("spread", "return"), ["g1"]);
  assert.deepEqual(forAims("demand"), ["g2"], "需要を確かめるには、役に立つものの投稿");
  assert.deepEqual(ideaMaterials(false, false, true, ["spread"]).viral.map((x) => x.genre).filter((g) => /^g\d$/.test(g)), ["g1"]);
  db().prepare("DELETE FROM viral_posts").run();
});

test("話題の投稿: 自動の検索で拾った大きく伸びた投稿は、画面を撮れないまま3日たったら、「画面は見ていない」と添えて渡す（12/11 に運営者が決めた）", () => {
  db().prepare("DELETE FROM viral_posts").run();
  const pick = () => ideaViral(12, false).map((a) => [a.genre, !!a.unseen]);
  add(1, "search", 5000, { shot: null, daysAgo: 4 });
  add(2, "search", 5000, { shot: 0, daysAgo: 4 });
  add(3, "search", 5000, { shot: null, daysAgo: 1 }); // まだ3日たっていない
  add(4, "search", 999, { shot: null, daysAgo: 4 }); // いいねが少ない
  add(5, "search", 5000, { shot: null, daysAgo: 15 }); // 古い
  assert.deepEqual(pick(), [["g2", true], ["g1", true]]);
  assert.match(viralIdeaText(ideaViral(12, false)), /実際の画面は見ていない/);
  db().prepare("DELETE FROM viral_posts").run();
});

test("1回のアイデア出しの材料（PR #312 の ai-review の指摘）: はじめに一度だけ選び、声を渡すねらいがなければ声を選ばない", () => {
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM user_wants").run();
  for (let i = 1; i <= 3; i++) add(600 + i, "search", i);
  want(601, 5);
  // 実験枠だけの回は、投稿を選ばず印も付けない（PR #312 の ai-review の指摘）
  assert.deepEqual(ideaMaterials(false, true, false).viral, []);
  assert.equal(usedOf().length, 0);
  const m = ideaMaterials(false);
  assert.equal(m.viral.length, 3);
  assert.deepEqual(m.wants, []);
  assert.equal((db().prepare("SELECT COUNT(*) AS n FROM user_wants WHERE idea_used_at IS NOT NULL").get() as { n: number }).n, 0, "選ばなかった声に印を付けない");
  // 同じ材料から作る文は、各社で同じ（同じ順番）
  assert.equal(viralIdeaText(m.viral), viralIdeaText(m.viral));
  assert.equal(ideaMaterials(true, false).wants.length, 1);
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

test("「欲しい」の声（運営者が決めた）: まだ渡していない声を先に、足りなければ渡したことのある声で埋める（どちらもいいね順）", () => {
  db().prepare("DELETE FROM user_wants").run();
  const ids = new Map<number, number>();
  for (let i = 1; i <= 5; i++) ids.set(i, want(i, 100 + i));
  want(6, 999, { status: "rejected" });
  want(7, 999, { daysAgo: 61 });
  const a = wantsForIdeas(2).map((w) => w.problem);
  assert.deepEqual(a, ["困りごと5", "困りごと4"]);
  assert.deepEqual(wantsForIdeas(2, false).map((w) => w.problem), ["困りごと3", "困りごと2"], "渡した声は後ろに回る（見るだけのときは印を付けない）");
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

test("リンク先を開く（運営者が決めた）: 社内・手元のアドレスには行かない（名前が指すアドレスも、つなぐときに確かめる）", async () => {
  for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2001:4860:4860::8888", "::ffff:808:808"]) assert.equal(privateAddress(ip), false, ip);
  // IPv6 に IPv4 を埋め込んだ書き方は、16進でも中の IPv4 で判定する（URL を読むと 16進に直される。PR #312 の ai-review の指摘）
  for (const ip of ["::ffff:7f00:1", "::ffff:a00:1", "::ffff:0:a00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "::127.0.0.1", "::"]) assert.equal(privateAddress(ip), true, ip);
  // 外に届くことになっている範囲だけを通す。文書用・検証用・特別用・古いサイトローカルは止める（PR #312 の ai-review の指摘）
  for (const ip of ["fec0::1", "2001:db8::1", "2001::1", "3fff::1", "198.18.0.1", "198.19.255.1", "192.0.2.5", "192.0.0.8", "198.51.100.7", "203.0.113.9", "192.88.99.1"]) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ["2606:4700::1", "2a00:1450::1", "2002:808:808::1"]) assert.equal(privateAddress(ip), false, ip);
  assert.equal(new URL("http://[::ffff:127.0.0.1]/").hostname, "[::ffff:7f00:1]");
  for (const u of ["http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]:3000/", "http://[::ffff:10.0.0.1]/"]) assert.equal(await okUrl(u), false, u);
  assert.equal(publicHttpUrl("https://example.com/app"), true);
  for (const u of ["http://localhost:3000", "http://ai-lab.railway.internal/", "ftp://example.com/", "javascript:alert(1)", "http://intranet/", "こわれた"]) assert.equal(publicHttpUrl(u), false, u);
  for (const u of ["http://10.1.2.3/", "http://[::1]/", "http://127.0.0.1:9/"]) assert.equal(await okUrl(u), false, u);
  // 名前が社内のアドレスを指すときはつながない。1つでも社内のアドレスがあればだめ。引けない名前もだめ
  const lookupWith = (addrs: string[] | Error) => new Promise<{ err: NodeJS.ErrnoException | null; v: unknown }>((ok) =>
    safeLookup(publicOnly, 443, ((_h: string, _o: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => (addrs instanceof Error ? cb(addrs, []) : cb(null, addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))))) as never)("x.example", {}, (err: NodeJS.ErrnoException | null, v: unknown) => ok({ err, v })));
  assert.equal((await lookupWith(["10.0.0.5"])).err?.code, "EBLOCKED");
  assert.equal((await lookupWith(["8.8.8.8", "192.168.0.1"])).err?.code, "EBLOCKED");
  assert.deepEqual(await lookupWith(["93.184.216.34"]), { err: null, v: "93.184.216.34" });
  assert.ok((await lookupWith(new Error("ENOTFOUND"))).err);
});

// 手元に2つのサーバーを立てる。A はつないでよい（外のページの代わり）、B は社内の代わり（つないではいけない）
async function twoServers() {
  const hitsB: string[] = [];
  const b = http.createServer((req, res) => { hitsB.push(req.url ?? ""); res.writeHead(200, { "Content-Type": "image/png" }).end("x"); });
  await new Promise<void>((ok) => b.listen(0, "127.0.0.1", ok));
  const portB = (b.address() as AddressInfo).port;
  const a = http.createServer((req, res) => {
    if (req.url === "/redirect") return void res.writeHead(302, { Location: `http://127.0.0.1:${portB}/secret` }).end();
    if (req.url === "/slow") {
      res.writeHead(200, { "Content-Type": "text/html" });
      const t = setInterval(() => res.write("."), 50);
      res.on("close", () => clearInterval(t));
      setTimeout(() => { clearInterval(t); res.end(); }, 5000);
      return;
    }
    if (req.url === "/og") return void res.writeHead(200, { "Content-Type": "text/html" }).end(`<meta property="og:title" content="外のページ"><meta property="og:image" content="http://127.0.0.1:${portB}/og.png">`);
    res.writeHead(200, { "Content-Type": "text/html" }).end(`<html><body style="background:#fff"><h1>ツール</h1><img src="http://127.0.0.1:${portB}/img.png"><script>fetch("http://127.0.0.1:${portB}/api").catch(()=>{})</script></body></html>`);
  });
  await new Promise<void>((ok) => a.listen(0, "127.0.0.1", ok));
  const portA = (a.address() as AddressInfo).port;
  const allow = (_addr: string, port: number) => port === portA;
  return { portA, portB, hitsB, allow, close: () => { a.close(); b.close(); } };
}

test("リンク先を開く（PR #312 の ai-review の指摘）: サーバー側の読み取りは、リダイレクトの先が社内ならつながない", async () => {
  const s = await twoServers();
  try {
    const ok = await safeGet(`http://127.0.0.1:${s.portA}/og`, { allow: s.allow });
    assert.equal(ok?.status, 200);
    assert.equal(await safeGet(`http://127.0.0.1:${s.portA}/redirect`, { allow: s.allow }), null);
    assert.equal(await safeGet(`http://127.0.0.1:${s.portB}/og.png`, { allow: s.allow }), null, "ページが指定した OGP 画像の URL も確かめる");
    // 大きすぎる中身は、途中まで読んだものを返さずに失敗にする（PR #312 の ai-review の指摘）
    assert.equal(await safeGet(`http://127.0.0.1:${s.portA}/`, { allow: s.allow, maxBytes: 10 }), null);
    // 期限は、通しで1つ（少しずつ届き続けても打ち切る）
    const t = Date.now();
    assert.equal(await safeGet(`http://127.0.0.1:${s.portA}/slow`, { allow: s.allow, timeoutMs: 300 }), null);
    assert.ok(Date.now() - t < 2000, `待った時間 ${Date.now() - t}ms`);
    assert.deepEqual(s.hitsB, []);
  } finally {
    s.close();
  }
});

test("話題の投稿の撮り直し: 読み直せなかった投稿は、前のまとめのまま撮れなかったとして残す（何度も試さない）。自動の検索の投稿は、切り替えの時刻より後に取り込んだものだけ", async () => {
  db().prepare("DELETE FROM viral_posts").run();
  // 「今」は切り替えの時刻の1日後に決める（テストを走らせる日に左右されないように。PR #315 の ai-review の指摘）
  const since = Date.parse(`${VIRAL_AUTO_SHOT_SINCE.replace(" ", "T")}Z`);
  const now = since + 86_400_000;
  const at = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  const setAt = (n: number, ms: number) => db().prepare("UPDATE viral_posts SET at = ? WHERE tweet_id = ?").run(at(ms), `8000000000${String(n).padStart(5, "0")}`);
  add(301, "manual", 100, { shot: null });
  setAt(301, now - 3_600_000);
  add(302, "manual", 100, { shot: null });
  setAt(302, now - 61 * 86_400_000); // 60日より前は撮り直さない
  // 自動の検索の投稿: 切り替えの時刻の直前・ちょうどは撮らない。直後は撮る（12/5 に運営者が決めた。どれも直近60日のうち）
  for (const [n, ms] of [[303, since + 60_000], [304, since - 60_000], [305, since]] as const) {
    add(n, "search", 100, { shot: null });
    setAt(n, ms);
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: "NOT_FOUND" }), { status: 404 })) as typeof fetch;
  try {
    assert.equal(await backfillViralShots(10, now), 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  const shot = new Map((db().prepare("SELECT tweet_id, status, page_shot FROM viral_posts").all() as { tweet_id: string; status: string; page_shot: number | null }[]).map((r) => [r.tweet_id.slice(-3), [r.status, r.page_shot]]));
  assert.deepEqual(shot.get("301"), ["ok", 0], "読み直せなかった（撮り直しの対象）");
  assert.deepEqual(shot.get("302"), ["ok", null], "60日より前");
  assert.deepEqual(shot.get("303"), ["ok", 0], "切り替えの時刻の直後（撮り直しの対象）");
  assert.deepEqual(shot.get("304"), ["ok", null], "切り替えの時刻の直前");
  assert.deepEqual(shot.get("305"), ["ok", null], "切り替えの時刻ちょうど");
  // 画面の印のための判定（撮り直しと同じ条件）
  const flags = new Map(listViral(now).map((r) => [r.tweet_id.slice(-3), [r.shot_window, r.auto_before]]));
  assert.deepEqual(["301", "302", "303", "304", "305"].map((k) => flags.get(k)), [[1, 0], [0, 0], [1, 0], [0, 1], [0, 1]]);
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

test("案が書いた番号（PR #312 の ai-review の指摘）: この回に渡した投稿・声のものだけ残し、声は役に立つ・需要を確かめるの案だけ", () => {
  db().prepare("DELETE FROM viral_posts").run();
  db().prepare("DELETE FROM user_wants").run();
  add(701, "manual", 1);
  const w1 = want(701, 5);
  const m = ideaMaterials(true, false);
  const vid = m.viral[0].id;
  const base = { genre: "g", title: "t", target: "t", problem: "p", solution: "s", hypothesis: "h", reason: "r", confidence: 0.5 };
  const [useful, spread, other] = keepIdeaRefs([
    { ...base, aim: "useful", kind: "tool", want_id: w1, viral_used: [vid, 999999] },
    { ...base, aim: "spread", kind: "tool", want_id: w1, viral_used: [vid] },
    { ...base, aim: "demand", kind: "lp", want_id: 999999, viral_used: [] },
  ] as unknown as Idea[], m);
  assert.deepEqual([useful.want_id, useful.viral_used], [w1, [vid]]);
  assert.deepEqual([spread.want_id, spread.viral_used], [undefined, [vid]]);
  assert.equal(other.want_id, undefined, "渡していない声の番号は残さない");
  // 実験枠では、借りた投稿の番号を残さない
  assert.deepEqual(keepIdeaRefs([{ ...base, aim: "spread", kind: "tool", viral_used: [vid] }] as unknown as Idea[], m, true)[0].viral_used, []);
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
const allowAll = async () => true;

test("外の画面撮影サービス（運営者が決めた）: Microlink で撮り、置き場の画像をリダイレクトなしで読む。形式は見出しと中身の両方で確かめる", async () => {
  db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run();
  const realFetch = globalThis.fetch;
  const calls: { url: string; key: boolean; redirect?: string }[] = [];
  let mode: "ok" | "otherhost" | "bad" | "ctype" | "notpng" = "ok";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    calls.push({ url: u, key: !!(init?.headers as Record<string, string> | undefined)?.["x-api-key"], redirect: init?.redirect });
    if (u.includes("microlink.io/?")) {
      if (mode === "bad") return new Response(JSON.stringify({ status: "fail" }), { status: 200 });
      return new Response(JSON.stringify({ status: "success", data: { screenshot: { url: mode === "otherhost" ? "https://evil.example/x.png" : "https://iad.microlink.io/abc.png" } } }), { status: 200 });
    }
    if (mode === "ctype") return new Response(PNG, { status: 200, headers: { "content-type": "image/png-other" } });
    if (mode === "notpng") return new Response(Buffer.from("not an image"), { status: 200, headers: { "content-type": "image/png; charset=binary" } });
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  try {
    const ok = await microlinkShot("https://example.com/app", { check: allowAll });
    assert.equal(ok.kind, "ok");
    assert.ok(ok.kind === "ok" && ok.image.equals(PNG) && ok.type === "image/png");
    const q = new URL(calls[0].url);
    assert.equal(q.origin, "https://api.microlink.io");
    assert.deepEqual([q.searchParams.get("url"), q.searchParams.get("screenshot"), q.searchParams.get("meta"), q.searchParams.get("viewport.width"), q.searchParams.get("viewport.isMobile")], ["https://example.com/app", "true", "false", "390", "true"]);
    assert.deepEqual(calls.map((c) => c.redirect), ["error", "error"], "頼みも画像の読み取りも、リダイレクトを受け付けない（PR #313 の ai-review の指摘）");
    assert.equal(microlinkUsedToday(), 1, "呼んだ回数を数える");
    assert.equal((db().prepare("SELECT error FROM ai_calls WHERE model_id = 'microlink'").get() as { error: string | null }).error, null, "呼び終えたら、先に取った枠の行を成功にする");
    // 鍵があれば有料の入口と鍵の見出しを使う（リダイレクトなし）
    calls.length = 0;
    assert.equal((await microlinkShot("https://example.com/b", { env: { MICROLINK_API_KEY: "k" } as unknown as NodeJS.ProcessEnv, check: allowAll })).kind, "ok");
    assert.ok(calls[0].url.startsWith("https://pro.microlink.io/?") && calls[0].key && calls[0].redirect === "error");
    for (const m of ["otherhost", "bad", "ctype", "notpng"] as const) {
      db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run(); // 1日の上限に届かないように
      mode = m;
      assert.equal((await microlinkShot(`https://example.com/${m}`, { check: allowAll })).kind, "fail", m);
    }
    assert.equal(imageKindOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(imageKindOf(Buffer.from("x")), null);
  } finally {
    globalThis.fetch = realFetch;
    db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run();
  }
});

test("外の画面撮影サービス（PR #313 の ai-review の指摘）: 社内を指す URL は送らない。429 を受けた日はもう呼ばない。上限は先に取った枠で数える", async () => {
  db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run();
  const realFetch = globalThis.fetch;
  let n = 0;
  let status = 429;
  globalThis.fetch = (async () => {
    n++;
    if (status === 429) return new Response("{}", { status: 429 });
    return new Response(JSON.stringify({ status: "success", data: { screenshot: { url: "https://iad.microlink.io/a.png" } } }), { status: 200 });
  }) as typeof fetch;
  try {
    // 名前が社内のアドレスを指す（送る前の確かめで断る）・手元のアドレス
    assert.equal((await microlinkShot("https://intra.example.com/", { check: async () => false })).kind, "fail");
    assert.equal((await microlinkShot("http://localhost:3000/")).kind, "fail");
    assert.equal(n, 0, "Microlink に送っていない");
    assert.equal(microlinkUsedToday(), 0, "枠も使っていない");
    // 429 を受けたら limit。その日のうちは、もう呼ばない
    assert.equal((await microlinkShot("https://example.com/a", { check: allowAll })).kind, "limit");
    assert.equal(microlinkBlockedToday(), true);
    assert.equal(microlinkAvailable(), false);
    status = 200;
    assert.equal((await microlinkShot("https://example.com/b", { check: allowAll })).kind, "limit");
    assert.equal(n, 1);
    // 1日の上限（鍵なし）に届いたら、呼ばずに limit。同時に呼んでも、先に枠を取った分だけ呼ぶ
    db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run();
    for (let i = 0; i < MICROLINK_FREE_PER_DAY - 1; i++) db().prepare("INSERT INTO ai_calls (purpose, model_id, input_tokens, output_tokens, cost_usd) VALUES ('x', 'microlink', 0, 0, 0)").run();
    n = 0;
    const both = await Promise.all([microlinkShot("https://example.com/c", { check: allowAll }), microlinkShot("https://example.com/d", { check: allowAll })]);
    assert.deepEqual(both.map((x) => x.kind).sort(), ["fail", "limit"], "残り1枠に2つ同時: 1つだけ呼ぶ（画像の読み取りはこのテストでは失敗）");
    assert.equal(n, 2, "Microlink への頼み1回と、画像の読み取り1回");
    assert.equal(microlinkUsedToday(), MICROLINK_FREE_PER_DAY);
  } finally {
    globalThis.fetch = realFetch;
    db().prepare("DELETE FROM ai_calls WHERE model_id = 'microlink'").run();
  }
});
