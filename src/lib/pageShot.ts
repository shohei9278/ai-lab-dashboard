import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { LookupFunction } from "node:net";
import { launchBrowser } from "./browser";

// 外の人の投稿にあるリンク先（話題の投稿で紹介されたツールなど）を開く。題名・説明・OGP画像を読み（safeGet）、ブラウザで最初の画面を1枚撮る（shootPage）
// 撮った画面は、まとめの AI に見せるだけで保存しない（話題の投稿の「画像は保存しない」決まり。12/4 に運営者が決めた）
// 知らない人のリンクを開くので、社内・手元のアドレスには通信しない。確かめるのは、名前ではなく実際につなぐアドレス
// - サーバー側の読み取り: つなぐときの名前の引き（lookup）で確かめ、リダイレクトも1段ずつ確かめ直す
// - ブラウザ: 手元に立てた中継（プロキシ）だけを通し、中継がつなぐ直前に確かめる（リダイレクト先・画像やスクリプトの読み込みも同じ。PR #312 の ai-review の指摘）

// 社内・手元のアドレスか（IPv4・IPv6 の決まった範囲）
export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    // IPv4 を IPv6 の形で書いたもの（::ffff:10.0.0.1）は、IPv4 として見る
    const v4 = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
    if (v4) return privateAddress(v4);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
  }
  return true;
}

// つないでよい行き先か（アドレスと番号）。ふだんは、社内・手元でないアドレスならよい。テストでは差し替える
export type Allow = (address: string, port: number) => boolean;
export const publicOnly: Allow = (address) => !privateAddress(address);

// 書き方として開いてよい URL か（http・https で、名前が社内・手元のものでない）。実際のアドレスは、つなぐときに確かめる
export function publicHttpUrl(u: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  return net.isIP(host) > 0 || host.includes(".");
}

const portOf = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

// 名前を引いて、つないでよいアドレスだけを返す（1つでもだめなアドレスがあれば、全部だめ）
// アドレスで書かれた行き先（127.0.0.1 など）では呼ばれないので、使う所でアドレスかどうかも確かめる
export function safeLookup(allow: Allow, port: number, resolve: typeof dns.lookup = dns.lookup): LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 4);
      const list = addresses as dns.LookupAddress[];
      if (!list.length || !list.every((a) => allow(a.address, port))) {
        const e = new Error(`社内・手元のアドレスにはつなぎません（${hostname}）`) as NodeJS.ErrnoException;
        e.code = "EBLOCKED";
        return callback(e, "", 4);
      }
      if (options?.all) return callback(null, list);
      callback(null, list[0].address, list[0].family);
    });
  }) as LookupFunction;
}

// 名前でもアドレスでも、つないでよいか（書き方と、引いたアドレスの両方を見る）
export async function okUrl(u: string, allow: Allow = publicOnly): Promise<boolean> {
  if (!publicHttpUrl(u) && allow === publicOnly) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return allow(host, portOf(url));
  return new Promise((ok) => safeLookup(allow, portOf(url))(host, {}, (err) => ok(!err)));
}

// 外のページを読む（リダイレクトは5段まで、1段ずつ確かめ直す。つなぐアドレスは名前の引きで確かめる。大きすぎる中身は切る）
export async function safeGet(u: string, opts: { allow?: Allow; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}): Promise<{ status: number; type: string; url: string; body: Buffer } | null> {
  const allow = opts.allow ?? publicOnly;
  const end = Date.now() + (opts.timeoutMs ?? 15_000);
  let url = u;
  for (let hop = 0; hop <= 5; hop++) {
    if (!(await okUrl(url, allow))) return null;
    const target = new URL(url);
    const res = await new Promise<{ status: number; type: string; location: string | null; body: Buffer } | null>((resolve) => {
      const lib = target.protocol === "https:" ? https : http;
      const req = lib.request(target, { method: "GET", headers: { "User-Agent": "Twitterbot/1.0", ...opts.headers }, lookup: safeLookup(allow, portOf(target)), timeout: Math.max(1, end - Date.now()) }, (r) => {
        const chunks: Buffer[] = [];
        let size = 0;
        r.on("data", (c: Buffer) => {
          size += c.length;
          if (size > (opts.maxBytes ?? 2_000_000)) return r.destroy();
          chunks.push(c);
        });
        r.on("close", () => resolve({ status: r.statusCode ?? 0, type: String(r.headers["content-type"] ?? ""), location: r.headers.location ?? null, body: Buffer.concat(chunks) }));
        r.on("error", () => resolve(null));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
      req.end();
    });
    if (!res) return null;
    if (res.status >= 300 && res.status < 400 && res.location) {
      try {
        url = new URL(res.location, url).toString();
      } catch {
        return null;
      }
      continue;
    }
    return { status: res.status, type: res.type, url, body: res.body };
  }
  return null;
}

// ブラウザ用の中継。つなぐ直前に、実際のアドレスを確かめる（HTTPS は CONNECT、HTTP はそのまま中継する）
export function startSafeProxy(allow: Allow = publicOnly): Promise<{ port: number; close: () => void }> {
  const server = http.createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (target.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    // アドレスで書かれた行き先は、名前の引き（lookup）を通らないので、ここで確かめる
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !allow(host, portOf(target))) {
      res.writeHead(403).end();
      return;
    }
    const up = http.request(target, { method: req.method, headers: req.headers, lookup: safeLookup(allow, portOf(target)) }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => { if (!res.headersSent) res.writeHead(403); res.end(); });
    req.pipe(up);
  });
  server.on("connect", (req, socket, head) => {
    const [host, p] = (req.url ?? "").split(/:(?=\d+$)/);
    const port = Number(p || 443);
    const h = (host ?? "").replace(/^\[|\]$/g, "");
    const fail = () => { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); };
    if (!h || !Number.isInteger(port)) return fail();
    if (net.isIP(h) && !allow(h, port)) return fail();
    const up = net.connect({ host: h, port, lookup: safeLookup(allow, port) }, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", fail);
    socket.on("error", () => up.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ port, close: () => { server.closeAllConnections?.(); server.close(); } });
    });
  });
}

// スマホの幅で開き、読み込みを待って最初の画面を撮る。全体で15秒まで（ブラウザの起動・待ち・撮影を含む）
// 開けない・行けない所・時間切れなら null（呼び出し元は撮れなかったとして扱う）
export async function shootPage(url: string, opts: { allow?: Allow; timeoutMs?: number } = {}): Promise<Buffer | null> {
  const allow = opts.allow ?? publicOnly;
  if (!(await okUrl(url, allow))) return null;
  const proxy = await startSafeProxy(allow);
  let browser: Awaited<ReturnType<typeof launchBrowser>> = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const deadline = new Promise<null>((ok) => { timer = setTimeout(() => ok(null), opts.timeoutMs ?? 15_000); });
  const work = (async () => {
    // 中継だけを通す（手元のアドレスも中継に回す）。WebRTC も中継を通らない通信はしない
    browser = await launchBrowser({ proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: "<-loopback>" }, args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });
    if (!browser) return null;
    // 起動している間に時間切れになったら、ここで閉じる（閉じ忘れたブラウザを残さない）
    if (over) return null;
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, locale: "ja-JP", acceptDownloads: false, serviceWorkers: "block" });
    const page = await ctx.newPage();
    const res = await page.goto(url, { waitUntil: "load", timeout: 12_000 }).catch(() => null);
    if (!res || !res.ok()) return null;
    await page.waitForTimeout(1500);
    return await page.screenshot({ type: "jpeg", quality: 70, timeout: 3000 });
  })().catch(() => null);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    over = true;
    clearTimeout(timer);
    // 起動の途中で時間切れになったときも、起動し終えたら閉じる（待たない）
    const close = () => (browser as Awaited<ReturnType<typeof launchBrowser>>)?.close().catch(() => {});
    void work.then(close);
    await close();
    proxy.close();
  }
}
