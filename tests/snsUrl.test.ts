import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SNS_HIDDEN, isSnsPostUrl, maskSnsUrls } from "../src/lib/viewer";

// 来た人に、ほかの人のSNSの投稿へのリンクを出さない（提案箱 #196）

test("isSnsPostUrl: X・Twitter・Threads・Bluesky の投稿だけを見分ける", () => {
  for (const u of ["https://x.com/someone/status/123", "https://twitter.com/a/status/1", "https://mobile.twitter.com/a/status/1", "https://www.threads.net/@a/post/x", "https://threads.com/@a/post/x", "https://bsky.app/profile/a/post/x", "https://X.COM/a/status/1", "https://x.com./someone/status/123", "https://mobile.twitter.com./a/status/1"]) {
    assert.equal(isSnsPostUrl(u), true, u);
  }
  for (const u of ["https://example.com/x.com", "https://notx.com/a", "https://x.com.evil.example/a", "https://example.com./a", "https://notx.com./a", "https://hitoride.vercel.app/", "not a url", ""]) {
    assert.equal(isSnsPostUrl(u), false, u);
  }
});

test("maskSnsUrls: 文の中のSNSの投稿のURLだけを伏せ、ほかの文とURLは残す", () => {
  const how = "話題作: ジオード割り（https://x.com/someone/status/123）。参考 https://example.com/a。この作品にあって #78 にないもの: 演出";
  const out = maskSnsUrls(how);
  assert.ok(!out.includes("x.com"));
  assert.ok(!out.includes("someone"));
  assert.ok(out.includes(`（${SNS_HIDDEN}）`));
  assert.ok(out.includes("https://example.com/a"));
  assert.ok(out.includes("この作品にあって #78 にないもの: 演出"));
  assert.equal(maskSnsUrls("URLなし"), "URLなし");
});

test("maskSnsUrls: 大文字のスキームと、区切り記号のあとに続く文", () => {
  for (const u of ["HTTPS://x.com/someone/status/123", "Https://x.com/someone/status/123", "hTtP://twitter.com/a/status/1"]) {
    const out = maskSnsUrls(`見て ${u} です`);
    assert.equal(out, `見て ${SNS_HIDDEN} です`, u);
  }
  assert.equal(maskSnsUrls("<https://x.com/someone/status/123>を参照"), `<${SNS_HIDDEN}>を参照`);
  assert.equal(maskSnsUrls("「https://x.com/someone/status/123」を参照"), `「${SNS_HIDDEN}」を参照`);
  assert.equal(maskSnsUrls('"https://x.com./someone/status/123"を参照'), `"${SNS_HIDDEN}"を参照`);
  assert.equal(maskSnsUrls("<https://example.com/a>を参照"), "<https://example.com/a>を参照");
});

test("maskSnsUrls: 全角の括弧のすぐあとに続く文は残す", () => {
  assert.equal(maskSnsUrls("〈https://x.com/someone/status/123〉を参照"), `〈${SNS_HIDDEN}〉を参照`);
  assert.equal(maskSnsUrls("【https://x.com/someone/status/123】を参照"), `【${SNS_HIDDEN}】を参照`);
  assert.equal(maskSnsUrls("《https://x.com/someone/status/123》を参照"), `《${SNS_HIDDEN}》を参照`);
  assert.equal(maskSnsUrls("［https://x.com/someone/status/123］を参照"), `［${SNS_HIDDEN}］を参照`);
  assert.equal(maskSnsUrls("〈https://example.com/a〉を参照"), "〈https://example.com/a〉を参照");
});

test("maskSnsUrls: URLの中の対応の取れた半角の括弧はURLの一部、外を囲む括弧は残す", () => {
  assert.equal(maskSnsUrls("見て https://x.com/someone/status/123?label=(someone) です"), `見て ${SNS_HIDDEN} です`);
  assert.equal(maskSnsUrls("(https://x.com/someone/status/123?label=(someone))を参照"), `(${SNS_HIDDEN})を参照`);
  assert.equal(maskSnsUrls("(https://x.com/someone/status/123)を参照"), `(${SNS_HIDDEN})を参照`);
  assert.equal(maskSnsUrls("[https://x.com/a/status/1?q=[b]]を参照"), `[${SNS_HIDDEN}]を参照`);
  assert.equal(maskSnsUrls("参考 https://example.com/a_(b)。次"), "参考 https://example.com/a_(b)。次");
  assert.equal(maskSnsUrls("見て https://x.com/someone/status/123. 次"), `見て ${SNS_HIDDEN}. 次`);
});

test("maskSnsUrls: 括弧で囲んだURLが空白なしに続いても、2つ目以降のSNSの投稿を伏せる", () => {
  assert.equal(maskSnsUrls("(https://example.com/a)(https://x.com/a/status/1)"), `(https://example.com/a)(${SNS_HIDDEN})`);
  assert.equal(maskSnsUrls("参考(https://example.com/a)と話題作(https://x.com/someone/status/123)"), `参考(https://example.com/a)と話題作(${SNS_HIDDEN})`);
  assert.equal(maskSnsUrls("[https://example.com](https://x.com/someone/status/123)"), `[https://example.com](${SNS_HIDDEN})`);
  assert.equal(maskSnsUrls("(https://x.com/a/status/1)(https://bsky.app/profile/a/post/x)と"), `(${SNS_HIDDEN})(${SNS_HIDDEN})と`);
});

test("maskSnsUrls: ホスト名の全角のドットと、パスやクエリの全角の英数字", () => {
  assert.equal(maskSnsUrls("見て https://x。com/a/status/1 です"), `見て ${SNS_HIDDEN} です`);
  assert.equal(maskSnsUrls("見て https://x．com/a/status/1 です"), `見て ${SNS_HIDDEN} です`);
  assert.equal(maskSnsUrls("見て https://x.com/a/status/1?label=ＡＢＣ です"), `見て ${SNS_HIDDEN} です`);
  assert.equal(maskSnsUrls("見て https://x.com。次"), `見て ${SNS_HIDDEN}。次`);
  assert.equal(maskSnsUrls("参考 https://example.com。次"), "参考 https://example.com。次");
});

test("maskSnsUrls: 曲がった引用符で囲んだURLのあとに続く文は残す", () => {
  assert.equal(maskSnsUrls("“https://x.com/a/status/1”を参照"), `“${SNS_HIDDEN}”を参照`);
  assert.equal(maskSnsUrls("‘https://x.com/a/status/1’を参照"), `‘${SNS_HIDDEN}’を参照`);
  assert.equal(maskSnsUrls("“https://example.com/a”を参照"), "“https://example.com/a”を参照");
});
