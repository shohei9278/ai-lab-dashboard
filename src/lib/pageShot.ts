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

// IPv6 を8つの16ビットの数に分ける（省略形「::」・末尾の IPv4 の書き方も読む）。読めなければ null
export function ipv6Words(ip: string): number[] | null {
  let x = ip.toLowerCase().replace(/%.*$/, "");
  const v4 = x.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    if (!net.isIPv4(v4[2])) return null;
    const [a, b, c, d] = v4[2].split(".").map(Number);
    x = `${v4[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h ? h.split(":") : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const words = [...head, ...Array(fill).fill("0"), ...tail].map((w) => (/^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN));
  return words.length === 8 && words.every((w) => Number.isInteger(w)) ? words : null;
}

// 社内・手元のアドレスか（IPv4・IPv6 の決まった範囲）
// IPv6 に IPv4 を埋め込んだ書き方（::ffff:7f00:1 のような16進も）は、取り出した IPv4 で判定する（PR #312 の ai-review の指摘）
export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    // 社内・手元・同じ線の中・共有（100.64/10）のほか、文書用・検証用・特別用の範囲も止める（PR #312 の ai-review の指摘）
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (!net.isIPv6(ip)) return true;
  const w = ipv6Words(ip);
  if (!w) return true;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zeros = (n: number) => w.slice(0, n).every((x) => x === 0);
  // ::ffff:a.b.c.d（IPv4 射影）・::ffff:0:a.b.c.d（IPv4 変換）・64:ff9b::a.b.c.d（NAT64）は、中の IPv4 で見る
  if (zeros(5) && w[5] === 0xffff) return privateAddress(v4(w[6], w[7]));
  if (zeros(4) && w[4] === 0xffff && w[5] === 0) return privateAddress(v4(w[6], w[7]));
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return privateAddress(v4(w[6], w[7]));
  const first = w[0];
  // 6to4（2002::/16）は、中の IPv4 で見る
  if (first === 0x2002) return privateAddress(v4(w[1], w[2]));
  // 外に届くことになっている範囲（2000::/3）だけを通す（社内・同じ線の中・同報・古いサイトローカルなどは、ここで全部止まる。PR #312 の ai-review の指摘）
  if ((first & 0xe000) !== 0x2000) return true;
  // その中の特別な範囲: 2001::/23（Teredo などの特別用）・2001:db8::/32 と 3fff::/20（文書用）
  if (first === 0x2001 && (w[1] < 0x200 || w[1] === 0xdb8)) return true;
  if (first === 0x3fff && w[1] < 0x1000) return true;
  return false;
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

// 外のページを読む（リダイレクトは5段まで、1段ずつ確かめ直す。つなぐアドレスは名前の引きで確かめる）
// 期限は、名前の確かめ・リダイレクト・中身の読み込みを通して1つ（少しずつ届き続けても打ち切る）。大きすぎる中身・途中で切れた中身は失敗にする（PR #312 の ai-review の指摘）
export async function safeGet(u: string, opts: { allow?: Allow; timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}): Promise<{ status: number; type: string; url: string; body: Buffer } | null> {
  const allow = opts.allow ?? publicOnly;
  const max = opts.maxBytes ?? 2_000_000;
  const st: { req: http.ClientRequest | null; over: boolean } = { req: null, over: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((ok) => {
    timer = setTimeout(() => {
      st.over = true;
      st.req?.destroy();
      ok(null);
    }, opts.timeoutMs ?? 15_000);
  });
  const run = async () => {
    let url = u;
    for (let hop = 0; hop <= 5; hop++) {
      if (st.over || !(await okUrl(url, allow)) || st.over) return null;
      const target = new URL(url);
      const res = await new Promise<{ status: number; type: string; location: string | null; body: Buffer } | null>((resolve) => {
        const lib = target.protocol === "https:" ? https : http;
        const req = lib.request(target, { method: "GET", headers: { "User-Agent": "Twitterbot/1.0", ...opts.headers }, lookup: safeLookup(allow, portOf(target)) }, (r) => {
          const chunks: Buffer[] = [];
          let size = 0;
          r.on("data", (c: Buffer) => {
            size += c.length;
            if (size > max) {
              resolve(null);
              r.destroy();
              return;
            }
            chunks.push(c);
          });
          // 最後まで届いたときだけ使う（途中で切れたら close だけが来るので失敗）
          r.on("end", () => resolve({ status: r.statusCode ?? 0, type: String(r.headers["content-type"] ?? ""), location: r.headers.location ?? null, body: Buffer.concat(chunks) }));
          r.on("close", () => resolve(null));
          r.on("error", () => resolve(null));
        });
        st.req = req;
        req.on("error", () => resolve(null));
        req.on("close", () => resolve(null));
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
  };
  try {
    return await Promise.race([run().catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
    st.over = true;
    st.req?.destroy();
  }
}

// ブラウザ用の中継。つなぐ直前に、実際のアドレスを確かめる（HTTPS は CONNECT、HTTP はそのまま中継する）
export function startSafeProxy(allow: Allow = publicOnly): Promise<{ port: number; close: () => void }> {
  // 中継している HTTP の行き先への頼みも覚えておき、ブラウザ側が切れたときや閉じるときに捨てる（PR #312 の ai-review の指摘）
  const upstreams = new Set<http.ClientRequest>();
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
    upstreams.add(up);
    up.on("close", () => upstreams.delete(up));
    up.on("error", () => { if (!res.headersSent) res.writeHead(403); res.end(); });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  // HTTPS の通り道（CONNECT）の両側の接続を覚えておく（HTTP のサーバーを閉じても、引き渡した接続は閉じないため。PR #312 の ai-review の指摘）
  const tunnels = new Set<net.Socket>();
  const track = (x: net.Socket) => { tunnels.add(x); x.on("close", () => tunnels.delete(x)); };
  server.on("connect", (req, socket: net.Socket, head) => {
    track(socket);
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
    track(up);
    // 片側が切れたら、もう片側も閉じる（つなぐ途中でブラウザが切った場合も）
    up.on("error", fail);
    up.on("close", () => socket.destroy());
    socket.on("error", () => up.destroy());
    socket.on("close", () => up.destroy());
  });
  // 待ち受けに失敗したら、撮れなかったとして呼び出し元に返す（error を受けないと、プロセスごと落ちる。PR #312 の ai-review の指摘）
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", () => {});
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () => {
          for (const x of tunnels) x.destroy();
          tunnels.clear();
          for (const x of upstreams) x.destroy();
          upstreams.clear();
          server.closeAllConnections?.();
          server.close();
        },
      });
    });
  });
}

// スマホの幅で開き、読み込みを待って最初の画面を撮る。全体で15秒まで（名前の確かめ・中継とブラウザの起動・待ち・撮影を含む。PR #312 の ai-review の指摘）
// 開けない・行けない所・時間切れなら null（呼び出し元は撮れなかったとして扱う）
export async function shootPage(url: string, opts: { allow?: Allow; timeoutMs?: number } = {}): Promise<Buffer | null> {
  const allow = opts.allow ?? publicOnly;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  let proxy: { port: number; close: () => void } | null = null;
  let browser: Awaited<ReturnType<typeof launchBrowser>> = null;
  const deadline = new Promise<null>((ok) => { timer = setTimeout(() => ok(null), opts.timeoutMs ?? 15_000); });
  const work = (async () => {
    if (!(await okUrl(url, allow)) || over) return null;
    proxy = await startSafeProxy(allow);
    if (over) return null;
    // 中継だけを通す（手元のアドレスも中継に回す）。WebRTC も中継を通らない通信はしない
    browser = await launchBrowser({ proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: "<-loopback>" }, args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] });
    // 起動している間に時間切れになったら、ここでやめる（閉じるのは下の close）
    if (!browser || over) return null;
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
    // 時間切れのあとに起動し終えたブラウザ・中継も閉じる（待たない）
    // 中継はすぐ閉じる（期限のあとに通信を続けさせない）。ブラウザの終了は待たずに裏で進め、呼び出し元には期限どおりに戻る（PR #312 の ai-review の指摘）
    const close = () => {
      (proxy as { close: () => void } | null)?.close();
      const b = browser as Awaited<ReturnType<typeof launchBrowser>>;
      if (b) void Promise.race([b.close(), new Promise((ok) => setTimeout(ok, 10_000))]).catch(() => {});
    };
    void work.then(close);
    close();
  }
}
