import { db } from "./db";
import { addDays } from "./dayContext";

// 当たった作品から、次の作品（同じ遊びで題材を変えたシリーズ・なぜ当たったかを使った新作）を1件作る（12/15 に運営者が決めた）
// - #101（三塁手30人連続アウト）は公開した日に訪問1400人超になった。当たりは、訪問が落ちてきたら、同じシリーズで次を出して引き継ぎたい（例: 外野手のフライキャッチ）
// - シリーズを出してよい決まりはあった（loop.ts の HIT_SERIES_RULE。12/12）が、出すきっかけがなく、「広がる」の枠が埋まっていると作られなかった
// - なので、当たりが出たらすぐ朝会とアイデア出しに知らせ、そのシリーズは「広がる」の枠とは別に1件だけ作れるようにする（公開は、元の作品が落ち始めてから）
//   （空き待ちのお休みより先に作れる。お休みの見直しが戻すのは、枠に空きがあるときだけなので、シリーズの分は取り合わない。holdReview.ts）

// いちばん多い日の訪問がこれ以上の当たりだけ見る（数人の日から落ちたものは、シリーズで引き継ぐほどの当たりではない）
export const SERIES_PEAK_MIN = 100;
// 前の日の訪問が、いちばん多い日のこの割合以下になったら「落ち始めた」（次の作品を公開する。startedFalling）
export const SERIES_FALL_RATE = 0.5;
// 次の作品は、元の作品が落ち始めなくても、できてからこの日数たったら公開する（古くならないように。12/15 に運営者が決めた）
export const NEXT_WORK_HOLD_DAYS = 7;
// 当たりから次の作品を頼むのは、いちばん多い日がこの日数の中にある当たりだけ
export const HIT_RECENT_DAYS = 14;
// 知らせに添える、直近の1日あたりの訪問（今日を除く何日の平均か。表示だけ）
export const SERIES_RECENT_DAYS = 3;
// シリーズの区切り（12/15 に運営者が決めた。同じ遊びの題材替えばかりでは飽きられるため）
// - シリーズのいちばん多い日の訪問が、元の当たりのいちばん多い日の SERIES_WEAK_RATE に届かなければ、そこで打ち切る（伸びなくなった題材替えを続けない）
// - 前は「元の当たりを入れて3作まで」の上限もあったが、外した（12/18 に運営者が決めた。飽きられたかは、伸び（元の当たりの3割）で直接見える。
//   3作目まで3割以上で当たり続けたなら、止める理由は薄い。3割の線は高く、#101 なら1日約430人を出し続けないと続かない）
// 区切ったら、シリーズの代わりに「なぜ当たったか（教訓）を使い、遊び方を変えた新作」を1件頼む（kind: "learn"。ふつうの枠で作る。元の当たりの芯は引き継ぐ。hitCore）
export const SERIES_WEAK_RATE = 0.3;
// 当たりにならなかったシリーズも、公開から SERIES_OBSERVE_DAYS 日たって、いちばん多い日が元の当たりの SERIES_WEAK_RATE に届かなければ区切る（PR #444 の ai-review の指摘。
// 前は、シリーズ自身が当たって落ちたときだけ3割を見ていて、当たらずに終わったシリーズのあと、学んだ新作の知らせが出なかった）。公開直後には区切らない
export const SERIES_OBSERVE_DAYS = 5;

// 作ったシリーズとして数える案件: 運営者がまだ作ると決めていない「推し」（oshi = 1）は数えず、決めた推しは決めた時刻に作ったものとして数える
// （loop.ts の spreadMadeToday と同じ数え方。推しのまま止まっている間に、知らせが消えたり、シリーズが止められたりしないように。PR #440 の ai-review の指摘）
const DECIDED = "oshi = 0";
const MADE_AT = "COALESCE(oshi_decided_at, created_at)";
// 公開する前に見送った（撤退・却下）シリーズは、作ったシリーズとして数えない（12/17 に運営者が決めた）
// #104（#78 石割りガチャのシリーズ・卵割り）を運営者が遊んで、元より面白くない（いろいろな石が見られるよさがなくなった）と見送った。
// 数えたままだと、その当たりからはシリーズも学んだ新作も二度と頼まれない（伸びなかったかを見る決まりは、公開してから働くため）。数えなければ、シリーズだけのアイデア出しがもう一度動く
// ただし、公開前に見送ったシリーズが SERIES_RETRY_MAX 件たまったら、その当たりのシリーズはそこで終える（作っては見送る、を繰り返さないように）
export const SERIES_RETRY_MAX = 2;
const DROPPED_UNPUBLISHED = "(stage IN ('killed', 'rejected') AND published_at IS NULL)";
// 運営者がシリーズを打ち切った当たり（12/20 に運営者が決めた。#109 大学芋のあめは、お餅・納豆に続く3作目の「箸で伸ばす」遊びで、
// 題材を変えても同じ遊びに見えた。前は、伸びが元の3割に届かないときしか打ち切れず、公開前に見送ると、同じ形のシリーズがまた作られていた）
// 打ち切ると、その当たりからは題材替えのシリーズを作らず、代わりに、なぜ当たったかを使い遊び方を変えた新作を1件頼む（kind: "learn"）
const seriesEndedWhy = (id: number): string | null => {
  const r = db().prepare("SELECT series_ended FROM projects WHERE id = ?").get(id) as { series_ended: string | null } | undefined;
  return r?.series_ended?.trim() ? r.series_ended.trim() : null;
};
// 打ち切る（公開の判断で、シリーズの作品を見送るときに運営者が選ぶ。loop.ts の decide）。by: 見送ったシリーズの作品
export function endSeries(parent: number, why: string, by: number): void {
  // 理由が空欄なら、確かめられる事実だけを残す（運営者が言っていない理由を書かない。PR #501 の ai-review の指摘）
  const reason = why.trim().slice(0, 200) || "運営者が打ち切りを選んだ（理由の記載なし）";
  db().prepare("UPDATE projects SET series_ended = ?, series_ended_at = datetime('now') WHERE id = ?").run(reason, parent);
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, 'human', 'series-end', ?)")
    .run(parent, `シリーズ #${by} を見送り、この作品の題材替えのシリーズを打ち切りました（${reason}）。代わりに、なぜ当たったかを使い、遊び方を変えた新作を1件作ります`);
}

// その当たりのシリーズで、公開前に見送った数
function droppedSeries(parent: number): number {
  return (db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED} AND ${DROPPED_UNPUBLISHED}`).all(parent) as { ai_reason: string | null }[])
    .filter((p) => seriesParentOf(p.ai_reason) === parent).length;
}
// 公開前の見送りが上限に達して、その当たりのシリーズを終えたか（頼む・作る・ふつうの枠の、どこでも止める。PR #468 の ai-review の指摘）
export const seriesRetriesUsed = (parent: number) => droppedSeries(parent) >= SERIES_RETRY_MAX;

// kind: series = 題材を変えたシリーズを頼む（「広がる」の上限とは別に作れる）・learn = シリーズを区切り、学んだ新作を頼む（why: 区切った理由・lesson: 当たりの教訓）
export type SeriesDue = { id: number; title: string; peak: number; peakDay: string; recent: number; kind: "series" | "learn"; why?: string; lesson?: string | null; core?: string };

// シリーズの案の元の当たり（「#番号 のシリーズ」と書いた #番号。HIT_SERIES_RULE で、reason の最初に、どの案件のシリーズかを書く決まり）
// 「#番号 のシリーズ」「#番号のシリーズ」とそのまま書いたものだけ（「#101 を参考にした別シリーズ」のような言及は、シリーズとみなさない。PR #440 の ai-review の指摘）
// 見るのは、reason の中の最初の #番号 と、そのすぐあとの言葉だけ（「#101 から学んだ。#101 のシリーズではなく…」のように、あとで触れただけのものを、シリーズとみなさない。PR #444 の ai-review の指摘）
const firstTag = (reason: string | null | undefined): { id: number; kind: "series" | "learn" | null } | null => {
  // 「#101 のシリーズではなく」「#101 のシリーズとは別の」「#101 のシリーズにせず」のような打ち消しは、シリーズとみなさない
  // （PR #444 の ai-review の指摘。打ち消しの言い方を並べる形なので、「にせず」「にしない」「にはしない」「から外れ」などは、あとから足した）
  // 「にしない」は「ない・なく・なかっ」まで見る（「#101 のシリーズにしながら」はシリーズ。PR #446 の ai-review の指摘）
  // 「から外」「を外」は「外れ・外す・外し」まで見る（「#101 のシリーズを外野手編として続ける」はシリーズ。PR #446 の ai-review の指摘）
  const m = /#(\d+)\s*(の\s*シリーズ(?!\s*(?:では|でな|でも|とは|と違|と異|じゃ|に(?:は)?せず|に(?:は)?し(?:ない|なく|なかっ)|から外れ|から外す|から外し|を外す|を外し|をやめ|ではない))|から\s*学んだ)?/.exec(reason ?? "");
  if (!m) return null;
  return { id: Number(m[1]), kind: !m[2] ? null : m[2].startsWith("の") ? "series" : "learn" };
};
export const seriesParentOf = (reason: string | null | undefined): number | null => {
  const t = firstTag(reason);
  return t?.kind === "series" ? t.id : null;
};
// 当たりから学んだ新作の元の当たり（「#番号 から学んだ」と書いた #番号。seriesDueIdeaText で、reason の最初に書かせる）
export const learnedFromOf = (reason: string | null | undefined): number | null => {
  const t = firstTag(reason);
  return t?.kind === "learn" ? t.id : null;
};

// 芯を分けた作品（12/27 に運営者が決めた。#125 は #117 のシリーズとして作ったが、運営者の直しで遊び方が大きく変わった（クレープのトンボ回し → 焼いた皮で金魚すくい）。
// シリーズの芯は元の当たりの芯を使うので、そのまま当たると、その作品の次の作品・大きめの更新が、元の当たりの芯で考えられてしまう）
// 分けた作品は、自分の芯を持つ（当たったら AI が芯を書き、運営者が確かめる）。元の当たりの次の作品として数えるのは変えない（すぐまた題材替えを頼まないように）
const coreOwn = (id: number): boolean => !!(db().prepare("SELECT core_own_at FROM projects WHERE id = ?").pluck().get(id) as string | null | undefined);
// 芯をたどる元: シリーズの元をたどるが、芯を分けた作品で止まる（分けた作品のシリーズは、分けた作品の芯を使う）
export function coreRoot(id: number): number {
  let cur = id;
  const seen = new Set<number>([id]);
  // 世代の数で打ち切らない（分けた作品・元がない・同じ作品に戻る、のどれかで止まる。手元のレビューの指摘）
  for (;;) {
    if (coreOwn(cur)) break;
    const r = db().prepare("SELECT ai_reason FROM projects WHERE id = ?").get(cur) as { ai_reason: string | null } | undefined;
    const parent = seriesParentOf(r?.ai_reason);
    if (parent === null || seen.has(parent) || !db().prepare("SELECT 1 FROM projects WHERE id = ?").get(parent)) break;
    seen.add(parent);
    cur = parent;
  }
  return cur;
}
// 芯を分けられない理由（分けられるなら null）。分けられるのは、まだ分けていないシリーズの作品だけ（学んだ新作は、もとから自分の芯を書ける）
export function coreSplitBlock(p: { ai_reason: string | null; core_own_at: string | null; demo: number }): string | null {
  if (p.demo) return "デモの案件では分けられません";
  if (seriesParentOf(p.ai_reason) === null) return "芯を分けられるのは、シリーズの作品だけです";
  if (p.core_own_at) return "もう芯を分けています";
  return null;
}
// 次の作品の初めての公開で、落ち始めるのを待つ元の作品（待たないなら null）。芯を分けた作品は、遊び方が元と違うので待たない（12/27 に運営者が決めた）
export const holdParentOf = (p: { ai_reason?: string | null; core_own_at?: string | null }): number | null => (p.core_own_at ? null : nextWorkParentOf(p.ai_reason));

// シリーズの元をたどった、元の当たりと、何代目のシリーズか（元の当たりは 0）
export function seriesChain(id: number): { root: number; depth: number } {
  let root = id;
  let depth = 0;
  const seen = new Set<number>([id]);
  for (let i = 0; i < 10; i++) {
    const r = db().prepare("SELECT ai_reason FROM projects WHERE id = ?").get(root) as { ai_reason: string | null } | undefined;
    const parent = seriesParentOf(r?.ai_reason);
    if (parent === null || seen.has(parent) || !db().prepare("SELECT 1 FROM projects WHERE id = ?").get(parent)) break;
    seen.add(parent);
    root = parent;
    depth++;
  }
  return { root, depth };
}
// 今日までの、いちばん多い日の訪問
const peakOf = (id: number, today: string): number =>
  (db().prepare("SELECT MAX(v) FROM (SELECT SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' AND day <= ? GROUP BY day)").pluck().get(id, today) as number | null) ?? 0;
// 当たりの教訓（育てる段階に入るときに、なぜ当たったかを書かせている。loop.ts の continueHit・startGrowth）
// 元の当たりと、その作品の両方を、作品の番号を添えて渡す（片方だけにしない。PR #444 の ai-review の指摘）
// 渡すのは、育てる段階に入ったとき（grow の記録のあと）に書いた最初の教訓（なぜ当たったか）。いちばん新しい教訓にしない
// （12/18 に運営者が決めた。#101 のいちばん新しい教訓は「動画で広がった作品は2日でほぼ途絶える」という落ち方の話で、公開前の直しの指示が教訓に入ることもある）。
// 育てる段階に入った記録がない作品（打ち切ったシリーズなど）は、いちばん新しいものを渡す
export const hitLesson = (ids: number[]): string | null => {
  const lines = [...new Set(ids)].flatMap((id) => {
    const grew = db().prepare("SELECT MIN(at) FROM events WHERE project_id = ? AND kind = 'grow'").pluck().get(id) as string | null;
    const t = (grew
      ? db().prepare("SELECT interpretation FROM lessons WHERE project_id = ? AND interpretation IS NOT NULL AND at >= ? ORDER BY id LIMIT 1").pluck().get(id, grew)
      : db().prepare("SELECT interpretation FROM lessons WHERE project_id = ? AND interpretation IS NOT NULL ORDER BY id DESC LIMIT 1").pluck().get(id)) as string | undefined;
    return t ? [`#${id}: ${t}`] : [];
  });
  return lines.length ? lines.join(" / ") : null;
};

// 当たりの作品の芯（12/18 に運営者が決めた。シリーズ・学んだ新作で残すもの。前は芯を書かずに「当たった芯を残す」とだけ渡していて、
// 案を出す AI・採点する AI がそれぞれ芯を推測し、#102 のシリーズの採点では「走者より先に刺す競争」「捕って投げ僅差で刺す」「2段操作」と、見方がそろっていなかった）
// 元の当たりの芯を使う（シリーズのシリーズも、元の当たりの芯を残す）。元の当たりに芯がなければ、その作品の芯
export const HIT_CORE_MAX = 200;
// 学んだ新作（「#番号 から学んだ」）とそのシリーズは、学んだ元の当たりの芯を引き継ぐ（12/18 に運営者が決めた。シリーズを区切っても、芯は新しい作品につなぐ）
// ただし、学んだ新作に運営者が芯を書いたら、そちらを使う
// via: own = その作品（シリーズの元）の芯 / series = シリーズの元の芯 / learn = 学んだ元の当たりの芯
export type HitCore = { id: number; text: string; by: "ai" | "human"; via: "own" | "series" | "learn" };
const coreRow = (id: number) => db().prepare("SELECT hit_core, hit_core_by, ai_reason FROM projects WHERE id = ?").get(id) as { hit_core: string | null; hit_core_by: string | null; ai_reason: string | null } | undefined;
// シリーズの元の芯は、運営者が書いた芯 → 学んだ元の当たりから引き継いだ芯 → AI が書いた芯 の順に使う
// （前は、学んだ新作が当たると AI が芯を書いていたので、その芯より引き継いだ芯を先にする。PR #480 の ai-review の指摘）
export function hitCore(id: number, seen = new Set<number>()): HitCore | null {
  if (seen.has(id)) return null;
  seen.add(id);
  // シリーズの元をたどる。芯を分けた作品で止まる（coreRoot）
  const root = coreRoot(id);
  const r = coreRow(root);
  const rootCore = r?.hit_core?.trim() ? { id: root, text: r.hit_core.trim(), by: (r.hit_core_by === "human" ? "human" : "ai") as HitCore["by"], via: (root === id ? "own" : "series") as HitCore["via"] } : null;
  if (rootCore?.by === "human") return rootCore;
  const from = learnedFromOf(r?.ai_reason);
  if (from !== null) {
    const c = hitCore(from, seen);
    if (c) return { ...c, via: "learn" };
  }
  if (rootCore) return rootCore;
  if (root !== id) {
    const o = coreRow(id);
    if (o?.hit_core?.trim()) return { id, text: o.hit_core.trim(), by: o.hit_core_by === "human" ? "human" : "ai", via: "own" };
  }
  return null;
}
// 芯を書く（by: human = 運営者が案件の画面で書いた・ai = 当たったときに AI が書いた）。AI は、運営者が書いた芯を上書きしない
// 芯の書き換えと、確認の判断待ちを済みにするのは、1つの書き込みにする（片方だけ残らないように。PR #489 の ai-review の指摘）
export function setHitCore(id: number, text: string, by: "ai" | "human"): boolean {
  const t = text.trim().slice(0, HIT_CORE_MAX);
  if (!t) throw new Error("芯を書いてください");
  return db().transaction(() => writeHitCore(id, t, by))();
}
function writeHitCore(id: number, t: string, by: "ai" | "human"): boolean {
  const r = db().prepare(`UPDATE projects SET hit_core = ?, hit_core_by = ?, hit_core_at = datetime('now') WHERE id = ?${by === "ai" ? " AND (hit_core_by IS NULL OR hit_core_by != 'human')" : ""}`).run(t, by, id);
  if (!r.changes) return false;
  db().prepare("INSERT INTO events (project_id, actor, kind, message) VALUES (?, ?, 'hit-core', ?)")
    .run(id, by, `当たった芯を「${t}」に${by === "human" ? "しました（運営者が書いた）" : "しました（AI が教訓と一緒に書いた。運営者が確かめるまで、シリーズ・学んだ新作・大きめの更新の案は考えません）"}。シリーズ・学んだ新作の案出しと採点に渡します`);
  // 運営者が案件の画面で芯を書いたら、その作品の芯の確認の判断待ちは済みにする（確かめたのと同じ）
  if (by === "human") db().prepare("UPDATE approvals SET status = 'approved', comment = COALESCE(comment, '運営者が案件の画面で芯を書いた'), decided_at = datetime('now') WHERE project_id = ? AND kind = 'core' AND status = 'pending'").run(id);
  return true;
}
// AI が書いて、まだ運営者が確かめていない芯か（12/19 に運営者が決めた。AI が書いた芯がずれたまま、シリーズ・学んだ新作・大きめの更新の案出しが始まると、
// 案出し・採点・作ったものが無駄になるため、運営者が確かめる（承認すると運営者が決めた芯になる）まで、その当たりの次の作品と更新は考えない）
// 使う芯（元の当たりから引き継ぐ芯を含む）で見る。芯がない当たりは、待たない
export const hitCoreWaiting = (id: number): boolean => hitCore(id)?.by === "ai";
// シリーズだけの回で使う芯の文。会議を始めるとき（loop.ts の makeSeriesNow）に1回だけ読んで SeriesDue に入れ、案出し・重なりの決まり・採点に同じ文を渡す
// （会議の途中で運営者が芯を直しても、その回は始めたときの文のまま。次の回から効く。PR #477 の ai-review の指摘）
export const dueCore = (d: SeriesDue): string => d.core ?? hitCoreLine(d.id);
// 運営者がこの作品の芯を書けない理由（書けるなら null）。画面（HitCoreCard）と受け口（/api/loop の hit-core）で同じ決まりを使う（PR #480 の ai-review の指摘）
// シリーズの作品は、作品の親子関係で見る（芯の出どころでは見ない）。シリーズの芯は元の当たりの画面で直す
export function coreEditBlock(p: { id: number; ai_reason: string | null }, isHit: boolean): string | null {
  // 芯を分けたシリーズの作品は、当たりの作品と同じ扱い（当たったら書ける。coreRoot が自分になる）
  // シリーズの作品で書けるのは、芯を分けた作品だけ（元の作品が見つからないだけのシリーズの作品は書けない。手元のレビューの指摘）
  if (seriesParentOf(p.ai_reason) !== null && !coreOwn(p.id)) {
    const root = coreRoot(p.id);
    return root !== p.id ? `シリーズの芯は、元の当たり #${root} の画面で直してください` : "シリーズの元の作品が見つからないので、芯を書けません";
  }
  if (!isHit && !hitCore(p.id)) return coreOwn(p.id) ? "芯を分けた作品は、当たると書けます" : "芯を書けるのは、当たりの作品と、当たりから学んだ新作だけです";
  return null;
}
// 案出し・採点に渡す芯の文（芯がなければ空）
export const hitCoreLine = (id: number): string => {
  const c = hitCore(id);
  return c ? `当たった芯（${c.by === "human" ? "運営者が決めた" : "AI が当たった理由から書いた"}。${c.id === id ? "" : c.via === "learn" ? `学んだ元の当たり #${c.id} の芯。` : `元の当たり #${c.id} の芯。`}シリーズ・学んだ新作で必ず残すもの）: ${c.text}` : "";
};

// 次の作品（シリーズか、元にした新作）をまだ頼んでいない当たり（today: 日本時間の今日）
// 当たったらすぐ、次の作品を作り始める（12/15 に運営者が決めた。前は訪問が落ちてから頼んでいて、アイデア出しと作るのに日がかかり、
// 次の作品が出る頃には元の作品がかなり落ちていた。公開は、元の作品が落ち始めるまで待つ。loop.ts の publishStep・publishScheduledDue）
// 当たり: 「広がる」の判定で当たった・育てる段階に入った・継続（loop.ts の isHitProject と同じ）。撤退・お休みにした当たりも見る（育てる段階の判断で撤退になっても、次は作る）
// ただし、いちばん多い日が直近 HIT_RECENT_DAYS 日の中にある当たりだけ（ずっと前の当たりから、今になって次を作らない）
// 次の作品を作った: その当たりの「#番号 のシリーズ」（kind series）・「#番号 から学んだ」（kind learn）の案件（決めていない推しは除く）。当たり1件につき1件（シリーズが伸びなかったときだけ、続けて元にした新作を1件頼む）
export function seriesDue(today: string): SeriesDue[] {
  const hits = db().prepare(
    "SELECT id, title FROM projects WHERE demo = 0 AND stage IN ('live', 'continued', 'killed', 'hold', 'hall') AND (spread_hit = 1 OR growth_phase = 1 OR stage = 'continued') ORDER BY id",
  ).all() as { id: number; title: string }[];
  const out: SeriesDue[] = [];
  const decided = db().prepare(`SELECT id, ai_reason, published_at, spread_hit, ${DROPPED_UNPUBLISHED} AS dropped FROM projects WHERE demo = 0 AND ${DECIDED}`).all() as
    { id: number; ai_reason: string | null; published_at: string | null; spread_hit: number | null; dropped: number }[];
  for (const h of hits) {
    // AI が書いた芯を運営者がまだ確かめていない当たりは、次の作品を頼まない（hitCoreWaiting。確かめたら、次の見回りから頼む）
    if (hitCoreWaiting(h.id)) continue;
    // 元にした新作を作った当たりからは、シリーズも新作も頼まない（種類と日付で絞らずに見る。当たり1件につき1件。PR #444・#447 の ai-review の指摘）
    // 作ったシリーズが伸びなかったときに、元にした新作を頼むのは、区切りの決まりどおり（12/15 に運営者が決めた）
    if (decided.some((k) => k.id !== h.id && learnedFromOf(k.ai_reason) === h.id)) continue;
    const days = db().prepare("SELECT day, SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' AND day <= ? GROUP BY day").all(h.id, today) as { day: string; v: number }[];
    if (!days.length) continue;
    const top = days.reduce((a, b) => (b.v > a.v || (b.v === a.v && b.day < a.day) ? b : a));
    if (top.day < addDays(today, -HIT_RECENT_DAYS)) continue;
    // 元を入れて何作目か（元の当たりは 0）。いちばん多い日の下限（SERIES_PEAK_MIN）は、元の当たりにだけ当てる
    // （シリーズは、シェアで当たりになって訪問が100人に届かなくても、元の当たりの3割に届いたかを見て区切る。PR #444 の ai-review の指摘）
    const { root, depth } = seriesChain(h.id);
    if (depth === 0 && top.v < SERIES_PEAK_MIN) continue;
    const byDay = new Map(days.map((d) => [d.day, d.v]));
    let sum = 0;
    for (let i = 1; i <= SERIES_RECENT_DAYS; i++) sum += byDay.get(addDays(today, -i)) ?? 0;
    const recent = Math.round(sum / SERIES_RECENT_DAYS);
    // シリーズの区切り: 元の当たりより伸びなかったシリーズなら、元にした新作に切り替える（作品数の上限は 12/18 に外した）
    let kind: SeriesDue["kind"] = "series";
    let why: string | undefined;
    // 打ち切ったシリーズ（当たらなかったもの。教訓の材料にも入れる。PR #444 の ai-review の指摘）
    let flopId: number | null = null;
    const rootPeak = depth === 0 ? top.v : peakOf(root, today);
    // すでに作ったシリーズがあれば、種類に関係なく、ふつうはもう頼まない（当たり1件につき1件。PR #447 の ai-review の指摘）
    // 作ったシリーズが当たらずに、公開から SERIES_OBSERVE_DAYS 日たっても元の当たりの3割に届かなければ、区切って元にした新作を頼む（当たったシリーズは、そのシリーズを当たりとして見る）
    // 運営者が打ち切った当たりは、シリーズを作らず、遊び方を変えた新作を頼む（作ったシリーズの伸びは見ない。12/20 に運営者が決めた）
    const ended = seriesEndedWhy(h.id);
    if (ended) {
      out.push({ id: h.id, title: h.title, peak: top.v, peakDay: top.day, recent, kind: "learn", why: `運営者がシリーズを打ち切った（${ended}）`, lesson: hitLesson([h.id, root]), core: hitCoreLine(h.id) });
      continue;
    }
    const all = decided.filter((k) => k.id !== h.id && seriesParentOf(k.ai_reason) === h.id);
    // 公開前に見送ったシリーズは数えない（SERIES_RETRY_MAX 件たまったら、シリーズはもう頼まない。学んだ新作の判断は、公開したシリーズで今までどおり行う）
    const retriesUsed = all.filter((k) => k.dropped).length >= SERIES_RETRY_MAX;
    const kids = all.filter((k) => !k.dropped);
    if (kids.length) {
      const observed = (k: { published_at: string | null }) => !!k.published_at && Date.parse(`${k.published_at.replace(" ", "T")}Z`) <= Date.now() - SERIES_OBSERVE_DAYS * 86_400_000;
      const flop = kids.find((k) => k.spread_hit !== 1 && observed(k) && peakOf(k.id, today) < rootPeak * SERIES_WEAK_RATE);
      if (!flop) continue;
      kind = "learn";
      flopId = flop.id;
      why = `シリーズ #${flop.id} が、公開から${SERIES_OBSERVE_DAYS}日たっても、いちばん多い日の訪問${peakOf(flop.id, today)}人で、元の当たり #${root}（${rootPeak}人）の${Math.round(SERIES_WEAK_RATE * 100)}%に届かなかった`;
    } else if (depth >= 1 && top.v < rootPeak * SERIES_WEAK_RATE) {
      kind = "learn";
      why = `シリーズのいちばん多い日（訪問${top.v}人）が、元の当たり #${root}（${rootPeak}人）の${Math.round(SERIES_WEAK_RATE * 100)}%に届かなかった`;
    }
    if (kind === "series" && retriesUsed) continue;
    out.push({ id: h.id, title: h.title, peak: top.v, peakDay: top.day, recent, kind, ...(kind === "learn" ? { why, lesson: hitLesson([...(flopId ? [flopId] : []), h.id, root]), core: hitCoreLine(h.id) } : {}) });
  }
  return out;
}

// 元の作品が落ち始めたか（12/15 に運営者が決めた。次の作品は、これを満たすか、できてから NEXT_WORK_HOLD_DAYS 日たってから公開する）
// 落ち始め: いちばん多い日より後の、前の日（today の前の日）の訪問が、いちばん多い日の SERIES_FALL_RATE 以下
export function startedFalling(id: number, today: string): { peak: number; peakDay: string; yesterday: number } | null {
  const days = db().prepare("SELECT day, SUM(visits) AS v FROM metrics WHERE project_id = ? AND source != 'simulated' AND day <= ? GROUP BY day").all(id, today) as { day: string; v: number }[];
  if (!days.length) return null;
  const top = days.reduce((a, b) => (b.v > a.v || (b.v === a.v && b.day < a.day) ? b : a));
  const y = addDays(today, -1);
  if (y <= top.day) return null;
  const yesterday = days.find((d) => d.day === y)?.v ?? 0;
  return yesterday <= top.v * SERIES_FALL_RATE ? { peak: top.v, peakDay: top.day, yesterday } : null;
}
// 次の作品（シリーズ・元にした新作）の元の作品（なければ null）
export const nextWorkParentOf = (reason: string | null | undefined): number | null => seriesParentOf(reason) ?? learnedFromOf(reason);

// その当たりのシリーズを、直近 days 日に作ったか（案を選んでから作るまでの間に、同じ当たりのシリーズができていたら、2件目を作らないため。PR #440 の ai-review の指摘）
export function seriesMadeRecently(parent: number, days = 7): boolean {
  // 公開前の見送りが上限に達したら、作ったものとみなす（上限に達する前に選んだ案を、達したあとに作らないように。PR #468 の ai-review の指摘）
  if (seriesRetriesUsed(parent)) return true;
  // 運営者が打ち切ったシリーズは、作ったものとみなす（打ち切る前に選んだ案を、あとで作らないように）
  if (seriesEndedWhy(parent)) return true;
  // 公開前に見送ったシリーズは数えない（作り直す新しいシリーズを、作る門で止めないように。seriesDue と同じ）
  return (db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND id != ? AND ${DECIDED} AND NOT ${DROPPED_UNPUBLISHED} AND ${MADE_AT} >= datetime('now', ?)`).all(parent, `-${days} days`) as { ai_reason: string | null }[])
    .some((p) => seriesParentOf(p.ai_reason) === parent);
}

const dueLine = (d: SeriesDue) => `#${d.id}「${d.title}」（いちばん多い日 ${d.peakDay.slice(5)} に訪問${d.peak}人・直近${SERIES_RECENT_DAYS}日の1日平均 ${d.recent}人）`;

// ふつうのアイデア出しに渡す（「広がる」を出す回だけ）。シリーズは、当たり判定をきっかけに、ふつうのアイデア出しとは別に作る（seriesOnlyIdeaText・loop.ts の makeSeriesNow。12/15 に運営者が決めた）
// ここで渡すのは、シリーズを区切ったあとの、元にした新作だけ（ふつうの枠で作る）
export function seriesDueIdeaText(due: readonly SeriesDue[]): string {
  const learn = due.filter((d) => d.kind === "learn");
  return learn.length
    ? `\n\n当たりのシリーズを区切った（12/15 に運営者が決めた。同じ遊びの題材替えばかりでは飽きられるため、伸びなくなったら（元の当たりの${Math.round(SERIES_WEAK_RATE * 100)}%に届かなくなったら）打ち切る）:\n${learn.map((d) => `- ${dueLine(d)}。区切った理由: ${d.why}${d.lesson ? `\n  なぜ当たったか（教訓）: ${d.lesson}` : ""}${d.core ? `\n  ${d.core}` : ""}`).join("\n")}\n「広がる」の案のうち1件は、この当たりがなぜ当たったか（教訓）を使い、遊び方（何を、どう操作して、どんな形の結果が出るか）を変えた新作にする（reason の最初に「#番号 から学んだ」と書き、何を学んで何を変えたかを続ける。同じ遊びで題材を替えただけのシリーズにはしない）。${learn.some((d) => d.core) ? "当たった芯が書いてある当たりは、芯は残し、題材と遊び方を変える。" : ""}この新作は、ふつうの枠で作る`
    : "";
}

// シリーズだけのアイデア出しに渡す（loop.ts の makeSeriesNow。当たり判定のあと、ふつうのアイデア出しとは別に、3社がこの当たりのシリーズだけを出す）
// 元の作品の中身（何をする遊びか）と、なぜ当たったか（教訓）を渡す
export function seriesOnlyIdeaText(d: SeriesDue): string {
  const p = db().prepare("SELECT target, problem, solution FROM projects WHERE id = ?").get(d.id) as { target: string; problem: string; solution: string } | undefined;
  const { root } = seriesChain(d.id);
  const lesson = hitLesson([d.id, root]);
  const core = dueCore(d);
  return `\n\n今回は、当たりの作品のシリーズだけを出す回（12/15 に運営者が決めた。当たりが出たらすぐ、当たった芯を残して題材を変えたシリーズを作り始める。公開は、元の作品が落ち始めてから）:
- ${dueLine(d)}${p ? `\n  対象: ${p.target}\n  刺さる気持ち: ${p.problem}\n  中身: ${p.solution}` : ""}${lesson ? `\n  なぜ当たったか（教訓）: ${lesson}` : ""}${core ? `\n  ${core}` : ""}
すべての案を、この作品の当たった芯（${core ? "上に書いた芯。題材や操作の細部ではない" : "何を、どう操作して、どんな形の結果が出るかのうち、当たった理由になった所"}）を残したまま、題材を変えたシリーズにする。${core ? "シリーズなので、題材が元の作品に近くてもよい（同じ競技の別の場面など）。" : ""}当たった理由（教訓）が、新しい題材でも同じように効くものを選ぶ
そのうえで、新しい題材ならではの遊びの違いを1つ必ず入れる（操作・勝ち方・結果の形のどれか。例: お餅を引く遊びの納豆版なら、引く前に混ぜる回数で糸の本数と粘りが決まる。12/16 に運営者が決めた。題材と見た目を替えただけでは、元の作品を遊んだ人には同じ遊びに見え、新しさがなかった）。仕組みを足しすぎて、${core ? "手軽さ・分かりやすさ" : "当たった芯（手軽さ・分かりやすさ）"}を崩さない
reason の最初に「#${d.id} のシリーズ」と書き、何の題材に変えたか・何を残し、何を題材ならではに変えたかを続ける。元の作品・既にある案件・最近出た案と、題材が同じ言い換えは出さない。ねらいは spread`;
}
// 朝会に渡す
export function seriesDuePlanText(due: readonly SeriesDue[]): string {
  const series = due.filter((d) => d.kind === "series");
  const learn = due.filter((d) => d.kind === "learn");
  return [
    series.length ? `当たりの作品が出た（当たった芯を残して題材を変え、題材ならではの遊びの違いを1つ入れたシリーズを、当たり判定のあと、ふつうのアイデア出しとは別に1件作り始める。枠や今日の計画では止めない。公開は、元の作品が落ち始めてから）: ${series.map(dueLine).join(" / ")}` : "",
    learn.length ? `当たりのシリーズを区切った（次のアイデア出しで、なぜ当たったかを使い、遊び方を変えた新作を1件作る。ふつうの枠で作る）: ${learn.map((d) => `${dueLine(d)}・${d.why}`).join(" / ")}` : "",
  ].filter(Boolean).join("\n");
}

// そのシリーズの案を作ってはいけない理由（なければ null）。特別枠かどうかに関係なく、ふつうの枠でも止める（PR #444 の ai-review の指摘）
// - その作品のシリーズを打ち切り、学んだ新作を頼んでいる
export function seriesRefusal(reason: string | null | undefined, today: string): string | null {
  const parent = seriesParentOf(reason);
  if (parent === null) return null;
  if (seriesRetriesUsed(parent)) return `#${parent} のシリーズは、公開前に${SERIES_RETRY_MAX}件見送ったので終えたため`;
  if (seriesEndedWhy(parent)) return `#${parent} のシリーズは、運営者が打ち切ったため`;
  // 打ち切って学んだ新作を作ったら、そのシリーズはもう作らない（学んだ新作を作ると seriesDue の一覧から外れるので、別に見る。作品数の上限を外したので、ここで止める。PR #480 の ai-review の指摘）
  if ((db().prepare(`SELECT ai_reason FROM projects WHERE demo = 0 AND ${DECIDED} AND id != ?`).pluck().all(parent) as (string | null)[]).some((r) => learnedFromOf(r) === parent)) return `#${parent} のシリーズは打ち切り、学んだ新作を作ったため`;
  if (seriesDue(today).some((d) => d.id === parent && d.kind === "learn")) return `#${parent} のシリーズは打ち切り、学んだ新作を頼んでいるため`;
  return null;
}

// シリーズに宣伝を渡したか（12/15 に運営者が決めた。その当たりのシリーズが公開されたら、元の当たりの自動の宣伝は止める。ページは公開したまま）
// シリーズは、当たりの訪問が落ちてきたときにだけ作るので、公開されたら、人を呼ぶ役はシリーズに移す
export function seriesTookOver(projectId: number): number | null {
  const rows = db().prepare(
    `SELECT id, ai_reason FROM projects WHERE demo = 0 AND ${DECIDED} AND id != ? AND public_version IS NOT NULL AND stage NOT IN ('killed', 'rejected')`,
  ).all(projectId) as { id: number; ai_reason: string | null }[];
  return rows.find((r) => seriesParentOf(r.ai_reason) === projectId)?.id ?? null;
}
