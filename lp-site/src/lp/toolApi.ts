// 外部の API を呼ぶツールの決まり（window.labApi。docs/design-tool-limits.md の ②）。ダッシュボードと公開サイトの両方で使う
// - 案件ごとに、AI がアイデアの「要るもの」（needs の api）に API の決まりを書き、運営者が承認したら作る。却下したら案件を終える（11/29 に運営者が決めた）
// - 鍵が要る API も最初から入れる。鍵の値は Vercel の変数にだけ置き、変数の名前は仕組みが決める（apiKeyVar。AI には書かせない）
// - 第1段（この PR）は、決まりの形・承認と却下・鍵があるかの確かめまで。ツールから呼ぶ中継（/api/tool-api）は第2段、使えるようにするのは第3段
// 外部のライブラリを読み込まない（ダッシュボードと公開サイトの両方から読む）

// 上限（11/29 に運営者が「案のとおり」で決めた）
export const TOOL_API_VISITOR_DAY_MAX = 10; // 1ブラウザ1日（API ごと）
export const TOOL_API_IP_DAY_MAX = 30; // 1 IP 1日（API ごと）
export const TOOL_API_PAID_DAY_JPY = 100; // 有料の API の1日の上限（1つの API ごと。③ の1日100円とは別に数える）
export const TOOL_API_RESPONSE_MAX = 100_000; // 提供元の応答の大きさの上限（バイト）
export const TOOL_API_TIMEOUT_MS = 5_000; // 提供元を待つ長さ

export const TOOL_API_PARAMS_MAX = 8;
export const TOOL_API_RETURNS_MAX = 20;
export const TOOL_API_DAILY_MAX = 10_000;
export const TOOL_API_CACHE_MAX_SEC = 86_400;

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
  if (!h.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example)$/.test(h)) return "公開のホスト名だけです";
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
