import { callJson, isObj } from "./ai";
import { db } from "./db";
import { MODELS, currentModelId, getModel } from "./models";
import { logEvent } from "./loop";
import { SCORE_RULES, adjustScores, members, scoringExisting } from "./weekly";

// 朝会の仮の採点（運営者が決めた）
// 点のない提案は、月曜の定例会議で採点されるまで自動の依頼の対象に入らず、最長で1週間近く待っていた。重要そうなものは早く直したい。
// - 毎朝の朝会（plan.ts の createPlan）のあとに、まだ点のない返事待ちの提案を、3社が作者を伏せて採点し、仮の点を付ける（score_provisional = 1）
// - 仮の点で7点以上なら、月曜を待たずに自動の依頼の対象にする（autoAsk.ts）
// - 仮の点で5点未満なら、月曜を待たずに見送りにする（定例会議でも5点未満は見送りなので、月曜まで待たせても片付くだけ。12/5 に運営者が決めた。
//   前は点のぶれを心配して見送らなかったが、提案箱の採点待ちが仕組みの詰まりの一番になったため）
// - 月曜の定例会議で、1週間分をまとめて採点し直し、正式な点にする（採点者ごとの甘さ・辛さをならす・同じ提案をまとめる・5点未満を見送る）
// 採点するものは、定例会議と同じ決まり（weekly.ts の scoringExisting。運営者の提案・コードの見直しの守り・Claude Code に頼んだもの・似た話題作の知らせ・週の外の調べものの提案は採点しない）
export const PROVISIONAL_MAX = 20; // 1回の朝会で採点する数（古い順）
// 仮の点は、提案ごとに1社で付ける（12/16 に運営者が決めた。3社で付けていて、直近7日で約2.7ドルかかっていた。月曜の定例会議で3社が採点し直して正式な点にするので、仮の点は1社で足りる）
// 採点するのは、その提案を出していない会社のうち、いちばん安い AI（失敗したら、その提案は次の朝会でまた採点する）
export const PROVISIONAL_MIN_SCORERS = 1;

type Ask = typeof callJson;

// 仮の点がこれより低い返事待ちの提案は、朝会で見送りにする（定例会議の見送りの線と同じ）
export const PROVISIONAL_DECLINE_BELOW = 5;

// 仮の点が低い返事待ちの提案を見送りにする（Claude Code に頼んだものは見送らない。定例会議の applyMeetingScore と同じ条件）。見送った数を返す
// 前の朝会で仮の点が付いたまま残っているものも、ここで片付ける
export function declineLowProvisional(): number {
  const rows = db().prepare(`SELECT id, score FROM plan_requests WHERE status = 'open' AND source NOT IN ('similar', 'outside') AND score_provisional = 1 AND score < ? AND ai_fix_at IS NULL`).all(PROVISIONAL_DECLINE_BELOW) as { id: number; score: number }[];
  // 読んだときと同じ点のままのときだけ見送る（読んだあとに点が変わっていたら、次の朝会で見直す。PR #317 の ai-review の指摘）
  const upd = db().prepare("UPDATE plan_requests SET status = 'declined', note = ?, decided_at = datetime('now') WHERE id = ? AND status = 'open' AND score_provisional = 1 AND score = ? AND ai_fix_at IS NULL");
  let n = 0;
  for (const r of rows) n += upd.run(`朝会の仮の採点で低評価（${r.score}点）のため自動で見送り`, r.id, r.score).changes;
  if (n) logEvent(null, "ai", "provisional-score", `朝会の仮の点が${PROVISIONAL_DECLINE_BELOW}点未満の提案${n}件を、月曜を待たずに見送りにしました`);
  return n;
}

// 提案を出した会社（一覧から外した前のモデルは、代わりのモデルの会社。models.ts の RETIRED）。AI でない提案者は null
const providerOf = (id: string | null) => (id ? MODELS.find((m) => m.id === currentModelId(id))?.provider ?? null : null);
// その AI が採点してよい提案か（同じ会社の AI は、別のモデルでも採点しない。作者は伏せてあるが、自分の会社の案をひいきしないように）
export const canScore = (modelId: string, proposer: string | null) => { const p = providerOf(proposer); return p === null || getModel(modelId).provider !== p; };

// 入った日時の古い順（同じ日時なら番号順）。PR #183 の ai-review の指摘
// scorers を渡すと、そのうち1社でも採点できる提案だけから選ぶ（採点できる会社がいない提案で、1回の枠を埋めないように。PR #461 の ai-review の指摘）
export const unscoredProposals = (scorers?: string[]) => scoringExisting().filter((r) => r.score === null && (!scorers || scorers.some((m) => canScore(m, r.proposer ?? null)))).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id).slice(0, PROVISIONAL_MAX);

export async function scoreProvisional({ material, ask = callJson }: { material: string; ask?: Ask }): Promise<{ scored: number; high: number; declined: number }> {
  const list = members();
  const rows = unscoredProposals(list);
  if (!rows.length || list.length < PROVISIONAL_MIN_SCORERS) return { scored: 0, high: 0, declined: declineLowProvisional() };
  const order = rows.map((_, i) => i).sort(() => Math.random() - 0.5);
  const label = (i: number) => `P${order.indexOf(i) + 1}`;
  // 提案ごとに、出していない会社のうちいちばん安い AI を1社だけ選ぶ（同じ値段なら一覧の順）
  const cheap = [...list].sort((a, b) => getModel(a).inputPerM - getModel(b).inputPerM);
  const scorerOf = rows.map((r) => cheap.find((m) => canScore(m, r.proposer ?? null)) ?? null);
  const got = await Promise.allSettled(list.map((modelId) => {
    // 自分の会社が出した提案は採点しない（canScore）
    const mine = rows.map((r, i) => ({ r, i })).filter((x) => scorerOf[x.i] === modelId).sort((a, b) => order.indexOf(a.i) - order.indexOf(b.i));
    if (!mine.length) return Promise.resolve({ who: modelId, scores: [] as { id: string; score: number }[] });
    return ask<{ scores: { id: string; score: number }[] }>({
      purpose: "朝会（提案の仮の採点）",
      modelId,
      system: `提案箱に入った、まだ点のない改善案を採点します。だれの案かは伏せてあります。点は仮の点で、7点以上なら月曜の定例会議を待たずに直す対象になります（定例会議で、1週間分をまとめて採点し直します）。
${SCORE_RULES}
早く直すべき重要なものだけが7点以上になるようにする
形式: {"scores":[{"id":"P1","score":点}]}`,
      user: `${material}\n\n採点する案:\n${mine.map((x) => `【${label(x.i)}】（${x.r.target === "system" ? "仕組み" : "運営者"}向け）${x.r.title}: ${x.r.how ?? ""}（根拠: ${x.r.why ?? ""}）`).join("\n")}`,
      validate: (v): v is { scores: { id: string; score: number }[] } => isObj(v) && Array.isArray(v.scores),
    }).then((o) => ({ who: modelId, scores: o.scores }));
  }));
  const per = rows.map((_, i) => got.flatMap((g) => {
    if (g.status !== "fulfilled") return [];
    const s = g.value.scores.find((x) => isObj(x) && String(x.id).trim() === label(i));
    return s && Number.isFinite(Number(s.score)) ? [{ who: g.value.who, score: Math.max(1, Math.min(10, Number(s.score))) }] : [];
  }));
  const adjusted = adjustScores(per);
  let scored = 0;
  let high = 0;
  const upd = db().prepare("UPDATE plan_requests SET score = ?, score_provisional = 1 WHERE id = ? AND status = 'open' AND score IS NULL AND ai_fix_at IS NULL");
  rows.forEach((r, i) => {
    if (per[i].length < PROVISIONAL_MIN_SCORERS) return;
    const sc = Math.round(adjusted[i] * 10) / 10;
    if (upd.run(sc, r.id).changes) {
      scored++;
      if (sc >= 7) high++;
    }
  });
  const failed = got.filter((g) => g.status === "rejected").length;
  if (scored || failed) logEvent(null, "ai", "provisional-score", `朝会で、点のない提案${rows.length}件に仮の点を付けました（${scored}件・7点以上は${high}件で、月曜を待たずに自動の依頼の対象）${failed ? `。${failed}社の採点を取れませんでした` : ""}`);
  return { scored, high, declined: declineLowProvisional() };
}
