import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { dataDir, db } from "./db";
import { publishingConfigured, sb } from "./publish";

// データベースの写しを、毎日1回 data/backups/ に日付つきで取る（書き込み中でも壊れない SQLite のバックアップ機能を使う）
// 同じ場所の写しは、ボリュームごと失うと一緒に消えるので、Supabase の非公開の保存領域にも圧縮して送る
// 戻すとき: Supabase の Storage（db-backups）から戻したい日の .gz を取り出して展開し、サーバーを止めて、データベースのファイルと置き換える

// 手元（ボリューム）に残す写しは、その日の1件だけ（12/16 に運営者が決めた。ボリュームが434MBで、14日分を残す決まりの写し（1件約40MB）が置き場をいっぱいにし、
// ツールのチェックが「空きがない」で失敗した。外の保存領域に OFFSITE_KEEP 日分あるので、手元は、すぐ戻したいときのための最新の1件で足りる）
// 書いている間だけ、前の日の写しも残す（書くのに失敗しても、手元に1件は残るように）
const KEEP = 1;
const OFFSITE_KEEP = 30;
const OFFSITE_BUCKET = "db-backups";
const TMP_NAME = /^ai-lab-\d{4}-\d{2}-\d{2}\.db\.tmp$/;
const OFFSITE_NAME = /^ai-lab-\d{4}-\d{2}-\d{2}\.db\.gz$/;
const RETRY_MS = 3_600_000; // 失敗したら1時間おきにやり直す

const gzipAsync = promisify(gzip);
const jstDay = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);

export function backupList(): { file: string; bytes: number }[] {
  const dir = dataDir("backups");
  return fs.readdirSync(dir).filter((f) => /^ai-lab-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse()
    .map((f) => ({ file: f, bytes: fs.statSync(path.join(dir, f)).size }));
}

// 置き場がいっぱい（SQLite の「database or disk is full」・Node の ENOSPC）かどうか
export function isDiskFull(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "ENOSPC" || code === "SQLITE_FULL" || /disk is full|no space left/i.test(e instanceof Error ? e.message : String(e));
}

// 手元の写しを、新しいほうから keep 件だけ残して消す
function pruneLocal(dir: string, keep: number) {
  for (const old of backupList().slice(keep)) fs.rmSync(path.join(dir, old.file), { force: true });
}

// 写しは .tmp に書いてから名前を変える（途中で失敗した書きかけを、その日の写しと見なして外に送らないため。提案箱 #142）
// 書く前に、日付にかかわらず残っている書きかけ（前に落ちたとき）と古い写しを消して、置き場を空けておく
// 書けたら、その日の写しだけを残す（KEEP 件）
// それでも置き場がいっぱいで失敗したら、手元のいちばん新しい写しが外の保存領域に本当にあると確かめられたときだけ、手元の写しをすべて消して1回だけやり直す
// （送った記録だけでは、外で消されていることがあるので、消す前に保存領域を見る。確かめられなければ、手元の1件を残して失敗を返す。PR #458 の ai-review の指摘）
// offsiteHas は、テストで保存領域の答えを差し替えるためのもの
// 同じプロセスの中で重ねて呼ばれても、1つずつ動かす（同じ .tmp を取り合わないため）
// backupTo は、テストで書き込みの失敗を起こすためのもの
let running: Promise<string | null> = Promise.resolve(null);

export function maybeDailyBackup(backupTo: (dest: string) => Promise<unknown> = (dest) => db().backup(dest), offsiteHas: (name: string) => Promise<boolean> = offsiteExists): Promise<string | null> {
  const next = running.catch(() => null).then(() => dailyBackup(backupTo, offsiteHas));
  running = next;
  return next;
}

async function dailyBackup(backupTo: (dest: string) => Promise<unknown>, offsiteHas: (name: string) => Promise<boolean>): Promise<string | null> {
  const dir = dataDir("backups");
  const file = `ai-lab-${jstDay()}.db`;
  if (fs.existsSync(path.join(dir, file))) return null;
  const tmp = path.join(dir, `${file}.tmp`);
  const write = async () => {
    try {
      await backupTo(tmp);
      fs.renameSync(tmp, path.join(dir, file));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  };
  for (const f of fs.readdirSync(dir).filter((f) => TMP_NAME.test(f))) fs.rmSync(path.join(dir, f), { force: true });
  pruneLocal(dir, KEEP);
  try {
    await write();
  } catch (e) {
    if (!isDiskFull(e)) throw e;
    const latest = backupList()[0];
    const safe = !latest || await offsiteHas(`${latest.file}.gz`).catch(() => false);
    if (!safe) throw e;
    pruneLocal(dir, 0);
    await write();
  }
  pruneLocal(dir, KEEP);
  return file;
}

export type OffsiteState = { file: string; at: string; bytes: number }; // file は保存領域での名前（.gz）

// 外の保存領域に、その名前の写しが今あるか（つながっていない・読めないときは false）
async function offsiteExists(name: string): Promise<boolean> {
  if (!publishingConfigured()) return false;
  const { data, error } = await sb().storage.from(OFFSITE_BUCKET).list("", { limit: 100, search: name });
  if (error) return false;
  return (data ?? []).some((f) => f.name === name && ((f.metadata as { size?: number } | null)?.size ?? 1) > 0);
}

const offsitePath = () => path.join(dataDir("backups"), "offsite.json");

export function offsiteState(): OffsiteState | null {
  try {
    return JSON.parse(fs.readFileSync(offsitePath(), "utf8")) as OffsiteState;
  } catch {
    return null;
  }
}

// 外の保存領域で、古いので消すファイル（日付つきの写しだけを数える）
export function expiredOffsite(names: string[], keep = OFFSITE_KEEP): string[] {
  return names.filter((n) => OFFSITE_NAME.test(n)).sort().reverse().slice(keep);
}

// 写しを圧縮して送り、送った大きさを返す。保存領域がまだ無ければ非公開で作る
export async function pushOffsite(localPath: string, remoteName: string): Promise<number> {
  const bytes = await gzipAsync(fs.readFileSync(localPath));
  const storage = sb().storage;
  const upload = () => storage.from(OFFSITE_BUCKET).upload(remoteName, bytes, { contentType: "application/gzip", upsert: true });
  let { error } = await upload();
  if (error && /not found|does not exist/i.test(error.message)) {
    const made = await storage.createBucket(OFFSITE_BUCKET, { public: false });
    if (made.error && !/already exists/i.test(made.error.message)) throw new Error(`保存領域を作れませんでした: ${made.error.message}`);
    ({ error } = await upload());
  }
  if (error) throw new Error(error.message);
  return bytes.length;
}

async function pruneOffsite() {
  const { data, error } = await sb().storage.from(OFFSITE_BUCKET).list("", { limit: 1000 });
  if (error) throw new Error(error.message);
  const old = expiredOffsite((data ?? []).map((f) => f.name));
  if (!old.length) return;
  const removed = await sb().storage.from(OFFSITE_BUCKET).remove(old);
  if (removed.error) throw new Error(removed.error.message);
}

let lastTry = 0;

// 一番新しい写しがまだ外に無ければ送る（5分ごとの見回りから呼ぶ）。送れたら内容を返す
export async function maybeOffsiteBackup(): Promise<OffsiteState | null> {
  if (!publishingConfigured() || Date.now() - lastTry < RETRY_MS) return null;
  const latest = backupList()[0];
  const remote = latest ? `${latest.file}.gz` : null;
  if (!latest || !remote || offsiteState()?.file === remote) return null;
  lastTry = Date.now();
  const bytes = await pushOffsite(path.join(dataDir("backups"), latest.file), remote);
  // 古い写しを消し終えてから「送った」と記録する（消すのに失敗したら、1時間後に送り直しと一緒にやり直す）
  await pruneOffsite();
  const state: OffsiteState = { file: remote, at: new Date().toISOString(), bytes };
  fs.writeFileSync(offsitePath(), JSON.stringify(state));
  return state;
}
