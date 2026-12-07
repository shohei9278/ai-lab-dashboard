import { callJson, isObj } from "./ai";
import { db, getSettings } from "./db";
import { logEvent } from "./loop";
import { recordSearchCosts, searchEach, type SearchVia } from "./xPost";
import { external } from "./untrusted";

// 「こういうの欲しい」の声
// アイデアを出す日に、X で「〇〇できるアプリ欲しい」「誰か作って」などの投稿を探し、AIがプロダクトの需要だけを残す。
// いいねの数は「自分も欲しい」人の数の目安。アイデア出しに渡し、声から生まれた案件には元の声を残す。
// 投稿者への返信・メンション・引用はしない（拾うだけ）

export type UserWant = {
  id: number; at: string; tweet_id: string; url: string; text: string; posted_at: string | null;
  likes: number | null; reposts: number | null; bookmarks: number | null; replies: number | null;
  status: "ok" | "rejected"; who: string | null; problem: string | null; note: string | null;
  idea_used_at?: string | null; // 最後にアイデア出しに渡した時刻（UTC）。空はまだ渡していない
};

// 「アプリが欲しい」と言葉にしていなくても、アプリで解決できそうな困りごとも読む
export const WANT_QUERIES = [
  "(欲しい OR ほしい OR ないかな OR ないのかな OR あったらいいのに OR 誰か作って OR 作ってほしい) (アプリ OR ツール OR サービス OR サイト) -is:retweet -is:reply lang:ja",
  "(面倒 OR めんどくさい OR 不便 OR 手間 OR どうにかならない) (管理 OR 記録 OR 計算 OR 予約 OR 手続き OR 共有 OR 入力) -is:retweet -is:reply lang:ja",
  "(おすすめのアプリ OR いいアプリ OR 便利なツール OR いいツール) (ない OR ありますか OR 教えて OR 探してる) -is:retweet -is:reply lang:ja",
];

export function listWants(): (UserWant & { project_id: number | null; project_title: string | null })[] {
  return db().prepare(
    `SELECT w.*, p.id AS project_id, p.title AS project_title FROM user_wants w LEFT JOIN projects p ON p.want_id = w.id
     WHERE w.status = 'ok' GROUP BY w.id ORDER BY w.id DESC LIMIT 100`,
  ).all() as (UserWant & { project_id: number | null; project_title: string | null })[];
}

export function getWant(id: number): UserWant | undefined {
  return db().prepare("SELECT * FROM user_wants WHERE id = ?").get(id) as UserWant | undefined;
}

export function deleteWant(id: number) {
  db().prepare("UPDATE user_wants SET status = 'rejected', note = '運営者が外しました' WHERE id = ?").run(id);
}

// 前回の検索のあとの投稿を読み、いいね5以上のものをAIに選り分けさせる
export async function searchWants(since: string): Promise<{ read: number; added: number; error?: string }> {
  const s = getSettings();
  if (s.wantsPerQuery <= 0) return { read: 0, added: 0 };
  let read = 0;
  // 実際にかかった、読み取り先（twitterapi.io・X の公式）ごとの費用（xPost.ts の searchEach）
  let costs: { via: SearchVia; usd: number }[] = [];
  try {
    const all: { id: string; text: string; created_at?: string; likes: number; reposts: number; bookmarks: number; replies: number }[] = [];
    const found = await searchEach(WANT_QUERIES, s.wantsPerQuery, since, (n) => { read += n; });
    costs = found.costs;
    if (found.note) logEvent(null, "system", "wants-error", found.note);
    // 途中で失敗しても、それまでに読めた分は選り分ける（前回の日時は進むので、ここで捨てると二度と読まない）
    if (found.error) logEvent(null, "system", "wants-error", `「欲しい」の声の検索が途中で失敗（読めた${read}件は選り分けます）: ${found.error}`);
    for (const p of found.posts) {
      const m = p.public_metrics;
      if (m) all.push({ id: p.id, text: p.text, created_at: p.created_at, likes: m.like_count, reposts: m.retweet_count, bookmarks: m.bookmark_count ?? 0, replies: m.reply_count });
    }
    const known = new Set((db().prepare("SELECT tweet_id FROM user_wants").all() as { tweet_id: string }[]).map((x) => x.tweet_id));
    const cands = all.filter((x) => x.likes >= 5 && !known.has(x.id)).sort((a, b) => b.likes - a.likes).slice(0, 40);
    if (!cands.length) {
      logEvent(null, "system", "wants-search", `Xで「欲しい」の声を検索: ${read}件を読み、新しい声はありませんでした`);
      return { read, added: 0, error: found.error };
    }
    // AIの選り分けは、呼び出しの失敗（混雑など）なら1回だけやり直す。それでも失敗したら、読めた声は使えない（前回の日時は進むので、次の検索でも読まない）
    const select = () => callJson<{ items: { n: number; keep: boolean; who: string; problem: string; note: string }[] }>({
      purpose: "「欲しい」の声の選別",
      system: `あなたはプロダクトのリサーチャーです。Xの投稿から、個人や小さなチームが作れるプロダクト（アプリ・Webサービス・ツール・デジタル商品など）への需要だけを選びます。
残すもの: 「〇〇できるアプリが欲しい」「〇〇を管理するツールないかな」のように、困りごとや欲しい機能が読み取れるもの。製品の名前が出ていなくても、「毎回〇〇の計算が面倒」のように、アプリやツールで解決できそうな具体的な困りごとも残す
外すもの: ただの愚痴で解決したいことが読み取れないもの、物を買いたい話（服・家電など）、特定の会社の既存サービスへの不満や要望だけのもの、冗談・大喜利、宣伝、政治・事件の話、医療・法律・お金の助言が必要なもの、誰かを攻撃する話
残すものは、who（どんな人か。投稿から読み取れる範囲で短く。個人を特定する情報は書かない）と problem（何に困っていて、何が欲しいか。1文）を書く。外すものは note に理由を短く書く。
形式: {"items":[{"n":番号,"keep":true,"who":"","problem":"","note":""}]}`,
      user: external(cands.map((c, i) => `【${i + 1}】いいね${c.likes}・ブックマーク${c.bookmarks}・返信${c.replies}\n${c.text.slice(0, 400)}`).join("\n\n")),
      validate: (v): v is { items: { n: number; keep: boolean; who: string; problem: string; note: string }[] } => isObj(v) && Array.isArray(v.items),
    });
    let out: Awaited<ReturnType<typeof select>>;
    try {
      out = await select();
    } catch {
      await new Promise((ok) => setTimeout(ok, 5000));
      try {
        out = await select();
      } catch (e) {
        logEvent(null, "system", "wants-error", `「欲しい」の声のAIの選り分けに2回失敗したため、読めた${cands.length}件の声は使えませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
        throw e;
      }
    }
    const insert = db().prepare(
      `INSERT OR IGNORE INTO user_wants (tweet_id, url, text, posted_at, likes, reposts, bookmarks, replies, status, who, problem, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let added = 0;
    for (const it of out.items) {
      const c = cands[Number(it.n) - 1];
      if (!c) continue;
      const keep = it.keep === true && typeof it.problem === "string" && it.problem.trim() !== "";
      insert.run(c.id, `https://x.com/i/web/status/${c.id}`, c.text.slice(0, 1000), c.created_at ? c.created_at.slice(0, 19).replace("T", " ") : null,
        c.likes, c.reposts, c.bookmarks, c.replies, keep ? "ok" : "rejected",
        keep ? String(it.who ?? "").slice(0, 100) : null, keep ? it.problem.slice(0, 300) : null, typeof it.note === "string" ? it.note.slice(0, 200) : null);
      if (keep) added++;
    }
    logEvent(null, "system", "wants-search", `Xで「欲しい」の声を検索: ${read}件を読み、${cands.length}件をAIが見て、${added}件を残しました`);
    return { read, added, error: found.error };
  } finally {
    recordSearchCosts("Xで「欲しい」の声を検索", costs);
  }
}

// アイデア出しに渡す声（まだ案件になっていないもの・直近60日）。まだ渡していない声を先に入れ、足りなければ渡したことのある声で埋める（どちらもいいねの多い順）
// 選んだ声には、渡した時刻の印を付ける（いいね順の上位12件だけが渡り続け、残りの声が一度もアイデア出しに届いていなかったため。12/4 に運営者が決めた）
// 1回のアイデア出しでは、始めに一度だけ選び、各社に同じ声を同じ順番で渡す（loop.ts の ideaMaterials。PR #312 の ai-review の指摘）
// mark: 渡した印を付けるか（見るだけのアイデア出しでは付けない）
export function wantsForIdeas(limit = 12, mark = true): UserWant[] {
  const rows = db().prepare(
    `SELECT w.* FROM user_wants w WHERE w.status = 'ok' AND w.at >= datetime('now', '-60 days')
     AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.want_id = w.id)
     ORDER BY w.idea_used_at IS NOT NULL, COALESCE(w.likes, 0) DESC, w.id DESC LIMIT ?`,
  ).all(limit) as UserWant[];
  if (mark && rows.length) db().prepare("UPDATE user_wants SET idea_used_at = datetime('now') WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(rows.map((r) => r.id)));
  return rows;
}

// 声を使うねらい（困りごと・欲しいものから作る案）。広がる・また来てもらうの回には渡さない（12/4 に運営者が決めた）
export const WANT_AIMS = ["useful", "demand"] as const;

// その回に頼むねらいで、声を渡すか（空＝ねらいを決めずに頼む回なら渡す）
export const wantsAimed = (aims: readonly string[]) => !aims.length || aims.some((a) => (WANT_AIMS as readonly string[]).includes(a));

// aims: その回に頼むねらい。picked: その回のはじめに選んだ声（なければここで選ぶ）
export function wantsText(aims: readonly string[] = [], picked?: UserWant[]): string {
  if (!wantsAimed(aims)) return "";
  const list = picked ?? wantsForIdeas();
  if (!list.length) return "";
  return `\n\nXで見つけた「こういうの欲しい」の声（いいねは「自分も欲しい」人の数の目安。この困りごとから案を作ってよい。使うのは、ねらいが役に立つ（useful）か需要を確かめる（demand）の案だけ。広がる・また来てもらうの案には使わない。声から作ったときは want_id に声の番号を書く。投稿者への返信・メンション・引用を届け方にしない）:\n${external(list.map((w) => `- 声${w.id}（いいね${w.likes ?? 0}）: ${w.who ? `${w.who}が、` : ""}${w.problem}`).join("\n"))}`;
}
