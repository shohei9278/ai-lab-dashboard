import fs from "node:fs";
import path from "node:path";
import { dataDir, db } from "./db";
import { playVideoPath } from "./playVideo";
import { toolShotFile } from "./publish";
import { promoVideo } from "./sns";

// 本番の置き場（Railway のボリューム）の片付け（12/16 に運営者が決めた）
// 置き場が434MBで、バックアップ・遊ぶ様子の動画・画面の写真で使用率100%になり、ツールのチェックが「空きがない」で失敗した（backup.ts は手元の写しを1件にした）
// 12/28 にも100%になり、録画が「空きがない」で失敗した。運営者が「動画は公開時しか使わないし、投稿したら早めに消してよい」と決めたので、早めに消す形にした
// - 動画: 残すのは、各作品の、まだ動画付きで投稿していない「投稿に使う1本」（sns.ts の promoVideo）と「最新の使える1本」。
//   動画付きで投稿したあとも POSTED_KEEP_DAYS 日は残す（Buffer が取りに来る・出し直すため）。当たりの作品と、当たりかをまだ判定していない「広がる」の作品は、見本に使う1本を残す（gameRefs.ts の自分たちの当たり）
//   それ以外（作り直す前の版の動画・同じ版の前の録画・確かめで落ちた録画・投稿して日がたった動画）は、FRESH_HOURS 時間より古ければ消す。動画の写真（同じ名前の .jpg）も一緒に消す
//   消したあとで宣伝に動画が要るときは、その場で作り直す（plan.ts の startVideoForPromo。1日の上限まで）
// - 写真: 作り直す前の版の写真（p{案件}-v{版} で始まり、今の版でも公開中の版でもないもの）は、FRESH_HOURS 時間より古ければ消す。
//   ほかの写真は KEEP_DAYS 日より古ければ消す。各作品の今の版・公開中の版の「何も押す前の1画面」（一覧のカードとシェア画像に上げる写真）は残す
// 新しいもの（FRESH_HOURS 時間以内）には触らない（チェックや投稿の途中のものを消さないため）
export const KEEP_DAYS = 14;
export const FRESH_HOURS = 24;
export const POSTED_KEEP_DAYS = 2;

type Result = { videos: number; thumbs: number; shots: number; bytes: number };

// 見ている間にほかの処理が消したファイル（ENOENT）は飛ばす。1件の失敗で片付け全体を止めない
// limitOf: そのファイルを消してよい、いちばん新しい更新時刻（null なら消さない）
function oldFiles(dir: string, limitOf: (file: string) => number | null): { file: string; bytes: number }[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((file) => {
    const limit = limitOf(file);
    if (limit === null) return [];
    try {
      const st = fs.statSync(path.join(dir, file));
      return st.isFile() && st.mtimeMs < limit ? [{ file, bytes: st.size }] : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  });
}

const fileExists = (f: string) => {
  const p = playVideoPath(f);
  return p !== null && fs.existsSync(p);
};

// その動画を作ったあとに、その作品を動画付きで投稿した、いちばん新しい時刻（ミリ秒。なければ null）
// どの動画を付けたかは記録していないので、動画を作ったあとの動画付きの投稿は、その動画か、それより新しい動画を付けたとみなす
function postedAfter(projectId: number, file: string): number | null {
  const at = db().prepare(`SELECT MAX(s.posted_at) FROM sns_posts s JOIN play_videos v ON v.project_id = s.project_id AND v.file = ?
    WHERE s.project_id = ? AND s.status = 'posted' AND s.media = 'video' AND s.posted_at IS NOT NULL AND s.posted_at >= v.at`).pluck().get(file, projectId) as string | null;
  return at ? Date.parse(`${at.replace(" ", "T")}Z`) : null;
}

// 残す動画（各作品の、投稿に使う1本と、ファイルが残っているうちで最新の使える1本。動画付きで投稿して POSTED_KEEP_DAYS 日たったものは残さない。それぞれの写真も）
// 最新の行のファイルが消えていたら、その前の行を見る（でないと、使える動画を全部消してしまう）
export function keptVideos(now = Date.now()): Set<string> {
  const keep = new Set<string>();
  const add = (file: string | null | undefined) => {
    if (!file) return;
    keep.add(file);
    keep.add(file.replace(/\.mp4$/, ".jpg"));
  };
  const postedLimit = now - POSTED_KEEP_DAYS * 86_400_000;
  const ids = db().prepare("SELECT DISTINCT project_id FROM play_videos").pluck().all() as number[];
  for (const id of ids) {
    const latest = (db().prepare("SELECT file FROM play_videos WHERE project_id = ? AND ok = 1 ORDER BY id DESC").pluck().all(id) as string[]).find(fileExists);
    for (const f of [promoVideo(id)?.file ?? null, latest ?? null]) {
      if (!f) continue;
      const posted = postedAfter(id, f);
      if (posted === null || posted >= postedLimit) add(f);
    }
  }
  // POSTED_KEEP_DAYS 日以内の動画付きの投稿に使った動画も残す。投稿のあとに録り直して、上の2本から外れても消さない
  // どれを付けたかは記録していないので、投稿の時点で使えた動画のうち、いちばん新しい動画・投稿文のあるいちばん新しい動画（promoVideo は投稿文のないものを使わない）・ルーティンの動画（投稿はこれを先に使う）を残す
  const recentPosts = db().prepare(`SELECT project_id, posted_at FROM sns_posts WHERE status = 'posted' AND media = 'video' AND posted_at IS NOT NULL AND posted_at >= ?`)
    .all(new Date(postedLimit).toISOString().slice(0, 19).replace("T", " ")) as { project_id: number; posted_at: string }[];
  for (const r of recentPosts) {
    const rows = db().prepare("SELECT file, source, caption FROM play_videos WHERE project_id = ? AND ok = 1 AND at <= ? ORDER BY at DESC, id DESC").all(r.project_id, r.posted_at) as { file: string; source: string | null; caption: string }[];
    const usable = rows.filter((x) => fileExists(x.file));
    add(usable[0]?.file);
    add(usable.find((x) => x.caption?.trim())?.file);
    add(usable.find((x) => x.source === "routine")?.file);
  }
  // 当たりの作品（当たりの印か「続ける」）と、当たりかをまだ判定していない「広がる」の作品は、見本に使う1本を残す
  // （判定の前に消すと、当たりになったときに見本に入れる動画がない）。選び方は gameRefs.ts の自分たちの当たりと同じ（公開中の版まででいちばん新しい版の、ルーティンの動画を先に）
  const hits = db().prepare(`SELECT id, public_version AS v FROM projects WHERE demo = 0 AND public_version IS NOT NULL
    AND (spread_hit = 1 OR stage = 'continued' OR (aim = 'spread' AND spread_hit IS NULL)) AND stage NOT IN ('killed', 'rejected')`).all() as { id: number; v: number }[];
  for (const h of hits) {
    const rows = db().prepare(`SELECT file FROM play_videos WHERE project_id = ? AND ok = 1 AND version <= ?
      ORDER BY version DESC, (COALESCE(source, '') = 'routine') DESC, id DESC`).pluck().all(h.id, h.v) as string[];
    add(rows.find(fileExists));
  }
  return keep;
}

// 残す写真（各作品の今の版・公開中の版の、何も押す前の1画面）
export function keptShots(): Set<string> {
  const keep = new Set<string>();
  for (const r of versionRows()) for (const v of [r.lp_version, r.public_version]) {
    const f = v ? toolShotFile(r.id, v) : null;
    if (f) keep.add(f);
  }
  return keep;
}

const versionRows = () => db().prepare("SELECT id, lp_version, public_version FROM projects").all() as { id: number; lp_version: number | null; public_version: number | null }[];

// 作り直す前の版の写真か（p{案件}-v{版} で始まり、その案件の今の版でも公開中の版でもない。案件がないものは違うとみなし、ふつうの日数で消す）
export function oldVersionShot(file: string, current: Map<number, [number | null, number | null]>): boolean {
  const m = /^p(\d+)-v(\d+)(?=[-_.])/.exec(file);
  if (!m) return false;
  const c = current.get(Number(m[1]));
  if (!c) return false;
  const v = Number(m[2]);
  return v !== c[0] && v !== c[1];
}

export function cleanupStorage(now = Date.now()): Result {
  const out: Result = { videos: 0, thumbs: 0, shots: 0, bytes: 0 };
  const fresh = now - FRESH_HOURS * 3_600_000;
  const vdir = dataDir("videos");
  const vkeep = keptVideos(now);
  for (const f of oldFiles(vdir, (file) => (vkeep.has(file) ? null : fresh))) {
    fs.rmSync(path.join(vdir, f.file), { force: true });
    if (f.file.endsWith(".mp4")) out.videos++;
    else out.thumbs++;
    out.bytes += f.bytes;
  }
  const sdir = dataDir("screenshots");
  const skeep = keptShots();
  const current = new Map(versionRows().map((r) => [r.id, [r.lp_version, r.public_version] as [number | null, number | null]]));
  const old = now - KEEP_DAYS * 86_400_000;
  for (const f of oldFiles(sdir, (file) => (skeep.has(file) ? null : oldVersionShot(file, current) ? fresh : old))) {
    fs.rmSync(path.join(sdir, f.file), { force: true });
    out.shots++;
    out.bytes += f.bytes;
  }
  return out;
}

// 1日1回だけ動かす（見回りから呼ぶ。サーバーを入れ替えた日は、もう1回動くことがある）
let lastDay = "";
export function maybeCleanupStorage(now = Date.now()): Result | null {
  const day = new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
  if (day === lastDay) return null;
  lastDay = day;
  return cleanupStorage(now);
}
