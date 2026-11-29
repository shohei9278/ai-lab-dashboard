import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";

// 外部の API の提供元を、公開サイトのサーバーから呼ぶ（/api/tool-api。docs/design-tool-limits.md の ②）
// - つなぐ先は公開の住所だけ。ホスト名を引いた住所が1つでも内向き（ループバック・プライベート・リンクローカルなど）なら呼ばない
// - 確かめた住所に、そのままつなぐ（確かめたあとに DNS が変わって、別の住所につながらないように）。TLS の名前はホスト名のまま確かめる
// - GET だけ。別の場所へ移る応答（リダイレクト）は追わない。待つ長さと応答の大きさに上限を付ける
// server-only を読み込まない（テストから呼ぶため）。呼ぶのは /api/tool-api だけ

// 送ったか（提供元に届いたかもしれないか）。送る前に止まったときだけ false（お金の枠を戻してよい）
export class ApiFetchError extends Error {
  constructor(readonly sent: boolean, readonly kind: string) { super(`外部の API を呼べませんでした（${kind}）`); }
}

// 内向き・特別な用途の住所（ここにつなぐ住所は呼ばない）
// IPv4 と IPv6 で別の一覧にする（1つの一覧だと、IPv4 の住所が IPv6 の ::ffff:0:0/96 に当たり、公開の住所まで止めてしまう）
const blocked = new net.BlockList();
const blocked6 = new net.BlockList();
for (const [a, p] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked6.addSubnet(a, p, "ipv6");

// IPv6 は、公開の通信に使う範囲（2000::/3）だけを通し、その中の特別な用途の範囲を止める（並べていない予約の範囲を通さない。PR #252 の ai-review の指摘）
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");
blocked6.addSubnet("3fff::", 20, "ipv6"); // 文書用

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
  return false;
}

export type ApiFetchResult = { status: number; contentType: string; body: string };
export type ApiFetchOptions = { timeoutMs: number; maxBytes: number; lookup?: (host: string) => Promise<{ address: string; family: number }[]> };

export async function fetchApi(url: string, headers: Record<string, string>, opts: ApiFetchOptions): Promise<ApiFetchResult> {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new ApiFetchError(false, "not-https");
  const started = Date.now();
  let addrs: { address: string; family: number }[];
  // 名前を引く間も、全体の期限に入れる（間に合わなければ送っていないとして止め、あとで引けてもつながない。PR #252 の ai-review の指摘）
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    addrs = await Promise.race([
      (opts.lookup ?? ((h) => dns.lookup(h, { all: true, verbatim: true })))(u.hostname),
      new Promise<never>((_, no) => { dnsTimer = setTimeout(() => no(new ApiFetchError(false, "timeout")), opts.timeoutMs); }),
    ]);
  } catch (e) {
    throw e instanceof ApiFetchError ? e : new ApiFetchError(false, "dns");
  } finally {
    clearTimeout(dnsTimer);
  }
  if (!addrs.length || !addrs.every((a) => isPublicAddress(a.address))) throw new ApiFetchError(false, "private-address");
  const target = addrs[0];
  const left = opts.timeoutMs - (Date.now() - started);
  if (left <= 0) throw new ApiFetchError(false, "timeout");
  return new Promise<ApiFetchResult>((resolve, reject) => {
    let sent = false;
    let size = 0;
    const chunks: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const fail = (kind: string) => { clearTimeout(timer); reject(new ApiFetchError(sent, kind)); };
    let req: ReturnType<typeof https.request>;
    // 呼ぶ準備がその場で失敗したら（ヘッダーに使えない文字がある など）、送っていないとして止める（タイマーは始めない。PR #252 の ai-review の指摘）
    try {
      req = https.request({
      hostname: u.hostname,
      servername: u.hostname,
      port: 443,
      path: `${u.pathname}${u.search}`,
      method: "GET",
      headers: { accept: "application/json", "user-agent": "hitoride-tool-api", ...headers },
      // 確かめた住所にだけつなぐ（ここで DNS を引き直さない）
      lookup: ((_h: string, o: { all?: boolean } | undefined, cb: (e: Error | null, a: string | { address: string; family: number }[], f?: number) => void) => {
        if (o?.all) cb(null, [{ address: target.address, family: target.family }]);
        else cb(null, target.address, target.family);
      }) as never,
      agent: false,
      }, (res) => {
      const status = res.statusCode ?? 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > opts.maxBytes) { req.destroy(); fail("too-large"); return; }
        chunks.push(c);
      });
      res.on("end", () => { clearTimeout(timer); resolve({ status, contentType: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks).toString("utf8") }); });
      res.on("error", () => fail("response"));
      });
    } catch {
      fail("request-build");
      return;
    }
    // 待つ長さは、つなぐところから読み終わるまでの全部で数える（途中で少しずつ届き続けても、期限で切る）。準備ができてから始める
    timer = setTimeout(() => { req.destroy(); fail("timeout"); }, left);
    // TLS のつなぎ込みが終わったら、送ったものとみなす（そのあとの失敗は、お金がかかったか分からない）
    // つながっただけ・証明書の確かめで失敗したときは、まだ GET を送っていない（PR #252 の ai-review の指摘）
    req.on("socket", (s) => { s.once("secureConnect", () => { sent = true; }); });
    req.on("error", () => fail("request"));
    req.end();
  });
}
