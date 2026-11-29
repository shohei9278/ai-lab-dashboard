// 外部の API を呼ぶツールの決まり（window.labApi。docs/design-tool-limits.md の ②）。ダッシュボードと公開サイトの両方で使う
// - 案件ごとに、AI がアイデアの「要るもの」（needs の api）に API の決まりを書き、運営者が承認したら作る。却下したら案件を終える（11/29 に運営者が決めた）
// - 鍵が要る API も最初から入れる。鍵の値は Vercel の変数にだけ置き、変数の名前は仕組みが決める（apiKeyVar。AI には書かせない）
// - 第1段は、決まりの形・承認と却下・鍵があるかの確かめ。第2段は、ツールから呼ぶ窓口（labApi）と公開サイトの中継（/api/tool-api）。使えるようにするのは第3段
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

// 上限（11/29 に運営者が「案のとおり」で決めた）
export const TOOL_API_VISITOR_DAY_MAX = 10; // 1ブラウザ1日（③ と同じく、外部の API 全体で数える）
export const TOOL_API_IP_DAY_MAX = 30; // 1 IP 1日（外部の API 全体で数える）
export const TOOL_API_PAID_DAY_JPY = 100; // 有料の API の1日の上限（1つの API ごと。③ の1日100円とは別に数える）
export const TOOL_API_RESPONSE_MAX = 100_000; // 提供元の応答の大きさの上限（バイト）
export const TOOL_API_TIMEOUT_MS = 5_000; // 提供元を待つ長さ

export const TOOL_API_PARAMS_MAX = 8;
export const TOOL_API_RETURNS_MAX = 20;
export const TOOL_API_DAILY_MAX = 10_000;
export const TOOL_API_CACHE_MAX_SEC = 86_400;
// 枠の中で答えを待つ長さ（提供元を待つ5秒に、Cookie の受け取り・Supabase の予約の分を足す）
export const TOOL_API_WAIT_MS = 12_000;
// 返す項目のうち、配列（[]）から取り出す数の上限（1つの [] ごと）
export const TOOL_API_ARRAY_MAX = 100;
// 外部の API を使えるようにしたか。false のあいだは、公開サイトのサーバー（/api/tool-api）が、どんな頼みにも unavailable と答える
// 11/29 の第3段で true にした。急いで止めたいときは、ダッシュボードの緊急停止（公開サイトに伝わる）か、ここを false にして出し直す
export const TOOL_API_LIVE = true;

export type ToolApiParam =
  | { name: string; type: "string"; max_len: number; required: boolean }
  | { name: string; type: "number"; min: number; max: number; required: boolean }
  | { name: string; type: "choice"; choices: string[]; required: boolean };
export type ToolApiReturn = { path: string; type: "string" | "number" | "boolean" };
export type ToolApiSpec = {
  name: string; // ツールから呼ぶときの名前（英小文字・数字・_）
  purpose: string; // 何に使うか
  provider: string; // 提供元の名前
  docs_url: string; // 提供元の使い方・規約のページ
  pricing_url: string | null; // 料金のページ（鍵が要る・お金がかかる API では要る）
  url: string; // 呼ぶ先（https の決まったホストとパス。クエリは付けない）
  params: ToolApiParam[]; // ツールが渡せる引数（クエリとして送る）
  fixed: Record<string, string>; // 決まった値のクエリ（言語の指定など。ツールからは変えられない）
  key: { in: "header" | "query"; name: string } | null; // 鍵の付け方（ヘッダーの名前か、クエリの名前）。変数の名前は書かない
  sends: string; // 訪問者のどんな情報を送ることになるか（送らないなら「なし」）
  returns: ToolApiReturn[]; // ツールに返してよい項目（JSON の中の場所）と型。これ以外は返さない
  daily_max: number; // 1日の回数の上限（全体）
  price_jpy: number; // 1回の料金の上限（円。許した入力で一番高くなるとき。無料なら0）
  price_basis: string | null; // 料金の上限の出し方（お金がかかるときは要る）
  cache_sec: number; // 同じ引数の結果をためておく時間（秒。0 ならためない）
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);
const intIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
const numIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

// 名前の形（ツールから呼ぶ名前・引数の名前・ヘッダーの名前・返す項目の場所）
const API_NAME = /^[a-z][a-z0-9_]{1,29}$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
// 返す項目の場所: 「.」でつないだ名前。「[]」は配列の要素それぞれ（例: daily.time[]・items[].title）
const RETURN_PATH = /^[A-Za-z0-9_$-]{1,40}(\[\])?(\.[A-Za-z0-9_$-]{1,40}(\[\])?){0,5}$/;
// 鍵を付けてはいけないヘッダー（通信そのものを変えるもの・Cookie など）
const BAD_HEADERS = new Set(["host", "cookie", "content-length", "content-type", "transfer-encoding", "connection", "upgrade", "te", "trailer", "proxy-authorization", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded", "origin", "referer"]);

// 呼ぶ先・案内のページの URL を確かめる（https・決まったホスト・IP アドレスや内向きの名前は受け付けない）
// URL は正規化で、明示した既定のポート（:443）・空の ? や #・末尾の . などが消えるので、元の文字列でも確かめる（PR #251 の ai-review の指摘）
export function apiUrlProblem(raw: string, { allowQuery = false } = {}): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return "URL の形になっていません"; }
  if (u.protocol !== "https:" || !/^https:\/\//i.test(raw)) return "https の URL だけです";
  // https:// の直後に、空でないホスト名だけがある形にする（余分な / や \・ユーザー名・ポートは、URL の読み方とずれるので受け付けない。PR #251 の ai-review の指摘）
  const m = /^https:\/\/([^/?#\\@:\s]+)(?:[/?#][^\\\s]*)?$/i.exec(raw);
  if (!m) return "https://ホスト名/パス の形にしてください（ユーザー名・ポート・余分な / や \\・空白は入れられません）";
  try { if (new URL(`https://${m[1]}`).hostname !== u.hostname) return "ホスト名の読み方がずれます"; } catch { return "ホスト名の形になっていません"; }
  const authority = m[1];
  if (u.username || u.password || authority.includes("@")) return "URL にユーザー名やパスワードは入れられません";
  if (u.port || authority.includes(":")) return "ポートの指定は入れられません";
  if (!allowQuery && (u.search || u.hash || /[?#]/.test(raw))) return "呼ぶ先の URL にはクエリ（?）や # を付けません（引数は params と fixed に書きます）";
  if (/\s/.test(raw)) return "URL に空白は入れられません";
  if (u.hostname.endsWith(".")) return "ホスト名の最後に . は付けません";
  const h = u.hostname.toLowerCase();
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return "IP アドレスのホストは受け付けません";
  if (!h.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example|arpa|onion|alt)$/.test(h)) return "公開のホスト名だけです";
  return null;
}

// アイデアに添えられた API の決まりを確かめる。正しければ決まり、だめなら理由（運営者の承認の画面に出す）
export function toolApiSpecOf(v: unknown): ToolApiSpec | string {
  if (!isObj(v)) return "API の決まり（api）がありません";
  const name = typeof v.name === "string" && API_NAME.test(v.name) ? v.name : null;
  if (!name) return "API の名前（name）は、英小文字で始まる、英小文字・数字・_ の2〜30文字にしてください";
  const purpose = str(v.purpose, 200), provider = str(v.provider, 60), sends = str(v.sends, 200);
  if (!purpose || !provider || !sends) return "purpose・provider・sends は、空でない文にしてください（送らないなら sends は「なし」）";
  const docs = str(v.docs_url, 300);
  const docsBad = docs ? apiUrlProblem(docs, { allowQuery: true }) : "docs_url がありません";
  if (docsBad) return `docs_url: ${docsBad}`;
  const url = str(v.url, 300);
  const urlBad = url ? apiUrlProblem(url) : "url がありません";
  if (urlBad) return `url: ${urlBad}`;

  if (!Array.isArray(v.params) || v.params.length > TOOL_API_PARAMS_MAX) return `params は、${TOOL_API_PARAMS_MAX}個までの配列にしてください`;
  const params: ToolApiParam[] = [];
  for (const p of v.params) {
    if (!isObj(p) || typeof p.name !== "string" || !PARAM_NAME.test(p.name)) return "params の name は、英字で始まる40文字までの名前にしてください";
    const required = p.required === true;
    if (p.type === "string" && intIn(p.max_len, 1, 200)) params.push({ name: p.name, type: "string", max_len: p.max_len, required });
    else if (p.type === "number" && numIn(p.min, -1e9, 1e9) && numIn(p.max, -1e9, 1e9) && p.min <= p.max) params.push({ name: p.name, type: "number", min: p.min, max: p.max, required });
    else if (p.type === "choice" && Array.isArray(p.choices) && p.choices.length >= 1 && p.choices.length <= 30 && p.choices.every((c) => typeof c === "string" && c.length >= 1 && c.length <= 40) && new Set(p.choices).size === p.choices.length) params.push({ name: p.name, type: "choice", choices: p.choices as string[], required });
    else return `params の「${p.name}」は、string（max_len 1〜200）・number（min・max）・choice（choices 1〜30個）のどれかにしてください`;
  }
  const fixed: Record<string, string> = {};
  if (v.fixed !== undefined) {
    if (!isObj(v.fixed) || Object.keys(v.fixed).length > 8) return "fixed は、8個までの {名前: 値} にしてください";
    for (const [k, x] of Object.entries(v.fixed)) {
      const val = typeof x === "number" && Number.isFinite(x) ? String(x) : typeof x === "string" && x.length <= 100 ? x : null;
      if (!PARAM_NAME.test(k) || val === null) return `fixed の「${k}」は、名前と100文字までの値にしてください`;
      fixed[k] = val;
    }
  }
  let key: ToolApiSpec["key"] = null;
  if (v.key !== undefined && v.key !== null && v.key !== false) {
    const k = v.key;
    if (!isObj(k) || (k.in !== "header" && k.in !== "query") || typeof k.name !== "string") return "key は、{\"in\": \"header\" か \"query\", \"name\": ヘッダーかクエリの名前} にしてください（鍵の変数の名前は書きません）";
    if (k.in === "header" && (!HEADER_NAME.test(k.name) || BAD_HEADERS.has(k.name.toLowerCase()))) return `key の「${k.name}」は、鍵を付けるヘッダーにできません`;
    if (k.in === "query" && !PARAM_NAME.test(k.name)) return "key の name は、英字で始まる40文字までの名前にしてください";
    key = { in: k.in, name: k.name };
  }
  // 名前の重なり（同じクエリの名前に2つの値を入れない）
  const queryNames = [...params.map((p) => p.name), ...Object.keys(fixed), ...(key?.in === "query" ? [key.name] : [])];
  if (new Set(queryNames).size !== queryNames.length) return "params・fixed・key（クエリ）に、同じ名前が2つあります";

  if (!Array.isArray(v.returns) || v.returns.length < 1 || v.returns.length > TOOL_API_RETURNS_MAX) return `returns は、1〜${TOOL_API_RETURNS_MAX}個の {path, type} の配列にしてください`;
  const returns: ToolApiReturn[] = [];
  for (const r of v.returns) {
    if (!isObj(r) || typeof r.path !== "string" || !RETURN_PATH.test(r.path) || (r.type !== "string" && r.type !== "number" && r.type !== "boolean")) return "returns の path は「a.b」「items[].title」の形、type は string・number・boolean のどれかにしてください";
    returns.push({ path: r.path, type: r.type });
  }
  if (new Set(returns.map((r) => r.path)).size !== returns.length) return "returns に、同じ path が2つあります";

  if (!intIn(v.daily_max, 1, TOOL_API_DAILY_MAX)) return `daily_max は、1〜${TOOL_API_DAILY_MAX}の整数にしてください`;
  if (!numIn(v.price_jpy, 0, TOOL_API_PAID_DAY_JPY)) return `price_jpy（1回の料金の上限・円）は、0〜${TOOL_API_PAID_DAY_JPY}にしてください`;
  const priceBasis = str(v.price_basis, 200);
  // 料金が決まっているか、許した入力から送る前に一番高い料金を出せる API だけ（PR #250 の ai-review の指摘）
  if (v.price_jpy > 0 && !priceBasis) return "お金がかかる API は、price_basis に1回の料金の上限の出し方（固定の料金か、許した入力の長さから出した一番高い料金か）を書いてください";
  const pricing = v.pricing_url === undefined || v.pricing_url === null ? null : str(v.pricing_url, 300);
  if ((key || v.price_jpy > 0) && !pricing) return "鍵が要る・お金がかかる API は、pricing_url（料金のページ）を書いてください";
  if (pricing) { const bad = apiUrlProblem(pricing, { allowQuery: true }); if (bad) return `pricing_url: ${bad}`; }
  if (!intIn(v.cache_sec, 0, TOOL_API_CACHE_MAX_SEC)) return `cache_sec は、0〜${TOOL_API_CACHE_MAX_SEC}の整数（秒）にしてください`;

  return { name, purpose, provider, docs_url: docs!, pricing_url: pricing, url: url!, params, fixed, key, sends, returns, daily_max: v.daily_max, price_jpy: v.price_jpy, price_basis: v.price_jpy > 0 ? priceBasis : null, cache_sec: v.cache_sec };
}

// ツールを作る依頼文に写すもの（名前・何に使うか・提供元・送る情報・料金の出し方・引数の名前と選択肢・返す項目の場所）に、
// 呼ぶ先の URL・ホスト名・鍵の変数の名前が入っていないか。入っていれば理由（依頼文には書かない決まり。PR #253 の ai-review の指摘）
// 決まりの形の確かめ（toolApiSpecOf）とは分け、承認するときにだけ見る（前に承認した決まりを、読み直すたびに無効にしない）。依頼文を作るときは redactShown で伏せる
export function apiSpecShownProblem(spec: ToolApiSpec): string | null {
  const host = new URL(spec.url).hostname.toLowerCase();
  const shown: [string, string][] = [["name", spec.name], ["purpose", spec.purpose], ["provider", spec.provider], ["sends", spec.sends], ...(spec.price_basis ? [["price_basis", spec.price_basis] as [string, string]] : []),
    ...spec.params.flatMap((p): [string, string][] => [[`params の名前`, p.name], ...(p.type === "choice" ? p.choices.map((c): [string, string] => [`params の ${p.name} の choices`, c]) : [])]),
    ...spec.returns.map((r): [string, string] => ["returns の path", r.path])];
  for (const [field, text] of shown) {
    const t = text.toLowerCase();
    if (/[a-z][a-z0-9+.-]*:\/\//.test(t) || t.includes(host) || t.includes("lab_api_key")) return `${field} に、URL・呼ぶ先のホスト名（${host}）・鍵の変数の名前を書かないでください（ツールを作る依頼文に写すため）`;
  }
  return null;
}
// 依頼文に写す文から、URL・呼ぶ先のホスト名・鍵の変数の名前を伏せる（前に承認した決まりで、写す文に入っていても依頼文に出さない）
export function redactShown(text: string, spec: ToolApiSpec): string {
  const host = new URL(spec.url).hostname.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, "（伏せた）").replace(new RegExp(host, "gi"), "（伏せた）").replace(/lab_api_key\w*/gi, "（伏せた）");
}

// 鍵の変数の名前（仕組みが決める。AI が書いた名前や、ほかの秘密の変数の名前は使わない。PR #250 の ai-review の指摘）
// 鍵の番号は、ダッシュボードが鍵の登録（提供元・ホスト・付け方）ごとに振る。どれかが変わったら新しい番号になる
export const apiKeyVar = (projectId: number, keyNo: number) => `LAB_API_KEY_${projectId}_${keyNo}`;
export const API_KEY_VAR = /^LAB_API_KEY_\d{1,6}_\d{1,6}$/;
export const isApiKeyVar = (v: unknown): v is string => typeof v === "string" && API_KEY_VAR.test(v);

// 鍵の登録にひも付けるもの。どれかが変わったら、前の鍵は使わない
export function apiKeyBinding(spec: ToolApiSpec): { provider: string; host: string; key_in: "header" | "query"; key_name: string } | null {
  if (!spec.key) return null;
  return { provider: spec.provider, host: new URL(spec.url).hostname.toLowerCase(), key_in: spec.key.in, key_name: spec.key.name };
}

// ---- ツールから呼ぶ窓口（window.labApi.call。第2段） ----

// 枠の中の window.labApi.call(名前, 引数) の答え
// 成功: { ok: true, data: { 返す項目の場所: 値 } }（決まりの returns に書いた項目だけ。[] を含む場所は配列。見つからない・型が違う値は null）
// 失敗: { ok: false, reason }（unavailable: 使えない・limit: 今日はここまで・invalid: 名前や引数がおかしい・failed: うまくいかなかった）
export const TOOL_API_REASONS = ["unavailable", "limit", "invalid", "failed"] as const;
export type ToolApiReason = (typeof TOOL_API_REASONS)[number];
export type ToolApiCall = { name: string; params: Record<string, string | number> };
export type ToolApiAnswer = { ok: true; data: Record<string, unknown> } | { ok: false; reason: ToolApiReason };

// 頼みの形を確かめる（だめなら null）。決まりに合うかは、別に確かめる（apiQueryOf）
export function toolApiCallOf(v: unknown): ToolApiCall | null {
  if (!isObj(v) || typeof v.name !== "string" || !API_NAME.test(v.name)) return null;
  const raw = v.params === undefined ? {} : v.params;
  if (!isObj(raw) || Object.keys(raw).length > TOOL_API_PARAMS_MAX) return null;
  const params: Record<string, string | number> = {};
  for (const [k, x] of Object.entries(raw)) {
    if (!PARAM_NAME.test(k)) return null;
    if (typeof x === "string" && x.length <= 200) params[k] = x;
    else if (typeof x === "number" && Number.isFinite(x)) params[k] = x;
    else return null;
  }
  return { name: v.name, params };
}

// 引数を決まりに合わせて、送るクエリ（名前の順）にする。決まりにない名前・型や範囲が違う・必須がないときは null
// 送るのは、決まりの引数（渡されたもの）と決まった値だけ（鍵は、サーバーが別に付ける）
export function apiQueryOf(spec: ToolApiSpec, params: Record<string, string | number>): [string, string][] | null {
  const byName = new Map(spec.params.map((p) => [p.name, p]));
  for (const k of Object.keys(params)) if (!byName.has(k)) return null;
  const out: [string, string][] = [];
  for (const p of spec.params) {
    const v = params[p.name];
    if (v === undefined) { if (p.required) return null; continue; }
    if (p.type === "string") { if (typeof v !== "string" || v.length > p.max_len || (p.required && !v.trim())) return null; out.push([p.name, v]); }
    else if (p.type === "number") { if (typeof v !== "number" || v < p.min || v > p.max) return null; out.push([p.name, String(v)]); }
    else { if (typeof v !== "string" || !p.choices.includes(v)) return null; out.push([p.name, v]); }
  }
  for (const [k, v] of Object.entries(spec.fixed)) out.push([k, v]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// 提供元の答え（JSON）から、決まりの returns に書いた項目だけを取り出す
// 「a.b」はその場所の値、「items[].title」は items の要素それぞれの title（配列）。型が違う・見つからない値は null
export function pickReturns(spec: ToolApiSpec, json: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of spec.returns) out[r.path] = walk(json, r.path.split("."), r.type);
  return out;
}
function walk(v: unknown, segs: string[], type: ToolApiReturn["type"]): unknown {
  if (!segs.length) return typeof v === type ? v : null;
  const [seg, ...rest] = segs;
  const many = seg.endsWith("[]");
  const key = many ? seg.slice(0, -2) : seg;
  const next = isObj(v) && Object.hasOwn(v, key) ? v[key] : undefined;
  if (!many) return next === undefined ? null : walk(next, rest, type);
  if (!Array.isArray(next)) return null;
  return next.slice(0, TOOL_API_ARRAY_MAX).map((x) => walk(x, rest, type));
}

// 公開サイトのサーバーの答えを、枠に渡す形にそろえる（決まった形のときだけ受け取り、ほかは failed）
export function toolApiAnswerOf(d: unknown): ToolApiAnswer {
  if (!isObj(d)) return { ok: false, reason: "failed" };
  if (d.ok === false) {
    const reason = TOOL_API_REASONS.find((r) => r === d.reason);
    return { ok: false, reason: reason ?? "failed" };
  }
  if (d.ok !== true || !isObj(d.data) || Object.keys(d.data).length > TOOL_API_RETURNS_MAX) return { ok: false, reason: "failed" };
  return { ok: true, data: d.data };
}

// 公開の中身（content.tool.api）の、そのツールで承認した API の名前の一覧。正しくなければ null
export function toolApiNamesOf(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > TOOL_API_PARAMS_MAX || !v.every((x) => typeof x === "string" && API_NAME.test(x)) || new Set(v).size !== v.length) return null;
  return v as string[];
}

// ツールのコードが、外部の API の窓口を使っているか
export const usesToolApi = (html: string): boolean => /\blabApi\b/.test(html);

// ページ（ToolFrame）が、枠の中の window.labApi の頼み（{ __lab: "api", call } と専用のポート）を中継する。頼みを扱ったら true
// 答えは、頼んだページが渡した専用の通り道（MessageChannel のポート）でだけ返す（toolShared.ts の relayToolShared と同じ）
// 同時に頼めるのは、1つの枠から1つまで（枠の window ごと）
export function relayToolApi(
  e: { data: unknown; ports: readonly { postMessage(m: unknown): void; close(): void }[]; source: unknown },
  askApi: ((call: ToolApiCall) => Promise<ToolApiAnswer>) | undefined,
  busy: WeakSet<object>,
): boolean {
  const d = e.data as { __lab?: unknown; call?: unknown } | null;
  if (!d || typeof d !== "object" || d.__lab !== "api") return false;
  const port = e.ports[0];
  if (!port || e.ports.length !== 1) return true;
  const reply = (a: ToolApiAnswer) => { try { port.postMessage(a); } catch { /* 頼んだページがもうない */ } port.close(); };
  if (!askApi) { reply({ ok: false, reason: "unavailable" }); return true; }
  const call = toolApiCallOf(d.call);
  if (!call) { reply({ ok: false, reason: "invalid" }); return true; }
  const src = e.source;
  if (!src || typeof src !== "object" || busy.has(src)) { reply({ ok: false, reason: "failed" }); return true; }
  busy.add(src);
  void askApi(call).catch((): ToolApiAnswer => ({ ok: false, reason: "failed" })).then(reply).finally(() => { busy.delete(src); });
  return true;
}
