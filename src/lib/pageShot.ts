import dns from "node:dns/promises";
import net from "node:net";
import { launchBrowser } from "./browser";

// 外の人の投稿にあるリンク先（話題の投稿で紹介されたツールなど）を、ブラウザで開いて最初の画面を1枚撮る
// 撮った画面は、まとめの AI に見せるだけで保存しない（話題の投稿の「画像は保存しない」決まり。12/4 に運営者が決めた）
// 知らない人のリンクを開くので、ログインも保存もしない新しい枠で開き、社内・手元のアドレスには行かない（行き先がそうなるリンクも開かない）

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

// 開いてよい URL か（http・https で、名前が社内・手元のものでない）。名前が指すアドレスは okHost で確かめる
export function publicHttpUrl(u: string): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || /\.(localhost|local|internal|lan|home|corp)$/.test(host) || (!host.includes(".") && !net.isIP(host))) return false;
  return !net.isIP(host) || !privateAddress(host);
}

// 名前が指すアドレスが、すべて社内・手元のものでないか（名前で社内のアドレスを指すリンクを開かない）
const hostOk = new Map<string, Promise<boolean>>();
export function okHost(host: string, lookup: (h: string) => Promise<{ address: string }[]> = (h) => dns.lookup(h, { all: true })): Promise<boolean> {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(h)) return Promise.resolve(!privateAddress(h));
  let p = hostOk.get(h);
  if (!p) {
    p = lookup(h).then((rs) => rs.length > 0 && rs.every((r) => !privateAddress(r.address))).catch(() => false);
    hostOk.set(h, p);
    if (hostOk.size > 500) hostOk.delete(hostOk.keys().next().value!);
  }
  return p;
}

export async function okUrl(u: string): Promise<boolean> {
  return publicHttpUrl(u) && (await okHost(new URL(u).hostname));
}

// スマホの幅で開き、読み込みを待って最初の画面を撮る。開けない・行けない所なら null（呼び出し元は撮れなかったとして扱う）
export async function shootPage(url: string): Promise<Buffer | null> {
  if (!(await okUrl(url))) return null;
  const browser = await launchBrowser();
  if (!browser) return null;
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, locale: "ja-JP", acceptDownloads: false, serviceWorkers: "block" });
    // 途中の読み込み（リダイレクトの先・画像・スクリプトなど）も、行けない所には行かない
    await ctx.route("**/*", async (route) => {
      const u = route.request().url();
      if (!/^https?:/i.test(u) || (await okUrl(u))) await route.continue();
      else await route.abort();
    });
    const page = await ctx.newPage();
    const res = await page.goto(url, { waitUntil: "load", timeout: 15_000 }).catch(() => null);
    if (!res || !res.ok() || !(await okUrl(page.url()))) return null;
    await page.waitForTimeout(2000);
    return await page.screenshot({ type: "jpeg", quality: 70 });
  } catch {
    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}
