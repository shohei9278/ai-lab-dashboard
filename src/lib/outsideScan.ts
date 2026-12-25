import { aiPaused, callJson, isObj, isStr } from "./ai";
import { db } from "./db";
import { hasKey } from "./models";
import { logEvent, withActivity } from "./loop";
import { platformCostText } from "./plan";
import { addResearch, runResearch, type Finding, type ResearchRow } from "./research";
import { addProposal } from "./voices";

// 週の外の調べもの（12/10 に運営者が決めた）
// 朝の調べものは「自分たちの案件がなぜ使われないか」に寄っていて、外のやり方を見に行かない。そこで週に1回、2つを調べる
// - A 宣伝: 似た小さな Web の遊び・ツールが、どこで・どうやって人を集めているか（まだ試していない場所・やり方）
// - B 仕組み: 個人開発の自動化や AI に仕事を回す仕組みの、ほかの人のやり方から、ai-lab を「こうするともっと良いかも」
// それぞれ最大1件、運営者宛ての提案（source = 'outside'）にして提案箱に入れる。採点・自動の見送り・自動の依頼には入れない（weekly.ts の scoringExisting・autoAsk.ts）。通すかは運営者が決める
// 費用: 問いを立てる1回・調べもの2回・案を書く2回。調べものが1回 約0.16ドルなので、合わせて 約0.3〜0.5ドル

export const OUTSIDE_MODEL = "claude-sonnet-5-5"; // 調べもの（research.ts）と同じ
export const OUTSIDE_DAY = 0; // 日曜（日本時間）
export const OUTSIDE_HOUR = 21; // この時刻（日本時間）より後に動かす。月曜の定例会議の材料に間に合わせる
export const OUTSIDE_EST_USD = "約0.3〜0.5ドル";
export type OutsideKind = "promo" | "system";
export const OUTSIDE_KINDS: Record<OutsideKind, { label: string; scene: string }> = {
  promo: { label: "宣伝のやり方", scene: "外の調べもの（宣伝）" },
  system: { label: "仕組みの改善", scene: "外の調べもの（仕組み）" },
};
// 調べものの問いに付ける印（画面と、前に何を調べたかを探すため）
const mark = (k: OutsideKind) => `（週の外の調べもの: ${OUTSIDE_KINDS[k].label}）`;

// B を考えるときに渡す、今の ai-lab の仕組みのあらまし（AI が自分の会社の仕組みを知らずに、もうあるものを案にしないように）
const SYSTEM_OUTLINE = `ai-lab の今の仕組み（Claude・GPT・Gemini を社員にした、小さな Web の遊び・ツールを作る会社の実験。運営者は1人）:
- 毎朝: 前日の数字を見て、その日の計画（詰まり・宣伝の予定）を立てる。分からないことを1日1つ Web で調べる。点のない提案に仮の点を付ける
- アイデア出し: 世の中の話題（Googleトレンド・はてなブックマーク）と、X で伸びた個人開発の投稿のまとめを材料に、3社が案を出して採点する
- 作る: 設計書 → クラウドの Claude Code のルーティンがツールを作る → 公開前の確かめ → 公開サイト Hitoride に公開
- 公開前の確かめ（すでにあるもの。案にするときは、これと重ならないようにする）:
  - 本物のブラウザ（スマホの幅）で動かす自動テスト: 開いたとき・操作したときのエラー、押すと画面が変わるか、横のはみ出し、「使った」の計測が出るか、振って遊ぶツールの動き、低い画面で押す所が隠れないか。見つかったら作る AI に直させる（3D の描画の速さは測って記録するだけで、直させない）
  - AI のツールのチェック: 中身・文言・決まりを読んで、公開してよいかを見る（止めすぎていないかを週ごとに数えている）
  - 「広がる」のツールは、売りの瞬間と、遊びの場面が画面の大部分を占めるかも見る
  - 遊ぶ様子の動画を撮り、最後まで遊べたかを AI が確かめる
- 公開したあと: 来た人の画面で起きたエラーの種類を集め、増えたら知らせる
- 宣伝: X・Threads・Bluesky に自動で投稿する。遊ぶ様子の動画を作って付ける。投稿の翌日に反応と訪問を読む
- 判断: 公開後の訪問・利用で、続けるか撤退かを決める。撤退したら教訓を残す
- 毎週月曜: 定例会議で、提案箱の提案を3社が採点する。点の高い「仕組みの改善」は自動で Claude Code に頼み、PR は CI と別の AI のレビューを見て自動でマージする
- 見張り: コードの見直しのルーティン・エラーの見張り・予算の自動運転・緊急停止
- 人がすること: アカウント作り・お金の契約・最後の判断・手で出す投稿`;

type Question = { question: string; why: string; how: string };
type Questions = { promo: Question; system: Question };
type Draft = { title: string; what: string; why: string; cost: string; account: string; measure: string; stop: string; sources: number[] };
export type Call = typeof callJson;
export type Run = (id: number) => Promise<void>;

const isQ = (v: unknown): v is Question => isObj(v) && isStr(v.question) && isStr(v.why) && isStr(v.how);
const isQuestions = (v: unknown): v is Questions => isObj(v) && isQ(v.promo) && isQ(v.system);
const isDraft = (v: unknown): v is { proposal: Draft | null } =>
  isObj(v) && (v.proposal === null || (isObj(v.proposal) && ["title", "what", "why", "cost", "account", "measure", "stop"].every((k) => isStr((v.proposal as Record<string, unknown>)[k]))
    && Array.isArray(v.proposal.sources) && v.proposal.sources.every((n) => Number.isInteger(n))));

// 前に出した外の調べものの提案（同じ案を出さないため。見送ったもの・やったものも渡す。週に2件までなので、60件で半年ほど）
function pastProposals(): string {
  const rows = db().prepare("SELECT title, status, note FROM plan_requests WHERE source = 'outside' ORDER BY id DESC LIMIT 60").all() as { title: string; status: string; note: string | null }[];
  if (!rows.length) return "前に出した外の調べものの提案: まだない";
  const st: Record<string, string> = { open: "返事待ち", done: "やった", declined: "見送り" };
  return `前に出した外の調べものの提案（同じ案・言い換えただけの案は出さない）:\n${rows.map((r) => `- ${r.title}（${st[r.status] ?? r.status}${r.note ? `: ${r.note.slice(0, 60)}` : ""}）`).join("\n")}`;
}

// 前に調べた外の調べものの問い（同じことを調べ直さないため）
function pastQuestions(): string {
  const rows = db().prepare("SELECT question FROM research WHERE instr(question, '（週の外の調べもの: ') > 0 ORDER BY id DESC LIMIT 10").all() as { question: string }[];
  return rows.length ? `前に調べた問い（同じ問いは立てない）:\n${rows.map((r) => `- ${r.question}`).join("\n")}` : "前に調べた問い: まだない";
}

function liveText(): string {
  const rows = db().prepare("SELECT id, title, target FROM projects WHERE stage = 'live' ORDER BY id DESC LIMIT 10").all() as { id: number; title: string; target: string }[];
  return rows.length ? `公開中の案件:\n${rows.map((p) => `- #${p.id} ${p.title}（対象: ${p.target.slice(0, 60)}）`).join("\n")}` : "公開中の案件: なし";
}

const RULES = `守ること:
- 調べるのは公開されている情報だけ。自社の名前・案件の題・数字は、検索の言葉に入れない
- 人をだます・規約に反する・スパムになるやり方（大量の投稿・自作自演・買ったフォロワーなど）は案にしない
- 新しいアカウント作り・お金の契約・知らない場所への初めての投稿は運営者がする前提で書く`;

async function askQuestions(call: Call): Promise<Questions> {
  return call({
    purpose: "週の外の調べもの（問い）",
    modelId: OUTSIDE_MODEL,
    system: `あなたは、小さな Web の遊び・ツールを作る会社の担当です。週に1回、外のやり方を Web で調べるための問いを2つ立てます。
A（promo）: 似た小さな Web の遊び・ツールが、どこで・どうやって最初の訪問を集めているか。今の宣伝の場所（下の成績）で足りていない所を補う、まだ試していない場所・やり方を探す問いにする（例: ゲームの投稿サイト・まとめや紹介のサイト・別のSNS・コミュニティ）
B（system）: 個人開発の自動化や、AI に仕事を回す仕組みについて、ほかの人のやり方から、今の仕組みを「こうするともっと良いかも」を探す問い。いちばん弱そうな所を1つ選んで、そこを調べる
どちらも、1回の調べもの（検索4回まで）で答えが出る大きさにする。前に調べた問いと同じものは立てない
${RULES}
出力はJSONのみ: {"promo":{"question":"問い（150字まで）","why":"分かるとどの判断が変わるか（150字まで）","how":"どう調べるか（150字まで）"},"system":{"question":"…","why":"…","how":"…"}}`,
    user: `${platformCostText()}\n\n${liveText()}\n\n${SYSTEM_OUTLINE}\n\n${pastQuestions()}\n\n${pastProposals()}`,
    validate: isQuestions,
  });
}

function resultText(r: ResearchRow): string {
  const f = r.findings ? (JSON.parse(r.findings) as Finding[]) : [];
  return `問い: ${r.question}\n結果: ${r.status === "answered" ? r.summary ?? "" : "分からなかった"}${r.unknown ? `\nまだ分からない: ${r.unknown}` : ""}${f.length ? `\n分かったこと（番号つき。案の根拠にした番号を sources に書く）:\n${f.map((x, i) => `[${i + 1}] ${x.point}（${x.url}）`).join("\n")}` : ""}`;
}

async function askProposal(kind: OutsideKind, r: ResearchRow, call: Call): Promise<Draft | null> {
  const out = await call({
    purpose: "週の外の調べもの（案）",
    modelId: OUTSIDE_MODEL,
    system: `あなたは、小さな Web の遊び・ツールを作る会社の担当です。外の調べものの結果から、運営者に出す提案を1件だけ書きます（${kind === "promo" ? "宣伝のやり方" : "仕組みの改善"}）。
- 調べた結果に根拠があるものだけにする。根拠にした「分かったこと」の番号を sources に書く（1〜3個）。根拠が弱い・今の仕組みにもうある・前に出した案と同じなら、proposal は null にする
- ${kind === "promo" ? "まだ試していない場所・やり方を、1週間で小さく試せる形にする" : "「こうするともっと良いかも」くらいの軽い案でよい。今の仕組みのどの部分をどう変えるかを書く"}
- 決めるのは運営者。自動では動かない前提で書く
${RULES}
出力はJSONのみ: {"proposal":{"title":"題（40字まで）","what":"何をどう変えるか・試すか（200字まで）","why":"なぜか。調べて分かったことのどれが根拠かを、番号ではなく中身で書く（150字まで）","cost":"お金の費用（無料なら無料）","account":"要るアカウントや契約（なければ要らない）","measure":"どう測るか（80字まで）","stop":"いつやめるか（60字まで）","sources":[根拠にした分かったことの番号]}} か {"proposal":null}`,
    user: `${resultText(r)}\n\n${kind === "promo" ? platformCostText() : SYSTEM_OUTLINE}\n\n${pastProposals()}`,
    validate: isDraft,
  });
  return out.proposal;
}

// 提案の理由の欄（提案箱は400字で切る）。出典の URL が途中で切れないよう、出典を先に入れ、理由の文のほうを短くする
// 出典が長すぎるときは、後ろの出典から外す（すべては「もとにした調べもの」に残る）
export const WHY_MAX = 400;
export function proposalWhy(d: Pick<Draft, "why" | "cost" | "account">, urls: string[]): string {
  const base = `\n費用: ${d.cost.slice(0, 60)} / アカウント・契約: ${d.account.slice(0, 80)}`;
  const list = [...urls];
  const tail = () => `${base}\n出典: ${list.join(" ")}`;
  while (list.length > 1 && tail().length > WHY_MAX - 80) list.pop();
  // 1本だけでも入りきらない長い URL は、途中で切らずに、提案の画面の「もとにした調べもの」のリンクから見てもらう（PR #380 の ai-review の指摘）
  const t = tail().length <= WHY_MAX ? tail() : `${base}\n出典: URL が長いので「もとにした調べもの」に載せている`;
  return `${d.why.slice(0, Math.max(0, WHY_MAX - t.length))}${t}`;
}

const g = globalThis as unknown as { __aiLabOutsideScan?: boolean };
export const outsideScanRunning = () => !!g.__aiLabOutsideScan;

// 調べて、提案箱に入れる。入れた提案の番号を返す（入れなかったものは null）
export async function runOutsideScan(opts: { call?: Call; run?: Run; manual?: boolean } = {}): Promise<Record<OutsideKind, number | null> | null> {
  if (g.__aiLabOutsideScan) return null;
  g.__aiLabOutsideScan = true;
  const call = opts.call ?? callJson;
  const run = opts.run ?? runResearch;
  try {
    // 始めた記録は try の中で書く（書けなくても、finally で動いている印を外す。PR #379 の ai-review の指摘）
    logEvent(null, "system", opts.manual ? "outside-scan" : "outside-scan-auto", `週の外の調べもの（宣伝のやり方・仕組みの改善）を始めます${opts.manual ? "（運営者が手で動かした）" : ""}`);
    const q = await askQuestions(call);
    const out: Record<OutsideKind, number | null> = { promo: null, system: null };
    for (const kind of ["promo", "system"] as OutsideKind[]) {
      try {
        const id = addResearch({ planId: null, projectId: null, question: `${q[kind].question.slice(0, 240)}${mark(kind)}`, why: q[kind].why, how: q[kind].how, askedBy: OUTSIDE_MODEL });
        await run(id);
        const r = db().prepare("SELECT * FROM research WHERE id = ?").get(id) as ResearchRow;
        const f = r.findings ? (JSON.parse(r.findings) as Finding[]) : [];
        // 分からなかった・失敗した・出典がないときは、案にしない（結果は「調べたこと」に残る）
        if (r.status !== "answered" || !f.length) continue;
        const d = await askProposal(kind, r, call);
        if (!d) continue;
        // 案が根拠にした「分かったこと」の出典を、すべて載せる。番号がない・1つでも合わない案は入れない（根拠を確かめられないため。PR #379 の ai-review の指摘）
        // 番号は1〜3個で、重なりなし（PR #379 の ai-review の指摘）
        const nums = d.sources;
        const used = nums.length >= 1 && nums.length <= 3 && new Set(nums).size === nums.length && nums.every((n) => n >= 1 && n <= f.length) ? nums.map((n) => f[n - 1]) : [];
        if (!used.length) {
          logEvent(null, "system", "outside-scan-error", `週の外の調べもの（${OUTSIDE_KINDS[kind].label}）: 案の根拠の番号が調べた結果と合わないので、提案箱に入れませんでした`);
          continue;
        }
        out[kind] = addProposal({
          title: d.title, target: "human", source: "outside", proposer: OUTSIDE_MODEL, scene: OUTSIDE_KINDS[kind].scene, refId: id,
          // 費用・アカウントは、似た提案の判定（題と how の言葉の重なり。voices.ts）に入らない why に書く（決まった言い回しで、別の案どうしが似ていると見なされないように）
          how: `${d.what}\n測り方: ${d.measure}\nやめる: ${d.stop}`,
          why: proposalWhy(d, used.map((x) => x.url)),
        });
      } catch (e) {
        logEvent(null, "system", "outside-scan-error", `週の外の調べもの（${OUTSIDE_KINDS[kind].label}）でエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      }
    }
    const n = Object.values(out).filter((x) => x !== null).length;
    logEvent(null, "ai", "outside-scan", `週の外の調べもの: 提案箱に${n}件入れました`);
    return out;
  } catch (e) {
    logEvent(null, "system", "outside-scan-error", `週の外の調べもので問いを立てられませんでした: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    return null;
  } finally {
    g.__aiLabOutsideScan = false;
  }
}

// 日本時間の曜日と時
const jst = (now: number) => { const d = new Date(now + 9 * 3_600_000); return { day: d.getUTCDay(), hour: d.getUTCHours() }; };

// 見回りから呼ぶ。日曜の OUTSIDE_HOUR 時より後に、その週にまだ自動で動かしていなければ動かす（手で動かした回は数えない）
// 失敗しても、その週はやり直さない（5分ごとの見回りで AI を呼び続けないため）
// 今動かせないなら、その理由（自動と手で同じ決まりにする。PR #379 の ai-review の指摘）
export function outsideScanBlocked(): string | null {
  if (g.__aiLabOutsideScan) return "動いている途中です";
  if (!hasKey("anthropic")) return "Claude の APIキーがないため動かせません";
  if (aiPaused()) return "緊急停止中か、今月の予算の上限のため動かせません";
  return null;
}

export function maybeOutsideScan(now = Date.now(), opts: { call?: Call; run?: Run } = {}): boolean {
  const t = jst(now);
  if (t.day !== OUTSIDE_DAY || t.hour < OUTSIDE_HOUR) return false;
  if (outsideScanBlocked()) return false;
  const since = new Date(now - 6 * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
  if (db().prepare("SELECT 1 FROM events WHERE kind = 'outside-scan-auto' AND at >= ?").get(since)) return false;
  void withActivity({ key: "outside-scan", title: "週の外の調べもの", models: [OUTSIDE_MODEL], room: "meeting", doing: "調べもの", projectId: null }, () => runOutsideScan(opts))
    .catch((e) => logEvent(null, "system", "outside-scan-error", `週の外の調べものでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  return true;
}

// 運営者が画面から動かす（いつでも）。動かせないときは、その理由を返す
export function startOutsideScanNow(): string | null {
  const blocked = outsideScanBlocked();
  if (blocked) return blocked;
  void withActivity({ key: "outside-scan", title: "週の外の調べもの", models: [OUTSIDE_MODEL], room: "meeting", doing: "調べもの", projectId: null }, () => runOutsideScan({ manual: true }))
    .catch((e) => logEvent(null, "system", "outside-scan-error", `週の外の調べものでエラー: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  return null;
}

// 最後に動いた時刻（画面に出す）
export function lastOutsideScan(): string | null {
  return (db().prepare("SELECT at FROM events WHERE kind IN ('outside-scan', 'outside-scan-auto') AND actor = 'system' ORDER BY id DESC LIMIT 1").get() as { at: string } | undefined)?.at ?? null;
}
