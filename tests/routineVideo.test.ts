import "./setup";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { db, saveSettings } from "../src/lib/db";
import { latestPlayMedia, makePlayVideoOnPublish, playVideoPath, playVideoPending, routineMedia } from "../src/lib/playVideo";
import { ROUTINE_RAW_LIMITS, ROUTINE_VIDEO_BYTES_MAX, acceptRoutineVideo, inspectVideo, parseRoutineVideoMeta, probeFrames, toolHashOf, videoProblems, videoShots, type VideoProbe } from "../src/lib/routineVideo";
import { promoVideo } from "../src/lib/sns";
import { GET } from "../src/app/api/tool-jobs/[id]/route";
import { POST } from "../src/app/api/tool-jobs/[id]/video/route";

// 新作の初投稿の動画を、ツールを作ったルーティンが撮って入れる（段2。docs/design-routine-video.md。12/24 に運営者が始めると決めた）

const LAB = "y".repeat(40);
const HTML = "<button>はじめる</button>";
const hasFfmpeg = () => spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const reset = () => {
  db().pragma("foreign_keys = OFF");
  try { for (const t of ["play_videos", "events", "approvals", "projects"]) db().prepare(`DELETE FROM ${t}`).run(); } finally { db().pragma("foreign_keys = ON"); }
};
const addTool = (o: { version?: number; publicVersion?: number | null } = {}) => {
  const version = o.version ?? 2;
  const projectId = Number(db().prepare("INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, aim, lp, lp_version, public_version) VALUES ('巻きすぎソフト', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 'spread', ?, ?, ?)")
    .run(JSON.stringify({ tool: { html: HTML } }), version, o.publicVersion ?? null).lastInsertRowid);
  const approvalId = Number(db().prepare("INSERT INTO approvals (project_id, kind, status, proposal, reason, payload) VALUES (?, 'dev', 'approved', '作る', '設計書', '{}')").run(projectId).lastInsertRowid);
  return { projectId, approvalId, version };
};
// 試しの動画（testsrc2。大きさ・長さ・音を変えられる）
const makeVideo = (o: { w?: number; h?: number; seconds?: number; audio?: boolean; ext?: string; rate?: number } = {}) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rv-test-")), `v.${o.ext ?? "mp4"}`);
  const args = ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${o.w ?? 1080}x${o.h ?? 1920}:rate=${o.rate ?? 10}:duration=${o.seconds ?? 3}`];
  if (o.audio) args.push("-f", "lavfi", "-i", `anullsrc=r=44100:cl=mono`, "-shortest");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "35", f);
  assert.equal(spawnSync("ffmpeg", args).status, 0);
  return f;
};
// 表示するコマの時刻と長さ（大きさの決まりは見ない。コマの取り出しのテスト用）
const framesInfo = async (f: string) => {
  const r = await probeFrames(f);
  assert.ok(r.shown !== null);
  return { duration: r.shown, frames: r.times, start: r.start };
};
const meta = (version: number, extra: Record<string, unknown> = {}) => ({ version, toolHash: toolHashOf(HTML), hook: "あと1段で高値", caption: "巻くほど高くなる。倒れたら0円", steps: [{ do: "click", target: "はじめる" }, { do: "wait", ms: 2000 }], seed: 3, edit: "6〜9秒の山場を頭に置いた", ...extra });

test("ルーティンの動画: 形の決まり（1080×1920・2〜20秒・音なし・h264・9MB まで）と、添える説明の読み方", () => {
  const ok: VideoProbe = { width: 1080, height: 1920, duration: 15, video: "h264", audio: false, format: "mov,mp4,m4a,3gp,3g2,mj2" };
  assert.deepEqual(videoProblems(ok, 5_000_000), []);
  assert.equal(videoProblems({ ...ok, width: 720, height: 1280 }, 1).length, 1);
  assert.match(videoProblems({ ...ok, duration: 21 }, 1).join(), /20秒を超えて/);
  assert.match(videoProblems({ ...ok, duration: 1 }, 1).join(), /短すぎ/);
  assert.match(videoProblems({ ...ok, audio: true }, 1).join(), /音が入って/);
  assert.match(videoProblems({ ...ok, video: "hevc" }, 1).join(), /h264/);
  assert.match(videoProblems(ok, ROUTINE_VIDEO_BYTES_MAX + 1).join(), /MBを超えて/);
  assert.match(videoProblems({ ...ok, format: "matroska,webm" }, 1).join(), /mp4 にして/);
  assert.match(videoProblems({ ...ok, brand: "qt" }, 1).join(), /mp4 にして/, "mov は受け付けない");
  assert.deepEqual(videoProblems({ ...ok, brand: "isom", videos: 1 }, 1), []);
  assert.match(videoProblems({ ...ok, videos: 2 }, 1).join(), /映像が2本/);
  // 見た目でも縦長の 1080×1920 か（回転の印・画素の縦横の比。PR #532 の ai-review の指摘）
  assert.match(videoProblems({ ...ok, rotation: -90 }, 1).join(), /回転の印/);
  assert.match(videoProblems({ ...ok, sar: "4:3" }, 1).join(), /画素の縦横の比/);
  assert.deepEqual(videoProblems({ ...ok, rotation: 0, sar: "1:1" }, 1), []);
  // 画素の形式は yuv420p だけ。長さは20秒ちょうどまで（1コマ超えたら断る。PR #532 の ai-review の指摘）
  assert.match(videoProblems({ ...ok, pix: "yuv444p" }, 1).join(), /yuv420p にして/);
  assert.deepEqual(videoProblems({ ...ok, pix: "yuv420p", duration: 20 }, 1), []);
  assert.match(videoProblems({ ...ok, duration: 20.033 }, 1).join(), /20秒を超えて/);
  assert.match(videoProblems({ ...ok, duration: 20.0005 }, 1).join(), /20秒を超えて/, "1ミリ秒未満でも超えたら断る");
  // ffprobe の小数6桁の丸めの幅（10マイクロ秒）だけは許す（24コマ/秒の20秒ちょうどが 20.000001 になることがある。PR #532 の ai-review の指摘）
  assert.deepEqual(videoProblems({ ...ok, duration: 20.000001 }, 1), []);
  // 説明: 版・ツールの印・一言・投稿文の案・台本が要る。台本は録った長さ（40秒・30個）まで受け付ける
  const m = parseRoutineVideoMeta(meta(2));
  assert.ok(typeof m !== "string" && m.script.hook === "あと1段で高値" && m.edit.startsWith("6〜9秒"));
  assert.match(parseRoutineVideoMeta({ ...meta(2), toolHash: "abc" }) as string, /toolHash/);
  assert.match(parseRoutineVideoMeta({ ...meta(2), caption: undefined }) as string, /caption/);
  // 録った台本と違う形（使えない手順が混ざる）・編集のメモがない・投稿文の案が長すぎる は断る（切ったり落としたりして受け付けない。PR #532 の ai-review の指摘）
  assert.match(parseRoutineVideoMeta(meta(2, { steps: [{ do: "click", target: "はじめる" }, { do: "jump" }] })) as string, /台本/);
  assert.match(parseRoutineVideoMeta(meta(2, { edit: "" })) as string, /edit/);
  assert.match(parseRoutineVideoMeta(meta(2, { seed: undefined })) as string, /seed/);
  assert.match(parseRoutineVideoMeta(meta(2, { caption: "あ".repeat(201) })) as string, /200文字まで/);
  const long = Array.from({ length: 12 }, (_, i) => (i % 2 ? { do: "wait", ms: 2500 } : { do: "click", target: "はじめる" }));
  const lm = parseRoutineVideoMeta(meta(2, { steps: long }));
  assert.ok(typeof lm !== "string" && lm.script.steps.length === 12, "15秒を超える台本も、録った長さまでは受け付ける");
  assert.ok(ROUTINE_RAW_LIMITS.seconds >= 40);
});

test("ルーティンの動画: 最後の画面が1秒より長く止まっている動画でも、最後のコマを取り出せる（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  // 0.5コマ/秒で4秒（0秒と2秒にだけコマがあり、最後のコマが2秒続く）
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rv-test-")), "slow.mp4");
  try {
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=0.5:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "0.5", f]).status, 0);
    const shots = await videoShots(f, await framesInfo(f));
    assert.equal(shots.length, 3);
    assert.ok(shots.every((b) => b[0] === 0xff && b[1] === 0xd8));
  } finally {
    fs.rmSync(path.dirname(f), { recursive: true, force: true });
  }
});

test("ルーティンの動画: 真ん中の時刻のあとに新しいコマがない動画でも、途中のコマ（その時刻に見えているコマ）を取り出せる（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  // 0秒と1.5秒にだけコマがあり、1.5秒のコマが4秒まで続く（真ん中の2秒のあとに始まるコマがない。PR #532 の ai-review の指摘）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-test-"));
  try {
    for (const [n, c] of [["a", "red"], ["b", "blue"]]) assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${c}:s=320x240:d=0.1`, "-frames:v", "1", path.join(dir, `${n}.png`)]).status, 0);
    fs.writeFileSync(path.join(dir, "list.txt"), "file 'a.png'\nduration 1.5\nfile 'b.png'\nduration 2.5\nfile 'b.png'\n");
    const f = path.join(dir, "vfr.mp4");
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt"), "-fps_mode", "vfr", "-c:v", "libx264", "-pix_fmt", "yuv420p", f]).status, 0);
    const shots = await videoShots(f, await framesInfo(f));
    assert.equal(shots.length, 3);
    assert.ok(!shots[0].equals(shots[1]), "途中のコマは、真ん中の時刻に見えている2枚目（青）で、最初（赤）とは違う");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ルーティンの動画: 開始の時刻が0でない mp4 でも、先頭・途中・最後のコマを取り出せる（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  // 開始の時刻が5秒の動画（0〜2秒が赤、2〜4秒が青。PR #532 の ai-review の指摘）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-test-"));
  try {
    const f = path.join(dir, "offset.mp4");
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30:d=2", "-f", "lavfi", "-i", "color=c=blue:s=320x240:r=30:d=2", "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-output_ts_offset", "5", f]).status, 0);
    const info = await framesInfo(f);
    assert.ok(Math.abs(info.duration - 4) < 0.05, `表示する長さは4秒（${info.duration}）`);
    const shots = await videoShots(f, info);
    assert.equal(shots.length, 3);
    assert.ok(!shots[0].equals(shots[2]), "最初（赤）と最後（青）のコマが違う");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ルーティンの動画: キーフレーム以外で切った mp4（映らないデコード用のコマが残る）でも、表示する長さとコマで見る（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  // 6秒の動画を、キーフレームでない1.3秒から切る（-c copy。1.3秒より前のコマが、映らないデコード用として残る。PR #532 の ai-review の指摘）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-test-"));
  try {
    const src = path.join(dir, "src.mp4");
    const cut = path.join(dir, "cut.mp4");
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=6", "-c:v", "libx264", "-g", "60", "-pix_fmt", "yuv420p", src]).status, 0);
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", "1.3", "-i", src, "-c", "copy", cut]).status, 0);
    const info = await framesInfo(cut);
    assert.ok(Math.abs(info.duration - 4.7) < 0.05, `表示する長さは4.7秒（${info.duration}）`);
    assert.ok((info.frames ?? [])[0] >= 0, "映らないコマ（時刻が負）は入らない");
    assert.equal((await videoShots(cut, info)).length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ルーティンの動画: 長さは実際に表示する長さを丸めずに比べ、20秒ちょうどは通し、1コマでも超えたら断る。見出しで分かる不備は、コマを読む前に断る（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  const ok20 = makeVideo({ seconds: 20 });
  const over = makeVideo({ seconds: 20.1 });
  const small = makeVideo({ w: 320, h: 240 });
  try {
    const a = await inspectVideo(ok20, fs.statSync(ok20).size);
    assert.deepEqual(a.problems, []);
    assert.equal(a.info.duration, 20);
    const b = await inspectVideo(over, fs.statSync(over).size);
    assert.match(b.problems.join(), /20秒を超えて/);
    // 途中のコマが壊れた動画は、読めたコマだけで通さない（PR #532 の ai-review の指摘）
    // 見出しを先頭に置いた（+faststart）動画を途中で切ると、見出しは読めるが、後ろのコマで読み取りのエラーが出る（終わりのコードは0）
    const fast = path.join(path.dirname(ok20), "fast.mp4");
    assert.equal(spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=10:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "35", "-movflags", "+faststart", fast]).status, 0);
    const whole = fs.readFileSync(fast);
    const broken = path.join(path.dirname(ok20), "broken.mp4");
    fs.writeFileSync(broken, whole.subarray(0, Math.floor(whole.length * 0.7)));
    const d = await inspectVideo(broken, fs.statSync(broken).size);
    assert.match(d.problems.join(), /読めないコマがあります/, "壊れた動画は断る");
    // 大きさ違いは、見出しだけで断る（表示するコマは読まない）
    const c = await inspectVideo(small, fs.statSync(small).size);
    assert.match(c.problems.join(), /320×240/);
    assert.equal(c.info.frames, undefined);
  } finally {
    for (const f of [ok20, over, small]) fs.rmSync(path.dirname(f), { recursive: true, force: true });
  }
});

test("ルーティンの動画: 入れた動画は、同じ版の新作の初投稿で、サーバーの自動の動画より先に使う。公開のときに、サーバーの動画を作らない（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  reset();
  const { projectId, version } = addTool({ publicVersion: 2 });
  const p = db().prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as Parameters<typeof acceptRoutineVideo>[0];
  const v = makeVideo();
  try {
    const m = parseRoutineVideoMeta(meta(version));
    assert.ok(typeof m !== "string");
    let looked = 0;
    const r = await acceptRoutineVideo(p, fs.readFileSync(v), m, { check: async (_p, _s, shots) => { looked = shots.length; return { ok: true, issues: [] }; } });
    assert.ok("id" in r && r.check.ok);
    assert.equal(looked, 3, "最初・途中・最後のコマを AI の確かめに渡す");
    const row = db().prepare("SELECT * FROM play_videos WHERE id = ?").get((r as { id: number }).id) as { source: string; tool_hash: string; file: string; caption: string };
    assert.equal(row.source, "routine");
    assert.equal(row.tool_hash, toolHashOf(HTML));
    assert.ok(fs.existsSync(playVideoPath(row.file)!));
    // あとからサーバーの自動の動画ができても、同じ版ならルーティンの動画を先に使う
    const serverFile = `play-${projectId}-9999.mp4`;
    fs.copyFileSync(v, playVideoPath(serverFile)!);
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok) VALUES (?, ?, ?, 'h', 'c', '{}', '{}', 1)").run(projectId, version, serverFile);
    assert.equal(path.basename(latestPlayMedia(projectId, version)!.video), row.file);
    assert.equal(promoVideo(projectId)?.file, row.file);
    // 公開のときに、ルーティンの動画があれば、サーバーの自動の動画を作らない
    saveSettings({ playVideoOnPublish: true });
    makePlayVideoOnPublish({ id: projectId, kind: "tool", aim: "spread" });
    assert.equal(playVideoPending(projectId), false);
    // ファイルが消えたルーティンの動画は、使えるとしない（行だけでは作るのを止めない）
    const gone = `play-${projectId}-8888.mp4`;
    db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok, source) VALUES (?, 3, ?, 'h', 'c', '{}', '{}', 1, 'routine')").run(projectId, gone);
    assert.equal(routineMedia(projectId, 3), null);
    // 公開していない版（第3版）のルーティンの動画は、投稿に使わない（公開中の第2版のものだけ。PR #532 の ai-review の指摘）
    const unpublished = `play-${projectId}-7777.mp4`;
    fs.copyFileSync(v, playVideoPath(unpublished)!);
    db().prepare("UPDATE play_videos SET file = ? WHERE file = ?").run(unpublished, gone);
    assert.equal(promoVideo(projectId)?.file, row.file);
    // 形が合わない動画は入れない（ファイルも残さない）
    const small = makeVideo({ w: 720, h: 1280 });
    const before = fs.readdirSync(path.dirname(playVideoPath(row.file)!)).length;
    const bad = await acceptRoutineVideo(p, fs.readFileSync(small), m, { check: async () => ({ ok: true, issues: [] }) });
    assert.ok("problems" in bad && /720×1280/.test(bad.problems.join()));
    assert.equal(fs.readdirSync(path.dirname(playVideoPath(row.file)!)).length, before);
    const loud = makeVideo({ audio: true });
    const bad2 = await acceptRoutineVideo(p, fs.readFileSync(loud), m, { check: async () => ({ ok: true, issues: [] }) });
    assert.ok("problems" in bad2 && /音が入って/.test(bad2.problems.join()));
    const mkv = makeVideo({ ext: "mkv" });
    const bad3 = await acceptRoutineVideo(p, fs.readFileSync(mkv), m, { check: async () => ({ ok: true, issues: [] }) });
    assert.ok("problems" in bad3 && /mp4 にして|動画として読めません/.test(bad3.problems.join()), "mkv は断る（mp4 系の読み方でしか読まない）");
    const mov = makeVideo({ ext: "mov" });
    const bad4 = await acceptRoutineVideo(p, fs.readFileSync(mov), m, { check: async () => ({ ok: true, issues: [] }) });
    assert.ok("problems" in bad4 && /qt/.test(bad4.problems.join()), "mov（qt）は断る");
    // AI の確かめで問題が残った動画・確かめを飛ばした動画は、入れるが使わない
    const nope = await acceptRoutineVideo(p, fs.readFileSync(v), m, { check: async () => ({ ok: false, issues: ["結果が見えない"] }) });
    assert.ok("id" in nope && !nope.usable);
    const skipped = await acceptRoutineVideo(p, fs.readFileSync(v), m, { check: async () => ({ ok: true, issues: [], skipped: "キーがない" }) });
    assert.ok("id" in skipped && !skipped.usable);
    assert.equal(db().prepare("SELECT ok FROM play_videos WHERE id = ?").pluck().get((skipped as { id: number }).id), 0);
    assert.equal(promoVideo(projectId)?.file, row.file);
    // 確かめている間に版が変わったら、入れない（ファイルも残さない）
    const files = fs.readdirSync(path.dirname(playVideoPath(row.file)!)).length;
    const stale = await acceptRoutineVideo(p, fs.readFileSync(v), m, { check: async () => { db().prepare("UPDATE projects SET lp_version = lp_version + 1 WHERE id = ?").run(projectId); return { ok: true, issues: [] }; } });
    assert.ok("stale" in stale);
    assert.equal(fs.readdirSync(path.dirname(playVideoPath(row.file)!)).length, files);
  } finally {
    fs.rmSync(path.dirname(v), { recursive: true, force: true });
  }
});

test("ルーティンの動画の入口: 合言葉が要る。様子にツールの印が出る。版か印が違えば 409、説明が欠ければ 400、合えば 201（ffmpeg があるときだけ）", async (t) => {
  if (!hasFfmpeg()) return t.skip("ffmpeg・ffprobe がありません");
  reset();
  process.env.LAB_TOOL_TOKEN = LAB;
  const keep = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY; // AI の確かめは飛ばす（キーがないとき）
  const { approvalId, version } = addTool();
  const v = makeVideo();
  try {
    const params = Promise.resolve({ id: String(approvalId) });
    const send = (m: unknown, auth = `Bearer ${LAB}`) => {
      const form = new FormData();
      form.set("video", new Blob([new Uint8Array(fs.readFileSync(v))], { type: "video/mp4" }), "edit.mp4");
      form.set("meta", typeof m === "string" ? m : JSON.stringify(m));
      return POST(new Request(`http://x/api/tool-jobs/${approvalId}/video`, { method: "POST", headers: { authorization: auth }, body: form }), { params });
    };
    assert.equal((await send(meta(version), "Bearer wrong")).status, 401);
    // 様子に、今の版とツールの印が出る
    const st = await (await GET(new Request(`http://x/api/tool-jobs/${approvalId}?file=status`, { headers: { authorization: `Bearer ${LAB}` } }), { params })).json() as { project: { lpVersion: number; toolHash: string } };
    assert.deepEqual([st.project.lpVersion, st.project.toolHash], [version, toolHashOf(HTML)]);
    // ?file=tool-raw は、ダッシュボードが持っているそのままのツール（その SHA-256 が toolHash）
    const raw = await (await GET(new Request(`http://x/api/tool-jobs/${approvalId}?file=tool-raw`, { headers: { authorization: `Bearer ${LAB}` } }), { params })).text();
    assert.equal(toolHashOf(raw), st.project.toolHash);
    assert.equal((await send(meta(version - 1))).status, 409, "版が違う");
    assert.equal((await send(meta(version, { toolHash: "0".repeat(64) }))).status, 409, "ツールの印が違う");
    assert.equal((await send("{")).status, 400);
    assert.equal((await send(meta(version, { hook: "" }))).status, 400);
    const ok = await send(meta(version));
    assert.equal(ok.status, 201);
    // AI の確かめのキーがないので、確かめを飛ばした理由を返し、使える動画とはしない
    const body = await ok.json() as { id: number; ok: boolean; skipped?: string };
    assert.equal(body.ok, false);
    assert.ok(body.skipped);
    assert.equal(db().prepare("SELECT source FROM play_videos WHERE id = ?").pluck().get(body.id), "routine");
    assert.match(db().prepare("SELECT message FROM events WHERE kind = 'play-video' ORDER BY id DESC").pluck().get() as string, /ルーティンが撮って編集した/);
  } finally {
    if (keep !== undefined) process.env.ANTHROPIC_API_KEY = keep;
    fs.rmSync(path.dirname(v), { recursive: true, force: true });
  }
});
