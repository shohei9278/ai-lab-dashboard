import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { importSiteFeedback } from "./outside";
import { createClient } from "@supabase/supabase-js";
import { dataDir, db, getSettings, type ProjectRow } from "./db";
import { attributePosts } from "./sns";
import { channelDays, channelStats, hostOf } from "./channels";
import { checkToolErrors, notifyPlayDepthMissing } from "./funnel";
import { autoRollback } from "./rollback";
import { jstToday, logEvent } from "./loop";
import { stripProvisional } from "./provisionalTitle";
import { addDays } from "./dayContext";
import { classifySiteCategory, isSiteCategory, type SiteCategory } from "./siteCategory";
import { aiAllowed, approvedGateSpec, recordAllowed, sharedAllowed } from "./toolAi";
import { usesToolRecord } from "../../lp-site/src/lp/toolRecord";
import { apiAllowedSpecs } from "./toolApiApproval";
import { usesToolApi } from "../../lp-site/src/lp/toolApi";

// 公開用LPサイト（Vercel）とデータ（Supabase）をつなぐ部分。
// Supabase の設定がなければ何もしない（今までどおり手入力・シミュレーションで動く）

export function publishingConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

export function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
}

export const slugOf = (projectId: number) => `p${projectId}`;

export function publicUrl(projectId: number): string | null {
  const base = getSettings().lpBaseUrl.replace(/\/+$/, "");
  return base ? `${base}/${slugOf(projectId)}` : null;
}

// 公開サイトの一覧のカテゴリ（動くツールだけ）。運営者が選んだものがあればそれ、なければ軽いAIの判定（まだなら、ここで選ばせる）
// 運営者が選んだ直後の値を使うよう、案件はデータベースから読み直す（呼んだ側が持っている行は、古いことがある）
// AIの判定に失敗したときは、そのまま投げる（公開するときは呼ぶ側で受け流し、そろえ直しでは失敗として数える。PR #99 の ai-review の指摘）
async function categoryFor(p: ProjectRow): Promise<SiteCategory | null> {
  const now = (db().prepare("SELECT * FROM projects WHERE id = ?").get(p.id) as ProjectRow | undefined) ?? p;
  if (now.kind !== "tool") return null;
  if (isSiteCategory(now.site_category)) return now.site_category;
  return classifySiteCategory(now);
}

// 公開する中身の、ツールに添えた決まり（その場で AI の指示・共有の保存の選択肢など。toolAi.ts）。人が承認した、今のツールのコードの決まりだけを入れる
// LP の中身（AIが書いたもの）に紛れた ai・shared・api は使わずに外す（許可は、ツールを作る流れからは変えられない。docs/design-tool-limits.md）
// api: そのツールで承認した外部の API の名前。人が承認した案件で、ツールが window.labApi を使うときだけ入れる（公開サイトの中継は、この名前と Supabase の承認の両方を見る）
// ツールの中身の形がおかしくても（html が文字列でない など）、紛れたものは先に外す（PR #240 の ai-review の指摘）
export function withToolAi<T extends { tool?: unknown }>(p: Pick<ProjectRow, "id" | "needs" | "needs_done">, content: T): T {
  if (!content.tool || typeof content.tool !== "object" || Array.isArray(content.tool)) return content;
  const { ai: _ai, shared: _shared, api: _api, record: _record, sharedFrom: _from, ...tool } = content.tool as Record<string, unknown>;
  void _from;
  void _record;
  void _ai;
  void _shared;
  void _api;
  if (typeof tool.html !== "string") return { ...content, tool };
  const ai = aiAllowed(p) ? approvedGateSpec("ai", p.id, tool.html) : undefined;
  const shared = sharedAllowed(p) ? approvedGateSpec("shared", p.id, tool.html) : undefined;
  const api = usesToolApi(tool.html) ? apiAllowedSpecs(p)?.map((s) => s.name) : undefined;
  // record: URLで呼び出せる記録。人が「済み」にした記録が要る案件で、ツールが window.labRecord を使うときだけ入れる（公開サイトの中継と Supabase の関数が、この印を見る）
  const record = recordAllowed(p) && usesToolRecord(tool.html);
  return { ...content, tool: { ...tool, ...(ai ? { ai } : {}), ...(shared ? { shared } : {}), ...(api?.length ? { api } : {}), ...(record ? { record: true } : {}) } };
}

// 共有の保存の決まりが同じか（選択肢・スコア・設問。並びの違いは見ない）
const sharedKey = (v: unknown): string | null => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as { choices?: unknown; score?: { order?: unknown; min?: unknown; max?: unknown }; polls?: { questions?: unknown; choices?: unknown } };
  return JSON.stringify([o.choices ?? null, o.score ? [o.score.order, o.score.min, o.score.max] : null, o.polls ? [o.polls.questions, o.polls.choices] : null]);
};
export const sameSharedSpec = (a: unknown, b: unknown): boolean => { const k = sharedKey(a); return k !== null && k === sharedKey(b); };

// 共有の記録を引き継ぐ版（12/16 に運営者が決めた。#86 は人が増えたところで新しい版に差し替えると、順位と人数が0に戻るところだった）
// 公開中の版と、共有の保存の決まりが同じなら、その版が引き継いでいる版（なければその版）を返す。違えば undefined（新しい版から数え直す）
// Supabase の関数（supabase/schema.sql の shared_bucket）が、公開の中身の tool.sharedFrom を見て、その版の記録を使う
export function sharedFromFor(prev: { version: number; content: unknown } | null, shared: unknown, version: number): number | undefined {
  if (!prev || !shared) return undefined;
  const ptool = (prev.content as { tool?: { shared?: unknown; sharedFrom?: unknown } } | null)?.tool;
  if (!ptool || !sameSharedSpec(ptool.shared, shared)) return undefined;
  const from = typeof ptool.sharedFrom === "number" && Number.isInteger(ptool.sharedFrom) && ptool.sharedFrom >= 1 && ptool.sharedFrom <= prev.version ? ptool.sharedFrom : prev.version;
  return from <= version ? from : undefined;
}

// 今のLPの版を公開する（すでに公開中なら新しい版に差し替える）
export async function publishLp(p: ProjectRow) {
  if (!publishingConfigured() || p.demo || !p.lp) return false;
  // 動くツールは、一覧のカードとシェア画像に本物の画面を使う。上げられなくても公開は止めない（イラストのカードのまま）
  const shot = await uploadToolShot(p, p.lp_version).catch(() => null);
  // 遊ぶ様子の動画がすでにある版は、バナーに使う遊んだ結果の画面も入れる（なければ、動画を作ったときに入れる。playCard.ts）。上げられなくても公開は止めない
  const play = await import("./playCard").then((m) => m.uploadPlayCard(p, p.lp_version)).catch(() => null);
  const category = await categoryFor(p).catch(() => null);
  // その場で AI の許可は、待つ処理（写真・カテゴリ）が終わったあとに案件を読み直して見る（待つ間に人の作業待ちへ戻されることがある。PR #240 の ai-review の指摘）
  const fresh = db().prepare("SELECT id, needs, needs_done FROM projects WHERE id = ?").get(p.id) as Pick<ProjectRow, "id" | "needs" | "needs_done"> | undefined;
  const built = withToolAi(fresh ?? { id: p.id, needs: null, needs_done: 0 }, { ...JSON.parse(p.lp), category, shot: shot ?? undefined, play: play ?? undefined });
  // 共有の保存を使うツールは、公開中の版と決まりが同じなら、記録を引き継ぐ（読めなければ引き継がずに公開する）
  const tool = built.tool as { shared?: unknown } | undefined;
  let content = built;
  if (tool?.shared) {
    // 引き継ぐのは、いま公開中の版からだけ（非公開にしたページの記録は持ち込まない。PR #452 の ai-review の指摘）
    const prev = await sb().from("lps").select("version, content").eq("slug", slugOf(p.id)).eq("status", "published").maybeSingle().then((r) => (r.error ? null : r.data), () => null);
    const from = sharedFromFor(prev as { version: number; content: unknown } | null, tool.shared, p.lp_version);
    if (from !== undefined) content = { ...built, tool: { ...tool, sharedFrom: from } };
  }
  const { error } = await sb().from("lps").upsert({
    slug: slugOf(p.id),
    project_id: p.id,
    version: p.lp_version,
    // 名前の「（仮）」は、公開サイトに出さない（provisionalTitle.ts。前に作った案件は、版を入れ直すまで名前に残っているため）
    title: stripProvisional(p.title),
    // 公開サイトの一覧のカテゴリも、中身に入れて渡す（表の列は増やさない）
    // AIの判定に失敗しても公開は止めない（カテゴリなしで公開し、次に起動したときのそろえ直しで、また選ばせる）
    // shot・play は、ここで上げた写真だけにする（LPを書いたAIの出力に紛れたものは使わない）
    content,
    status: "published",
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(`LPの公開に失敗しました: ${error.message}`);
  db().prepare("UPDATE projects SET public_slug = ?, public_version = ? WHERE id = ?").run(slugOf(p.id), p.lp_version, p.id);
  // 公開を待つ間に、この版の遊ぶ様子の動画ができていたら、バナーの画面を入れ直す（動画の側は、公開が決まる前の版には入れないため。PR #370 の ai-review の指摘）
  if (!play && p.kind === "tool") void import("./playCard").then((m) => m.syncPlayCard(p.id)).catch(() => undefined);
  return true;
}

// 公開中のページの、一覧のカテゴリだけを今のものにそろえる（中身の版は変えない）。変えたら true
// 運営者がカテゴリを選び直したときと、カテゴリを渡すようにする前に公開したページをそろえるときに使う
// 中身は丸ごと読んで書き戻すので、読んでから書くまでに新しい版が公開されると、古い中身で上書きしてしまう。
// そこで、読んだときの updated_at のままのときだけ書き換え（書き換えたら updated_at も進める）、変わっていたら読み直してもう1回だけやる（PR #99 の ai-review の指摘）
export async function syncSiteCategory(p: ProjectRow): Promise<boolean> {
  if (!publishingConfigured() || p.demo || !p.public_slug) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    // やり直すたびに、案件を読み直してカテゴリを決め直す（その間に運営者が選び直していたら、新しいほうを書く。PR #99 の ai-review の指摘）
    const category = await categoryFor(p);
    const { data, error } = await sb().from("lps").select("content, updated_at").eq("slug", p.public_slug).maybeSingle();
    if (error) throw new Error(`公開中のページを読めませんでした: ${error.message}`);
    if (!data) return false;
    const content = data.content as Record<string, unknown>;
    if ((content.category ?? null) === category) return false;
    const base = sb().from("lps").update({ content: { ...content, category }, updated_at: new Date().toISOString() }).eq("slug", p.public_slug);
    const up = await (data.updated_at === null ? base.is("updated_at", null) : base.eq("updated_at", data.updated_at)).select("slug");
    if (up.error) throw new Error(`一覧のカテゴリを変えられませんでした: ${up.error.message}`);
    if (up.data?.length) return true;
  }
  throw new Error("公開中のページが続けて書き換わったため、一覧のカテゴリを変えられませんでした（次に起動したときに、またそろえます）");
}

// 1件ずつ処理し、失敗しても残りを続ける（成功した件数と、失敗の件数・最初の理由を返す）
export async function eachSettled<T>(items: T[], fn: (item: T) => Promise<boolean>): Promise<{ changed: number; failed: number; firstError: string | null }> {
  let changed = 0, failed = 0;
  let firstError: string | null = null;
  for (const item of items) {
    try {
      if (await fn(item)) changed++;
    } catch (e) {
      failed++;
      firstError ??= e instanceof Error ? e.message : String(e);
    }
  }
  return { changed, failed, firstError };
}

// ---- 動くツールの本物の画面（一覧のカードとシェア画像に使う） ----

export type ToolShot = { url: string; width: number; height: number };

// 版の自動テストで撮った、何も押す前の1画面（firstShot）のファイル名
// 押したあとのページ全体の写真（screenshot）は、途中の画面が出ることがあるので使わない（運営者が決めた。最初の1画面を撮る前の版は、イラストのカードのまま）
// 紹介ページの確かめ（kind = "page"）で上書きされた版は、ツールの写真がないので使わない
export function toolShotFile(projectId: number, version: number): string | null {
  const row = db().prepare("SELECT test FROM lp_versions WHERE project_id = ? AND version = ? ORDER BY id DESC LIMIT 1").get(projectId, version) as { test: string | null } | undefined;
  if (!row?.test) return null;
  try {
    const t = JSON.parse(row.test) as { kind?: string; firstShot?: string };
    if (t.kind === "page") return null;
    const file = t.firstShot;
    return file && /^[a-z0-9_-]+\.png$/i.test(file) ? file : null;
  } catch {
    return null;
  }
}

// PNG の大きさ（先頭の IHDR から読む）。PNG でなければ null
export function pngSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

// その版のツールの写真を公開用の保存領域に上げて、場所と大きさを返す。ツールでない・写真がないときは null
// 同じ版でテストをやり直すと写真が変わるので、中身の短い要約を名前に入れて、古い写真が残って見えないようにする
export async function uploadToolShot(p: Pick<ProjectRow, "id" | "kind">, version: number): Promise<ToolShot | null> {
  if (p.kind !== "tool") return null;
  const file = toolShotFile(p.id, version);
  if (!file) return null;
  const full = path.join(dataDir("screenshots"), file);
  if (!fs.existsSync(full)) return null;
  const bytes = fs.readFileSync(full);
  const size = pngSize(bytes);
  if (!size) return null;
  const hash = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 8);
  const url = await uploadImage(`p${p.id}/v${version}-shot-${hash}.png`, bytes, "image/png");
  return { url, ...size };
}

// 公開したことのあるツールのページすべてのカテゴリをそろえる（サーバーを起動したあとに1回。件数は数十件まで）
// まだAIの判定がないツールは、ここで選ばせる（1件 約0.1円）
// 1件のAIの判定や書き換えに失敗しても、残りは続ける（PR #99 の ai-review の指摘）
export async function syncSiteCategories(): Promise<{ changed: number; failed: number; firstError: string | null }> {
  if (!publishingConfigured()) return { changed: 0, failed: 0, firstError: null };
  const rows = db().prepare("SELECT * FROM projects WHERE public_slug IS NOT NULL AND kind = 'tool' AND demo = 0").all() as ProjectRow[];
  return eachSettled(rows, syncSiteCategory);
}

// 撤退などで受付を終える（ページは「受付終了」の表示になる）
// 受付を終えたページを、公開に戻す（撤退で閉じたツールを、公開を残す決まりに合わせて戻すとき。loop.ts の reopenKeptTools）
// 戻せた（または前の見回りで戻していて、もう公開中）ときだけ true。公開サイトにその行がない・ほかの状態なら false（PR #493 の ai-review の指摘）
export async function reopenLp(p: ProjectRow) {
  if (!publishingConfigured() || !p.public_slug) return false;
  const { data, error } = await sb().from("lps").update({ status: "published", updated_at: new Date().toISOString() }).eq("slug", p.public_slug).eq("status", "closed").select("slug");
  if (error) throw new Error(`LPを公開に戻せませんでした: ${error.message}`);
  if (data?.length) return true;
  const now = await sb().from("lps").select("status").eq("slug", p.public_slug).maybeSingle();
  if (now.error) throw new Error(`LPの状態を読めませんでした: ${now.error.message}`);
  return (now.data as { status?: string } | null)?.status === "published";
}

export async function closeLp(p: ProjectRow) {
  if (!publishingConfigured() || !p.public_slug) return false;
  const { error } = await sb().from("lps").update({ status: "closed", updated_at: new Date().toISOString() }).eq("slug", p.public_slug);
  if (error) throw new Error(`LPの受付終了に失敗しました: ${error.message}`);
  return true;
}

// Supabase は1回に最大1000行しか返さないので、全部そろうまで続けて取る
type Row = { version: number; day: string; visitor_id: string; kind?: string; source?: string | null; referrer?: string | null; inapp?: string | null; ua_kind?: string | null; name?: string; detail?: string };
const COLUMNS = {
  lp_views: "version, day, visitor_id, source, referrer, inapp, ua_kind", signups: "version, day, visitor_id", tool_events: "version, day, visitor_id, kind",
  lp_events: "version, day, visitor_id, name, detail",
} as const;

// 訪問の取得で列がないと言われたとき、そのエラーが示す1列だけを外した列の一覧（外せる列がなければ null）。
// 列がないというエラー（Postgres の「column lp_views.x does not exist」・PostgREST の「Could not find the 'x' column」）のときだけ外し、
// 列名を含むほかのエラーでは外さない。1回のエラーで1つ外し、2つ欠けていれば2回目のエラーでもう1つ外す（PR #569 のレビューの指摘）
const OPTIONAL_COLUMNS = ["source", "referrer", "inapp", "ua_kind"];
export function missingColumnOf(message: string): string | null {
  const m = /column\s+(?:"?\w+"?\.)?"?(\w+)"?\s+does not exist/i.exec(message) ?? /Could not find the '(\w+)' column/i.exec(message);
  return m ? m[1] : null;
}
export function dropMissingColumn(columns: string, message: string): string | null {
  const missing = missingColumnOf(message);
  const cols = columns.split(",").map((c) => c.trim());
  if (!missing || !OPTIONAL_COLUMNS.includes(missing) || !cols.includes(missing)) return null;
  return cols.filter((c) => c !== missing).join(", ");
}

async function fetchAll(table: keyof typeof COLUMNS, slug: string, columns: string = COLUMNS[table]): Promise<Row[]> {
  const rows: Row[] = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const get = () => sb().from(table).select(columns).eq("slug", slug).order("id").range(from, from + page - 1);
    let { data, error } = await get();
    // 通信の一時的な失敗（fetch failed など）は、少し待って1回だけやり直す
    if (error && /fetch failed|network|timeout|ECONN|ETIMEDOUT/i.test(error.message)) {
      await new Promise((r) => setTimeout(r, 3000));
      ({ data, error } = await get());
    }
    if (error) {
      // 後から足した列（投稿ごとの計測 source・referrer、アプリの中のブラウザ inapp（提案箱 #108）、端末の種類 ua_kind（提案箱 #286））を
      // Supabase に追加する前でも、ほかの列は取り込む。外すのは、エラーで欠けていると分かった列だけ（PR #569 のレビューの指摘）
      const fewer = table === "lp_views" ? dropMissingColumn(columns, error.message) : null;
      if (fewer) return fetchAll(table, slug, fewer);
      throw new Error(`集計の取得に失敗しました（${table}）: ${error.message}`);
    }
    const got = (data ?? []) as unknown as Row[];
    rows.push(...got);
    if (got.length < page) return rows;
  }
}

// 公開ページの「ひとこと聞かせてください」に届いた声を取り込む（表をまだ作っていなければ何もしない）
async function syncFeedback(projectId: number, slug: string) {
  const last = (db().prepare("SELECT COALESCE(MAX(remote_id), 0) AS m FROM external_voices WHERE project_id = ? AND source = 'site'").get(projectId) as { m: number }).m;
  const { data, error } = await sb().from("feedback").select("id, version, choice, text, created_at").eq("slug", slug).gt("id", last).order("id").limit(500);
  if (error || !data?.length) return;
  importSiteFeedback(projectId, data as { id: number; version: number; choice: string; text: string | null; created_at: string }[]);
}

// 公開中のLPの訪問と成果（事前登録LPは登録、動くツールは使った人）を、日付と版ごとに数えてダッシュボードに取り込む
// 公開サイトの一覧（?s=index）から来た人の数と、そのうち登録・利用した人の数
export function indexCounts(views: { visitor_id: string; source?: string | null }[], conv: { visitor_id?: string | null }[]) {
  const visitors = new Set(views.filter((v) => v.source === "index").map((v) => v.visitor_id));
  const converted = new Set(conv.map((c) => c.visitor_id));
  return { visits: visitors.size, uses: [...visitors].filter((v) => converted.has(v)).length };
}

// 数字を取り込む案件: 公開している案件と、ページを公開のまま残して撤退したツール
// 撤退した案件は取り込まない（登録者のメールアドレスを消したあとも、それまでの数字を残すため）。
// ただし、ページを残して撤退したツール（public_kept）は取り込む。ページは公開のままで、ツールの記録（訪問・利用）には登録者のメールがなく、
// 眠っている作品の枠で宣伝したあとに伸びたら集客に戻す（dormant.ts の dormantSurges・loop.ts の reviveSurging）には、訪問が要る（提案箱 #247。前は撤退した日のまま増えず、戻せなかった）
export function metricsProjects(): ProjectRow[] {
  return db().prepare("SELECT * FROM projects WHERE public_slug IS NOT NULL AND demo = 0 AND (stage NOT IN ('killed', 'rejected') OR (stage = 'killed' AND public_kept = 1 AND kind = 'tool'))").all() as ProjectRow[];
}

// 公開サイトの一覧に出す遊んだ人数（12/18 に運営者が決めた。一覧のカードに100人以上だけ丸めて出し、「人気順」で並べる）
// total: 本当の数字の遊んだ人（日ごとの人数）の合計。d7: そのうち直近7日（日本時間の今日を含む）
export function playStats(projectId: number, today: string): { total: number; d7: number } {
  const r = db().prepare("SELECT COALESCE(SUM(signups), 0) AS total, COALESCE(SUM(CASE WHEN day >= ? AND day <= ? THEN signups ELSE 0 END), 0) AS d7 FROM metrics WHERE project_id = ? AND source = 'real'").get(addDays(today, -6), today, projectId) as { total: number; d7: number };
  return { total: r.total, d7: r.d7 };
}
// 公開サイトの Supabase に書き出す（lp_stats。supabase/2026-12-18-lp-stats.sql）
// 表をまだ作っていないときは、何もしない（一覧は人数なし・新着順だけで出る）。ほかの失敗は記録に残し、数字の取り込みは止めない
export async function writeLpStats(rows: { slug: string; plays_total: number; plays_7d: number }[]): Promise<void> {
  if (!rows.length) return;
  try {
    const now = new Date().toISOString();
    const { error } = await sb().from("lp_stats").upsert(rows.map((r) => ({ ...r, updated_at: now })), { onConflict: "slug" });
    if (!error) return;
    const missing = error.code === "42P01" || error.code === "PGRST205" || /lp_stats/.test(error.message) && /does not exist|could not find/i.test(error.message);
    if (!missing) logEvent(null, "system", "lp-stats-error", `公開サイトの一覧の遊んだ人数を書き出せませんでした: ${error.message.slice(0, 200)}`);
  } catch (e) {
    logEvent(null, "system", "lp-stats-error", `公開サイトの一覧の遊んだ人数を書き出せませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
}

export async function syncRealMetrics(): Promise<{ projects: number; visits: number; signups: number }> {
  if (!publishingConfigured()) return { projects: 0, visits: 0, signups: 0 };
  const projects = metricsProjects();
  let visits = 0;
  let signups = 0;
  const today = jstToday();
  const stats: { slug: string; plays_total: number; plays_7d: number }[] = [];
  try {
    for (const p of projects) {
      const slug = p.public_slug!;
      const views = await fetchAll("lp_views", slug);
      await syncFeedback(p.id, slug);
      const isTool = p.kind === "tool";
      const events = isTool ? await fetchAll("tool_events", slug) : [];
      const conv = isTool ? events.filter((e) => e.kind === "use") : await fetchAll("signups", slug);
      const shares = events.filter((e) => e.kind === "share");

      const agg = new Map<string, { day: string; version: number; visits: number; signups: number; shares: number }>();
      const bump = (r: { version: number; day: string }, field: "visits" | "signups" | "shares") => {
        const k = `${r.day}|${r.version}`;
        const a = agg.get(k) ?? { day: r.day, version: r.version, visits: 0, signups: 0, shares: 0 };
        a[field] += 1;
        agg.set(k, a);
      };
      views.forEach((r) => bump(r, "visits"));
      conv.forEach((r) => bump(r, "signups"));
      shares.forEach((r) => bump(r, "shares"));

      // 本物の数字は毎回まとめて入れ直す（広告費などの手入力の行はそのまま残す）
      const conn = db();
      conn.transaction(() => {
        conn.prepare("DELETE FROM metrics WHERE project_id = ? AND source = 'real'").run(p.id);
        const ins = conn.prepare("INSERT INTO metrics (project_id, day, visits, signups, shares, ad_spend_jpy, source, lp_version) VALUES (?, ?, ?, ?, ?, 0, 'real', ?)");
        for (const a of agg.values()) ins.run(p.id, a.day, a.visits, a.signups, a.shares, a.version);
      })();
      // 数字を入れ直したらすぐ、書き出す分に入れる（このあとの処理で止まっても、この作品の分は書き出す。PR #483 の ai-review の指摘）
      if (isTool) {
        const s = playStats(p.id, today);
        stats.push({ slug, plays_total: s.total, plays_7d: s.d7 });
      }
      attributePosts(p.id, views, conv);
      const fromIndex = indexCounts(views, conv);
      conn.prepare("UPDATE projects SET index_visits = ?, index_uses = ? WHERE id = ?").run(fromIndex.visits, fromIndex.uses, p.id);
      const funnelEvents = await syncFunnel(p.id, slug, views);
      // ページを残して撤退したツールは、数字を入れ直すだけにする（エラーの知らせ・前の版への自動の巻き戻しはしない。撤退した作品を直す・出し直すことはしないため）
      if (p.stage === "killed") {
        syncChannels(p, views, funnelEvents, conv);
        visits += views.length;
        signups += conv.length;
        continue;
      }
      checkToolErrors(p);
      // 新しく出した版でエラーが増えていたら、前の版に自動で戻す（rollback.ts）
      await autoRollback(db().prepare("SELECT * FROM projects WHERE id = ?").get(p.id) as ProjectRow, publishLp)
        .catch((e) => logEvent(p.id, "system", "rollback-error", `自動の巻き戻しの確かめに失敗: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
      syncChannels(p, views, funnelEvents, conv);
      visits += views.length;
      signups += conv.length;
    }
    // 遊びの深さの記録が届いていないツールがあれば、1日1回知らせる（提案箱 #265）
    try {
      notifyPlayDepthMissing(today);
    } catch (e) {
      logEvent(null, "system", "play-depth-missing-error", `遊びの深さの記録の見張りでエラー: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  } finally {
    // 途中で止まっても、取り込めた分は書き出す
    await writeLpStats(stats);
  }
  return { projects: projects.length, visits, signups };
}

// ページの中での動き（ボタン・入力開始・読んだ深さ・遊びの深さなど）を、版・イベントごとの人数にまとめて入れ直す
// 別の日にまた来た人（revisit）は、訪問の記録から数えて一緒に入れる
// 公開サイトの Supabase に lp_events の表をまだ作っていないときは、ページの中の動きは数えない
async function syncFunnel(projectId: number, slug: string, views: Row[]): Promise<Row[]> {
  let rows: Row[];
  try {
    rows = await fetchAll("lp_events", slug);
  } catch (e) {
    if (!/lp_events/.test(e instanceof Error ? e.message : "")) throw e;
    rows = [];
  }
  const people = funnelPeople(rows, views);
  const conn = db();
  conn.transaction(() => {
    conn.prepare("DELETE FROM lp_funnel WHERE project_id = ?").run(projectId);
    const ins = conn.prepare("INSERT INTO lp_funnel (project_id, version, name, detail, visitors) VALUES (?, ?, ?, ?, ?)");
    for (const [k, set] of people) {
      const [version, name, detail] = k.split("|");
      ins.run(projectId, Number(version), name, detail, set.size);
    }
  })();
  return rows;
}

// 版・イベント・細かい内容ごとの人（訪問者）。別の日にまた来た人は "revisit"（その版に2日以上来た人）
export function funnelPeople(events: { version: number; visitor_id: string; name?: string; detail?: string | null }[], views: { version: number; visitor_id: string; day: string }[]): Map<string, Set<string>> {
  const people = new Map<string, Set<string>>();
  const add = (k: string, v: string) => {
    if (!people.has(k)) people.set(k, new Set());
    people.get(k)!.add(v);
  };
  for (const r of events) add(`${r.version}|${r.name}|${r.detail ?? ""}`, r.visitor_id);
  const days = new Map<string, Set<string>>();
  for (const v of views) {
    const k = `${v.version}|${v.visitor_id}`;
    if (!days.has(k)) days.set(k, new Set());
    days.get(k)!.add(v.day);
  }
  for (const [k, d] of days) {
    if (d.size < 2) continue;
    const [version, visitor] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
    add(`${version}|revisit|`, visitor);
  }
  return people;
}

// どこから来たかを、版ごと・流入元ごとと、日ごと・流入元ごとに数えて保存する（来た元のページは、サイト名だけを残す）
function syncChannels(p: ProjectRow, views: Row[], events: Row[], conv: Row[]) {
  const postPlatform = new Map((db().prepare("SELECT code, platform FROM sns_posts WHERE project_id = ? AND code IS NOT NULL").all(p.id) as { code: string; platform: string }[]).map((r) => [r.code, r.platform]));
  const siteHost = hostOf(getSettings().lpBaseUrl);
  const stats = channelStats(views, events, conv, postPlatform, p.kind === "tool", siteHost);
  const days = channelDays(views, conv, postPlatform, siteHost);
  const conn = db();
  conn.transaction(() => {
    conn.prepare("DELETE FROM lp_channels WHERE project_id = ?").run(p.id);
    const ins = conn.prepare("INSERT INTO lp_channels (project_id, version, data) VALUES (?, ?, ?)");
    for (const [version, rows] of stats) ins.run(p.id, version, JSON.stringify(rows));
    conn.prepare("DELETE FROM lp_channel_days WHERE project_id = ?").run(p.id);
    const insDay = conn.prepare("INSERT INTO lp_channel_days (project_id, day, channel, host, visitors, conv, kinds) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const r of days) insDay.run(p.id, r.day, r.channel, r.host, r.visitors, r.conv, r.kinds.length ? JSON.stringify(r.kinds) : null);
  })();
}

// ---- AIが描いたイラストの置き場所（Supabase の公開用の保存領域） ----

const BUCKET = "lp-images";

// 画像を保存して、誰でも見られるURLを返す。保存領域がまだ無ければ作る
// 公開用の置き場に置けるもの（画像と、ツールの3Dモデル・HDR・音）と、1つの大きさの上限
const BUCKET_TYPES = ["image/webp", "image/png", "image/jpeg", "model/gltf-binary", "image/vnd.radiance", "audio/mpeg", "audio/ogg", "audio/wav"];
const BUCKET_BYTES = 8 * 1024 * 1024;
export async function uploadImage(path: string, bytes: Buffer, contentType: string): Promise<string> {
  if (!publishingConfigured()) throw new Error("Supabase の設定がないため、画像を保存できません");
  const client = sb();
  let { error } = await client.storage.from(BUCKET).upload(path, bytes, { contentType, upsert: true });
  if (error && /not found|does not exist/i.test(error.message)) {
    const made = await client.storage.createBucket(BUCKET, { public: true, fileSizeLimit: BUCKET_BYTES, allowedMimeTypes: BUCKET_TYPES });
    if (made.error && !/already exists/i.test(made.error.message)) throw new Error(`画像の保存場所を作れませんでした: ${made.error.message}`);
    ({ error } = await client.storage.from(BUCKET).upload(path, bytes, { contentType, upsert: true }));
  }
  // 3Dモデル・HDR（12/25。docs/design-tool-assets-3.md）・音（12/30）は、前に作った置き場の決まり（画像だけ・5MB まで など）で断られる。決まりを広げて1回だけ置き直す
  if (error && /mime|not supported|exceed|too large|payload/i.test(error.message) && BUCKET_TYPES.includes(contentType)) {
    const upd = await client.storage.updateBucket(BUCKET, { public: true, fileSizeLimit: BUCKET_BYTES, allowedMimeTypes: BUCKET_TYPES });
    if (!upd.error) ({ error } = await client.storage.from(BUCKET).upload(path, bytes, { contentType, upsert: true }));
  }
  if (error) throw new Error(`画像を保存できませんでした: ${error.message}`);
  return client.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

// ---- 撤退したときの登録者への連絡 ----

// 連絡のための宛先（メールアドレス）。画面で見るときだけ取り出し、ダッシュボードには保存しない
export async function signupEmails(slug: string): Promise<string[]> {
  const { data, error } = await sb().from("signups").select("email").eq("slug", slug).order("id");
  if (error) throw new Error(`登録者の取得に失敗しました: ${error.message}`);
  return (data as { email: string }[]).map((r) => r.email);
}

// 連絡が済んだら、その案件の登録者のメールアドレスを消す（プライバシーポリシーの約束どおり）
export async function deleteSignups(slug: string): Promise<number> {
  const { error, count } = await sb().from("signups").delete({ count: "exact" }).eq("slug", slug);
  if (error) throw new Error(`メールアドレスの削除に失敗しました: ${error.message}`);
  return count ?? 0;
}
