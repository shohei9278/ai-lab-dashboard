// どこから来たか（流入元）を分け、流入元ごとにページの中でどこまで進んだかを数える
// - SNSの投稿ごとの専用リンク（?s=…）から来た人は、その投稿の場所（X・Threads・Bluesky）にする
//   （Threads から来た人は、来た元のページが facebook.com と記録されるため、専用リンクを優先する）
// - 専用リンクがないときだけ、来た元のページ（referrer）のサイトで分ける。サイト名だけを使い、URLの残りは保存も表示もしない

// home: ホーム画面に置いたツールのアイコンから開いた（?s=home。lp-site の toolApp.ts）
export type ChannelKey = "x" | "threads" | "bluesky" | "index" | "home" | "search" | "meta" | "site" | "direct" | "other";
export const CHANNEL_LABEL: Record<ChannelKey, string> = {
  x: "X", threads: "Threads", bluesky: "Bluesky", index: "公開サイトの一覧", home: "ホーム画面のアイコン", search: "検索",
  meta: "Facebook・Instagram", site: "公開サイトの中", direct: "直接・不明", other: "ほかのサイト",
};

export type View = { version: number; visitor_id: string; source?: string | null; referrer?: string | null; ua_kind?: string | null };
export type Event = { version: number; visitor_id: string; name?: string; detail?: string };
export type Conv = { version: number; visitor_id?: string | null };
export type ChannelStep = { key: string; label: string };
export type ChannelRow = { key: ChannelKey; label: string; host?: string; visitors: number; steps: Record<string, number> };

export const hostOf = (referrer?: string | null): string | null => {
  if (!referrer) return null;
  try {
    return new URL(referrer).hostname.replace(/^www\./, "").toLowerCase() || null;
  } catch {
    return null;
  }
};

const has = (host: string, ...names: string[]) => names.some((n) => host === n || host.endsWith(`.${n}`));

// 公開サイトのURL（12/20 に hitoride.vercel.app から hitoride.app に移した）。前のURLから来た記録も、設定の URL を変える前後も、公開サイトの中として数える
export const SITE_HOSTS = ["hitoride.app", "hitoride.vercel.app"];

export function channelOf(view: Pick<View, "source" | "referrer">, postPlatform: Map<string, string>, siteHost?: string | null): { key: ChannelKey; host?: string } {
  if (view.source === "index") return { key: "index" };
  if (view.source === "home") return { key: "home" };
  // ほかのページの下の「ほかのツール」から来た人（?s=related）
  if (view.source === "related") return { key: "site" };
  const platform = view.source ? postPlatform.get(view.source) : undefined;
  if (platform === "x" || platform === "threads" || platform === "bluesky") return { key: platform };
  const host = hostOf(view.referrer);
  if (!host) return { key: "direct" };
  if ((siteHost && host === siteHost) || SITE_HOSTS.includes(host)) return { key: "site" };
  if (has(host, "t.co", "x.com", "twitter.com")) return { key: "x" };
  if (has(host, "threads.net", "threads.com")) return { key: "threads" };
  if (has(host, "bsky.app")) return { key: "bluesky" };
  if (has(host, "facebook.com", "instagram.com")) return { key: "meta" };
  if (/(^|\.)google\.|(^|\.)bing\.com$|(^|\.)yahoo\.|(^|\.)duckduckgo\.com$|(^|\.)ecosia\.org$/.test(host)) return { key: "search" };
  return { key: "other", host };
}

export const channelSteps = (isTool: boolean): ChannelStep[] => isTool
  ? [{ key: "tool_view", label: "ツールが画面に入った" }, { key: "conv", label: "ツールを操作した" }]
  : [{ key: "half", label: "半分まで読んだ" }, { key: "cta", label: "登録ボタンを押した" }, { key: "conv", label: "事前登録した" }];

// 版ごとに、流入元ごとの人数と、各段まで進んだ人数を数える。1人の流入元は、その版で最初に来たときのもの
// （views は記録の番号順＝来た順に渡すこと。取り込みは id の昇順で読んでいる）
export function channelStats(views: View[], events: Event[], conv: Conv[], postPlatform: Map<string, string>, isTool: boolean, siteHost?: string | null): Map<number, ChannelRow[]> {
  const out = new Map<number, ChannelRow[]>();
  const versions = [...new Set(views.map((v) => v.version))];
  for (const version of versions) {
    const first = new Map<string, { key: ChannelKey; host?: string }>();
    for (const v of views) if (v.version === version && !first.has(v.visitor_id)) first.set(v.visitor_id, channelOf(v, postPlatform, siteHost));
    const reached: Record<string, Set<string>> = {
      tool_view: new Set(events.filter((e) => e.version === version && e.name === "section_view" && e.detail === "tool").map((e) => e.visitor_id)),
      half: new Set(events.filter((e) => e.version === version && e.name === "scroll_depth" && Number(e.detail) >= 50).map((e) => e.visitor_id)),
      cta: new Set(events.filter((e) => e.version === version && e.name === "cta_click").map((e) => e.visitor_id)),
      conv: new Set(conv.filter((c) => c.version === version && c.visitor_id).map((c) => c.visitor_id as string)),
    };
    const rows = new Map<string, ChannelRow>();
    for (const [visitor, ch] of first) {
      const id = ch.key === "other" ? `other:${ch.host}` : ch.key;
      const row = rows.get(id) ?? { key: ch.key, label: ch.key === "other" ? ch.host! : CHANNEL_LABEL[ch.key], host: ch.host, visitors: 0, steps: {} };
      row.visitors++;
      for (const s of channelSteps(isTool)) if (reached[s.key].has(visitor)) row.steps[s.key] = (row.steps[s.key] ?? 0) + 1;
      rows.set(id, row);
    }
    out.set(version, [...rows.values()].sort((a, b) => b.visitors - a.visitors));
  }
  return out;
}

// 日ごと・流入元ごとの訪問者と、その日に利用・登録した人（提案箱 #155。毎日の計画で、跳ねた日にどこから来たかを見分けるため）
// 1人の流入元は、その日に最初に来たときのもの（版はまたいで数える）。views は来た順に渡すこと
// kinds: 端末の種類（lp_views.ua_kind。lp-site の botUa.ts の uaKind）の内訳。全種類と人数を多い順に残す（上位を選ぶのは、案件・サイトをまとめたあと。PR #569 のレビューの指摘）
// 種類の記録がない訪問・uaKind が出さない値の訪問は数えない（不明として扱う。提案箱 #286。人でない読み込みを見分けるため）
export const KIND_TOP = 3;
// uaKind が出す値（「端末-ブラウザ」）。ほかの値は、計画のAIへの材料に入れない（外の記録の文字列をそのまま渡さないため。PR #569 のレビューの指摘）
const UA_KIND = /^(ios|android|windows|mac|chromeos|linux|other)-(edge|firefox|webview|chrome|safari|other)$/;
export const isUaKind = (k: unknown): k is string => typeof k === "string" && UA_KIND.test(k);
export type ChannelDay = { day: string; channel: ChannelKey; host: string; visitors: number; conv: number; kinds: [string, number][] };
export const topKinds = (counts: Map<string, number>, n = KIND_TOP): [string, number][] =>
  [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
export function channelDays(views: (View & { day: string })[], conv: (Conv & { day: string })[], postPlatform: Map<string, string>, siteHost?: string | null): ChannelDay[] {
  const first = new Map<string, { key: ChannelKey; host?: string; kind?: string | null }>();
  for (const v of views) {
    const k = `${v.day}|${v.visitor_id}`;
    if (!first.has(k)) first.set(k, { ...channelOf(v, postPlatform, siteHost), kind: v.ua_kind });
  }
  const converted = new Set(conv.filter((c) => c.visitor_id).map((c) => `${c.day}|${c.visitor_id}`));
  const rows = new Map<string, ChannelDay & { counts: Map<string, number> }>();
  for (const [k, ch] of first) {
    const day = k.slice(0, k.indexOf("|"));
    const host = ch.key === "other" ? ch.host ?? "" : "";
    const id = `${day}|${ch.key}|${host}`;
    const row = rows.get(id) ?? { day, channel: ch.key, host, visitors: 0, conv: 0, kinds: [], counts: new Map<string, number>() };
    row.visitors++;
    if (converted.has(k)) row.conv++;
    if (isUaKind(ch.kind)) row.counts.set(ch.kind, (row.counts.get(ch.kind) ?? 0) + 1);
    rows.set(id, row);
  }
  return [...rows.values()].map(({ counts, ...r }) => ({ ...r, kinds: topKinds(counts, Infinity) }));
}

// 来訪者には、ほかのサイトの名前を出さずに1行にまとめる（個人のサイトの名前が出ないように）
export function maskChannels(rows: ChannelRow[]): ChannelRow[] {
  const others = rows.filter((r) => r.key === "other");
  if (!others.length) return rows;
  const merged: ChannelRow = { key: "other", label: CHANNEL_LABEL.other, visitors: 0, steps: {} };
  for (const r of others) {
    merged.visitors += r.visitors;
    for (const [k, n] of Object.entries(r.steps)) merged.steps[k] = (merged.steps[k] ?? 0) + n;
  }
  return [...rows.filter((r) => r.key !== "other"), merged].sort((a, b) => b.visitors - a.visitors);
}
