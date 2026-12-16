import fs from "node:fs";
import path from "node:path";
import { dataDir, db } from "./db";
import { playVideoPath } from "./playVideo";
import { toolShotFile } from "./publish";
import { promoVideo } from "./sns";

// 本番の置き場（Railway のボリューム）の片付け（12/16 に運営者が決めた）
// 置き場が434MBで、バックアップ・遊ぶ様子の動画・画面の写真で使用率100%になり、ツールのチェックが「空きがない」で失敗した（backup.ts は手元の写しを1件にした）
// - 動画: 宣伝の投稿に使うのは、各作品の公開中の版のいちばん新しい使える1本（sns.ts の promoVideo）。それと各作品の最新の1本は残し、
//   それ以外で KEEP_DAYS 日より古いもの（作り直す前の版の動画・前の仕組みの録画）を消す。動画の写真（同じ名前の .jpg）も一緒に消す
// - 写真: チェックで撮った写真のうち、KEEP_DAYS 日より古いものを消す。各作品の今の版・公開中の版の「何も押す前の1画面」（一覧のカードとシェア画像に上げる写真）は残す
// 新しいもの（KEEP_DAYS 日以内）には触らない（チェックや投稿の途中のものを消さないため）
export const KEEP_DAYS = 14;

type Result = { videos: number; thumbs: number; shots: number; bytes: number };

// 見ている間にほかの処理が消したファイル（ENOENT）は飛ばす。1件の失敗で片付け全体を止めない
function oldFiles(dir: string, now: number, keep: Set<string>): { file: string; bytes: number }[] {
  if (!fs.existsSync(dir)) return [];
  const limit = now - KEEP_DAYS * 86_400_000;
  return fs.readdirSync(dir).flatMap((file) => {
    if (keep.has(file)) return [];
    try {
      const st = fs.statSync(path.join(dir, file));
      return st.isFile() && st.mtimeMs < limit ? [{ file, bytes: st.size }] : [];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  });
}

// 残す動画（各作品の、投稿に使う1本と、ファイルが残っているうちで最新の使える1本。それぞれの写真も）
// 最新の行のファイルが消えていたら、その前の行を見る（でないと、使える動画を全部消してしまう）
export function keptVideos(): Set<string> {
  const keep = new Set<string>();
  const add = (file: string | null | undefined) => {
    if (!file) return;
    keep.add(file);
    keep.add(file.replace(/\.mp4$/, ".jpg"));
  };
  const ids = db().prepare("SELECT DISTINCT project_id FROM play_videos").pluck().all() as number[];
  for (const id of ids) {
    add(promoVideo(id)?.file ?? null);
    const files = db().prepare("SELECT file FROM play_videos WHERE project_id = ? AND ok = 1 ORDER BY id DESC").pluck().all(id) as string[];
    add(files.find((f) => {
      const p = playVideoPath(f);
      return p !== null && fs.existsSync(p);
    }));
  }
  return keep;
}

// 残す写真（各作品の今の版・公開中の版の、何も押す前の1画面）
export function keptShots(): Set<string> {
  const keep = new Set<string>();
  const rows = db().prepare("SELECT id, lp_version, public_version FROM projects").all() as { id: number; lp_version: number | null; public_version: number | null }[];
  for (const r of rows) for (const v of [r.lp_version, r.public_version]) {
    const f = v ? toolShotFile(r.id, v) : null;
    if (f) keep.add(f);
  }
  return keep;
}

export function cleanupStorage(now = Date.now()): Result {
  const out: Result = { videos: 0, thumbs: 0, shots: 0, bytes: 0 };
  const vdir = dataDir("videos");
  for (const f of oldFiles(vdir, now, keptVideos())) {
    fs.rmSync(path.join(vdir, f.file), { force: true });
    if (f.file.endsWith(".mp4")) out.videos++;
    else out.thumbs++;
    out.bytes += f.bytes;
  }
  const sdir = dataDir("screenshots");
  for (const f of oldFiles(sdir, now, keptShots())) {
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
