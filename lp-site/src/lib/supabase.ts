import "server-only";
import { createClient } from "@supabase/supabase-js";

// 秘密のキーはサーバー側だけで使う（ブラウザには渡さない）
export function supabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY を設定してください");
  return createClient(url, key, { auth: { persistSession: false } });
}

import { normalizeLp, type Lp } from "@/lp/content";
import { withPlays } from "@/lp/playsLabel";
import { toolAiSpecOf, type ToolAiSpec } from "@/lp/toolAi";
import { toolApiSpecOf } from "@/lp/toolApi";
import { hasGuide } from "@/lp/guide";
import { toolAssetsViaSite } from "@/lp/assetProxy";
import { SITE_URL } from "@/lib/site";

export type LpRow = { slug: string; project_id: number; version: number; title: string; content: Lp; status: "published" | "closed" };

export async function getLp(slug: string): Promise<LpRow | null> {
  if (!/^[a-z0-9-]{1,40}$/.test(slug)) return null;
  const { data, error } = await supabase().from("lps").select("*").eq("slug", slug).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const row = data as LpRow;
  // ツールの素材は、Supabase から直接ではなく、このサイトの住所から読む（12/31。assetProxy.ts）
  return { ...row, content: toolAssetsViaSite(normalizeLp(row.content), process.env.SUPABASE_URL, SITE_URL) };
}

// category: 一覧のカテゴリ（ダッシュボードが公開の中身に入れたもの。categories.ts。ないものもある）
// playsText: カードに出す遊んだ人数（100人以上だけ丸めた文。playsLabel.ts）・popularRank: 人気順の順位（1から）
// 実数はブラウザに渡さない（少ない作品の人数を出さず、丸めて出すと決めたため。PR #483 の ai-review の指摘）。表がない・まだ数えていないときは付けない
export type ListedPage = { slug: string; title: string; version: number; sub: string | null; category?: string | null; project_id?: number; playsText?: string | null; popularRank?: number };

// 公開中のページの一覧（トップページ用）。動くツールと事前登録のページに分ける。ツール本体のHTMLは重いので読まない
export async function listPages(): Promise<{ tools: ListedPage[]; lps: ListedPage[] }> {
  const published = () => supabase().from("lps").select("slug, title, version, project_id, sub:content->>subheadline, category:content->>category").eq("status", "published");
  const [tools, lps] = await Promise.all([
    published().not("content->tool", "is", null).order("project_id", { ascending: false }),
    published().is("content->tool", null).order("project_id", { ascending: false }),
  ]);
  if (tools.error) throw tools.error;
  if (lps.error) throw lps.error;
  const toolRows = (tools.data ?? []) as unknown as ListedPage[];
  return { tools: withPlays(toolRows, await playStatsBySlug(toolRows.map((t) => t.slug))), lps: (lps.data ?? []) as unknown as ListedPage[] };
}

// 遊び方・解説のページがある、公開中のツール（サイトマップとトップの一覧用。lp/guide.ts の hasGuide と同じ決まりで選ぶ）
// ツール本体の HTML は重いので読まず、決まりに要る部分だけを読む。読めないときは空にする（サイトマップ・一覧そのものは止めない）
export async function listGuides(): Promise<{ slug: string; title: string }[]> {
  try {
    const { data, error } = await supabase().from("lps")
      .select("slug, title, short:content->short, steps:content->steps, features:content->features, faq:content->faq")
      // ツールがない行は、キーがないときも JSON の null のときも除く（->> は JSON の null を SQL の NULL にする。解説ページの hasGuide と合わせる。PR #505 の ai-review の指摘）
      .eq("status", "published").not("content->>tool", "is", null).order("project_id", { ascending: false });
    if (error || !data) return [];
    const arr = (v: unknown) => (Array.isArray(v) ? v : []);
    return (data as { slug: string; title: string; short: unknown; steps: unknown; features: unknown; faq: unknown }[])
      .filter((r) => hasGuide({ tool: { html: "", shareText: "" }, short: r.short === true, steps: arr(r.steps), features: arr(r.features), faq: arr(r.faq) }))
      .map((r) => ({ slug: r.slug, title: r.title }));
  } catch {
    return [];
  }
}

// ツールごとの遊んだ人数（lp_stats）。一覧に出すツールの slug だけを、分けて読む（Supabase が一度に返す数の上限で切られないように。PR #483 の ai-review の指摘）
// 表をまだ作っていない・読めないときは空にする（一覧は人数なし・新着順だけで出す。一覧そのものは止めない）
const STATS_CHUNK = 200;
async function playStatsBySlug(slugs: string[]): Promise<Map<string, { plays: number; plays7d: number }>> {
  const out = new Map<string, { plays: number; plays7d: number }>();
  try {
    for (let i = 0; i < slugs.length; i += STATS_CHUNK) {
      const { data, error } = await supabase().from("lp_stats").select("slug, plays_total, plays_7d").in("slug", slugs.slice(i, i + STATS_CHUNK));
      if (error || !data) return new Map();
      for (const r of data as { slug: string; plays_total: number; plays_7d: number }[]) out.set(r.slug, { plays: Number(r.plays_total) || 0, plays7d: Number(r.plays_7d) || 0 });
    }
    return out;
  } catch {
    return new Map();
  }
}

// その場で AI を呼ぶツールの、人が承認した AI への指示（公開中の今の版のものだけ。なければ null）
// 指示の本文は、ここ（公開サイトのサーバー）でだけ読む。getLp（画面に渡す中身）は長さの上限だけを残すので使わない（toolAi.ts）
export async function getToolAiSpec(slug: string, version: number): Promise<ToolAiSpec | null> {
  if (!/^[a-z0-9-]{1,40}$/.test(slug) || !Number.isInteger(version)) return null;
  const { data, error } = await supabase().from("lps").select("version, status, ai:content->tool->ai").eq("slug", slug).maybeSingle();
  if (error) throw error;
  const row = data as { version: number; status: string; ai: unknown } | null;
  if (!row || row.status !== "published" || row.version !== version) return null;
  const spec = toolAiSpecOf(row.ai);
  return typeof spec === "string" ? null : spec;
}

// 承認した外部の API の送り先（プライバシーポリシーに並べる。docs/design-tool-limits.md の ②）。提供元・ホスト・目的・送る情報の組み合わせごとに1つ
// 承認すれば載り、取り消せば消える（ダッシュボードが承認のときに tool_api_specs に書く）。読めなければ投げる（呼ぶ側で、読めなかったことを書く）
export type ApprovedApiDest = { provider: string; host: string; purpose: string; sends: string };
// Supabase が一度に返す数には上限があるので、案件と名前の順に、最後に読んだものの次から分けて全部読む（何件目からで読むと、途中の取り消しで読み飛ばす）
// 途中で読めなければ投げる（途中までの一覧は出さない。PR #252 の ai-review の指摘）
const API_LIST_PAGE = 500;
const API_NAME_RE = /^[a-z][a-z0-9_]{1,29}$/;
export async function listApprovedApis(): Promise<ApprovedApiDest[]> {
  const rows: { project_id: number; name: string; spec: unknown }[] = [];
  let last: { project_id: number; name: string } | null = null;
  for (;;) {
    let q = supabase().from("tool_api_specs").select("project_id, name, spec").order("project_id").order("name").limit(API_LIST_PAGE);
    if (last) {
      if (!Number.isSafeInteger(last.project_id) || !API_NAME_RE.test(last.name)) throw new Error("tool_api_specs の行の形が違います");
      q = q.or(`project_id.gt.${last.project_id},and(project_id.eq.${last.project_id},name.gt.${last.name})`);
    }
    const { data, error } = await q;
    if (error) throw error;
    const page = (data ?? []) as { project_id: number; name: string; spec: unknown }[];
    // 次に読むものが0件になるまで読む（Supabase の設定で、一度に返す数が頼んだ数より少なくても読み終えない。PR #252 の ai-review の指摘）
    if (!page.length) break;
    rows.push(...page);
    last = page[page.length - 1];
  }
  const seen = new Set<string>();
  const out: ApprovedApiDest[] = [];
  for (const r of rows) {
    const s = toolApiSpecOf(r.spec);
    if (typeof s === "string") continue;
    const d = { provider: s.provider, host: new URL(s.url).hostname, purpose: s.purpose, sends: s.sends };
    const k = JSON.stringify(d);
    if (!seen.has(k)) { seen.add(k); out.push(d); }
  }
  return out;
}
