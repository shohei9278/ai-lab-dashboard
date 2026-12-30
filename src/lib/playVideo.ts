import { stripProvisional } from "./provisionalTitle";
import { motionStrip } from "./motionStrip";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { autoSettings, autopilotLevel } from "./autopilot";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Frame, Locator } from "playwright-core";
import { callClaude, callJson, claudeModelId, isObj, isStr, lightModelId } from "./ai";
import { dataDir, db, getSettings, type ProjectRow } from "./db";
import { launch } from "./freePage";
import { external } from "./untrusted";
import { buildingNow, getProject, isSpreadFirst, logEvent, withActivity } from "./loop";
import { notifyHuman } from "./liveNotify";
import { toDbTime } from "./publishSchedule";
import { versionLp } from "./versions";
import { recordToMp4 } from "./videoRender";
import { SteppedTimeout, isPlaySeed, recordStepped, seededRandomScript, type RecClock } from "./steppedRecord";
import { dropMakerTags, limitTags, tagHints, tagRule } from "./hashtags";
import { wrapToolHtml } from "../../lp-site/src/lp/toolHtml";
import { TOOL_HTML_MAX, type Lp, type ToolFiles, ToolImages } from "../../lp-site/src/lp/content";
import { libsForHtml } from "../../lp-site/src/lp/toolLibs";

// 動くツールを遊ぶ様子の、縦長の短い動画（SNSに投稿するため）
// AIが遊び方の台本（押すボタン・入れる値）を書き、本物のブラウザでツールを動かして録画する。録画のコマをAIが見て、伝わるかを確かめる
// 投稿は、今は人が手で行う（動画を保存して、投稿文の案と一緒に投稿する）

// drag: 指やマウスで動かして遊ぶツール用。target の要素を押さえ（from: 要素の中の位置。横・縦の 0〜1、初めは真ん中）、
// 要素の幅・高さに対する割合（dx・dy。-1〜1、右・下が正）だけ動かして離す
// drag の path: 円・渦・曲線を1筆でなぞるときの点（要素の中の位置 [横, 縦] を 0〜1 で順に。2〜DRAG_PATH_MAX 個）。あれば from・dx・dy は使わず、点を滑らかにつなぐ
//   （前は真っすぐのドラッグしかなく、「指で1周」のゲームを直線をつないで録っていた。#117 の動画でクレープが四角・三角に焼けた。12/27）
// drag の ms: なぞる長さ（300〜3000。書かなければ、真っすぐは DRAG_MS、path は DRAG_PATH_MS）
// wait の fast: 早送りで待つ（2〜FAST_MAX 倍）。ツールの中では ms の時間が進み、動画では ms÷fast の長さで済む（焼ける・育つなど、待つ場面が長いゲーム用）
export type PlayStep = { do: "click" | "fill" | "wait" | "drag"; target?: string; value?: string; ms?: number; fast?: number; dx?: number; dy?: number; from?: [number, number]; path?: [number, number][] };
// seed: ツールの乱数（Math.random）の種。同じ台本・同じ種なら、録るたびに同じ動きになる（steppedRecord.ts。書かなければ、録る側が決める）
export type PlayScript = { hook: string; steps: PlayStep[]; caption: string; seed?: number };
export type PlayCheck = { ok: boolean; issues: string[]; skipped?: string };
export type PlayVideoRow = { id: number; at: string; project_id: number; version: number; file: string; hook: string; caption: string; script: string; check_json: string | null; ok: number; source?: string | null; confirmed_at?: string | null };

export const PLAY_STEPS_MAX = 10;
// 動画の上の一言の長さの上限（AIが書く台本も、Claude Code が書く台本も同じ）
export const PLAY_HOOK_MAX = 24;
// 投稿文の案に付けてよいハッシュタグの数（X に載せる前提）
export const PLAY_TAG_MAX = 2;
// 動画の長さの上限（秒）。これを超える分の手順は切る
export const PLAY_SECONDS_MAX = 15;
// ルーティンが編集して入れる動画の長さの上限（秒。routineVideo.ts の入れられる形の決まりと同じ。docs/routine-tool-build.md の 8）
export const ROUTINE_EDIT_SECONDS_MAX = 20;
// 早送りの速さの上限（倍）と、早送りで待つときにツールの中で進める時間の上限（ミリ秒）
export const FAST_MAX = 8;
export const FAST_WAIT_MAX = 15_000;

// 手順1つにかかる時間（秒）の見積もり。押す・入れる: 指を動かす（約0.4秒）＋操作＋あとの待ち（0.45秒）。入れる文字は1文字0.07秒
// ドラッグ: 指を動かす（約0.4秒）＋動かす（約0.9秒）＋あとの待ち（0.45秒）
// 指の動きとあとの待ちは、15秒の中で遊びの最後（結果）まで見せられるよう短めにしている（#66 の動画。前は 0.6秒・0.7秒）
export const DRAG_MS = 900;
export const DRAG_PATH_MS = 1500;
export const DRAG_PATH_MAX = 24;
// なぞる長さ（ミリ秒）
export const dragMs = (s: PlayStep): number => Math.max(300, Math.min(3000, s.ms ?? (s.path ? DRAG_PATH_MS : DRAG_MS)));
// なぞる点（要素の中の位置。最初の点が押さえる所）
export const dragPoints = (s: PlayStep): [number, number][] => {
  if (s.path && s.path.length >= 2) return s.path;
  const [fx, fy] = s.from ?? [0.5, 0.5];
  return [[fx, fy], [fx + (s.dx ?? 0), fy + (s.dy ?? 0)]];
};
// 曲線のなぞりの進み方（時間の割合 → 長さの割合）。初めの PATH_EASE だけ加速し、あとは同じ速さ（続けてつながるように、加速の終わりの速さとそろえる）
const PATH_EASE = 0.15;
export const pathProgress = (u: number): number => {
  const v = 1 / (1 - PATH_EASE / 2);
  return u < PATH_EASE ? (v * u * u) / (2 * PATH_EASE) : (v * PATH_EASE) / 2 + v * (u - PATH_EASE);
};
// 点を滑らかにつないだ線の上の、長さの割合 t（0〜1）の位置（Catmull-Rom。2点なら真っすぐ）
// clamp: つないだ線を、長さを測る前に収める範囲（録る枠。点の外へふくらんだ所を枠の端に寄せ、寄せたあとの長さで等速にする。端で止まって見えないように）
export function pathSampler(pts: readonly (readonly [number, number])[], clamp?: (p: [number, number]) => readonly [number, number]): (t: number) => [number, number] {
  const dense: [number, number][] = [];
  const P = (i: number) => pts[Math.max(0, Math.min(pts.length - 1, i))];
  for (let i = 0; i < pts.length - 1; i++) {
    const [p0, p1, p2, p3] = [P(i - 1), P(i), P(i + 1), P(i + 2)];
    const sub = pts.length === 2 ? 1 : 12;
    for (let k = 0; k < sub; k++) {
      const t = k / sub, t2 = t * t, t3 = t2 * t;
      const c = (a: number, b: number, d: number, e: number) => 0.5 * (2 * b + (-a + d) * t + (2 * a - 5 * b + 4 * d - e) * t2 + (-a + 3 * b - 3 * d + e) * t3);
      dense.push([c(p0[0], p1[0], p2[0], p3[0]), c(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  dense.push([pts.at(-1)![0], pts.at(-1)![1]]);
  if (clamp) for (let i = 0; i < dense.length; i++) { const [x, y] = clamp(dense[i]); dense[i] = [x, y]; }
  const len = [0];
  for (let i = 1; i < dense.length; i++) len.push(len[i - 1] + Math.hypot(dense[i][0] - dense[i - 1][0], dense[i][1] - dense[i - 1][1]));
  const total = len.at(-1)!;
  return (t: number) => {
    if (total === 0) return dense[0];
    const d = Math.max(0, Math.min(1, t)) * total;
    let i = 1;
    while (i < len.length - 1 && len[i] < d) i++;
    const seg = len[i] - len[i - 1] || 1;
    const r = (d - len[i - 1]) / seg;
    return [dense[i - 1][0] + (dense[i][0] - dense[i - 1][0]) * r, dense[i - 1][1] + (dense[i][1] - dense[i - 1][1]) * r];
  };
}
const FINGER_MS = 350;
// 押す所が見つからないとき、出てくるのを待つ長さ
const FIND_WAIT_MS = 1200;
const STEP_PAUSE_MS = 450;
// 早送りの見積もりの余裕。早送りの間もツールは1コマずつ描き直すので、重いツールでは ms÷fast より長くかかる
// 速くするほど1秒あたりに描き直すコマが増えて遅れも増える（#66 で測ると、6倍で2〜3割、8倍で5割ほど長かった）
export const fastSlack = (fast: number) => 1 + 0.06 * fast;
// 早送りで待つ手順は、動画では ms÷fast（に余裕を足した）長さになる
const stepSeconds = (s: PlayStep) => (s.do === "wait" ? ((s.ms ?? 800) / (s.fast ?? 1) / 1000) * (s.fast ? fastSlack(s.fast) : 1) : s.do === "fill" ? 1.1 + 0.07 * (s.value ?? "").length : s.do === "drag" ? 1 + dragMs(s) / 1000 : 1.2);
const clamp = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
// 動画全体の長さの見積もり（最初の0.7秒と、結果を読ませる最後の2.2秒を含む）
export const playSeconds = (steps: PlayStep[]) => 0.7 + steps.reduce((t, s) => t + stepSeconds(s), 0) + 2.2;
// 待つ手順を、残りの時間（秒）に入る分だけにしたもの（早送りは早送りのまま、ツールの中で進める時間を減らす。PR #355 の ai-review の指摘）
export const waitWithin = (s: PlayStep, seconds: number): PlayStep => ({ ...s, ms: Math.floor(Math.min(s.ms ?? 800, s.fast ? (seconds * 1000 * s.fast) / fastSlack(s.fast) : seconds * 1000)) });
// 録画の時間の決まり（台本を書く AI と、コマを確かめる AI に同じものを渡す。数字は上の見積もりから取る）
// 前は、時間の見積もりをどちらにも渡していなかった。書く AI の台本は超えた分が黙って切られ、確かめる AI は「4秒待つ」「5問すべて答える」など、できない直しを求めていた（12/8 に落ちた動画を調べて分かった）
export const PLAY_TIME_RULE = `動画は${PLAY_SECONDS_MAX}秒まで（始まりの0.7秒と、終わりに結果を見せる2.2秒を含む）。手順の長さの見積もりは、click ${stepSeconds({ do: "click" })}秒・fill ${stepSeconds({ do: "fill" })}秒＋1文字0.07秒・drag ${stepSeconds({ do: "drag" })}秒（path は ${stepSeconds({ do: "drag", path: [[0, 0], [1, 1]] })}秒。ms を書けば 1＋ms÷1000 秒）・wait は ms のとおり・早送りの wait は ms÷fast に（1＋0.06×fast）を掛けた長さ。合計が${PLAY_SECONDS_MAX}秒を超えると、超えた手順から先は切られる。早送りでない wait は1回3000msまで`;

// AIの台本を、決めた形にそろえる（読めない・押す所がないものは null）。長さが上限を超える分の手順は切る
// limits: 手順の数と長さの上限（書かなければ PLAY_STEPS_MAX・PLAY_SECONDS_MAX。ルーティンが編集の元に長めに録るときだけ延ばす。scripts/play-record.mts）
export type PlayLimits = { steps: number; seconds: number };
export const PLAY_LIMITS: PlayLimits = { steps: PLAY_STEPS_MAX, seconds: PLAY_SECONDS_MAX };
export function parsePlayScript(v: unknown, limits: PlayLimits = PLAY_LIMITS): PlayScript | null {
  if (!isObj(v) || !Array.isArray(v.steps)) return null;
  const steps: PlayStep[] = [];
  for (const s of v.steps.slice(0, limits.steps)) {
    if (!isObj(s)) continue;
    let step: PlayStep | null = null;
    if (s.do === "wait") {
      // 早送り（fast が 2〜FAST_MAX の整数）のときは、ツールの中で進める時間を FAST_WAIT_MAX まで認める。それ以外の fast は付けない
      const fast = Number.isInteger(s.fast) && (s.fast as number) >= 2 && (s.fast as number) <= FAST_MAX ? (s.fast as number) : undefined;
      step = fast
        ? { do: "wait", ms: Math.max(300, Math.min(FAST_WAIT_MAX, Number(s.ms) || 800)), fast }
        : { do: "wait", ms: Math.max(300, Math.min(3000, Number(s.ms) || 800)) };
    }
    else if ((s.do === "click" || s.do === "fill") && isStr(s.target) && s.target.trim()) {
      step = { do: s.do, target: s.target.trim().slice(0, 80), ...(s.do === "fill" ? { value: String(s.value ?? "").slice(0, 60) } : {}) };
    } else if (s.do === "drag" && isStr(s.target) && s.target.trim()) {
      const ms = s.ms === undefined ? undefined : clamp(s.ms, 300, 3000, s.path !== undefined ? DRAG_PATH_MS : DRAG_MS);
      // path は、点の数（2〜DRAG_PATH_MAX）・点の形（数2つ）が合うときだけ使う。合わなければ、その手順は使わない
      // （切ったり、真っすぐに替えたりすると、書いた線と違う線で録るため。手元のレビューの指摘）
      const okPoint = (q: unknown): q is [number, number] => Array.isArray(q) && q.length === 2 && q.every((v) => typeof v === "number" && Number.isFinite(v));
      if (s.path !== undefined && (!Array.isArray(s.path) || s.path.length < 2 || s.path.length > DRAG_PATH_MAX || !s.path.every(okPoint))) continue;
      const path = Array.isArray(s.path) ? (s.path as [number, number][]).map((q) => [clamp(q[0], 0, 1, 0.5), clamp(q[1], 0, 1, 0.5)] as [number, number]) : null;
      if (path) {
        // 動かさない線は、押すのと同じなので使わない（台本の誤り）
        const moved = path.slice(1).reduce((t, q, k) => t + Math.abs(q[0] - path[k][0]) + Math.abs(q[1] - path[k][1]), 0);
        if (moved < 0.02) continue;
        step = { do: "drag", target: s.target.trim().slice(0, 80), path, ...(ms !== undefined ? { ms } : {}) };
      } else {
        const dx = clamp(s.dx, -1, 1, 0), dy = clamp(s.dy, -1, 1, 0);
        // 動かさないドラッグは、押すのと同じなので使わない（台本の誤り）
        if (Math.abs(dx) + Math.abs(dy) < 0.02) continue;
        const from = Array.isArray(s.from) && s.from.length === 2 ? [clamp(s.from[0], 0, 1, 0.5), clamp(s.from[1], 0, 1, 0.5)] as [number, number] : undefined;
        step = { do: "drag", target: s.target.trim().slice(0, 80), dx, dy, ...(from ? { from } : {}), ...(ms !== undefined ? { ms } : {}) };
      }
    }
    if (!step) continue;
    if (playSeconds([...steps, step]) > limits.seconds) break;
    steps.push(step);
  }
  // 押すかドラッグする手順が1つもない台本は使わない（入れて待つだけでは、遊ぶ様子にならない）
  if (!steps.some((s) => s.do === "click" || s.do === "drag")) return null;
  // 動画の上の一言と投稿文の案は必ず要る（欠けた台本は使わず、AIに書き直させる）
  // 投稿文は、作る人向けのタグを外したあとで見る（タグだけの投稿文は欠けたものとして扱う。PR #446 の ai-review の指摘）
  if (!isStr(v.hook) || !v.hook.trim() || !isStr(v.caption)) return null;
  const caption = limitTags(dropMakerTags(v.caption.trim()), PLAY_TAG_MAX).slice(0, 200).trim();
  if (!caption) return null;
  return { hook: v.hook.trim().slice(0, PLAY_HOOK_MAX), steps, caption, ...(isPlaySeed(v.seed) ? { seed: v.seed } : {}) };
}

// コマの確かめの答えを読む。読めない・形が違う答えは「確かめられなかった」として問題に残す（問題なしにはしない）
export function parsePlayCheck(text: string): PlayCheck {
  const t = text.replace(/```(?:json)?/g, "");
  try {
    const v = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)) as unknown;
    // 一覧の中身がすべて文字のときだけ読む（null や数が混ざったら、形が違う答えとして扱う）
    if (isObj(v) && Array.isArray(v.issues) && v.issues.every((x) => typeof x === "string")) {
      const issues = v.issues.filter(isStr).slice(0, 5).map((x) => x.slice(0, 200));
      return { ok: issues.length === 0, issues };
    }
  } catch {}
  return { ok: false, issues: ["コマの確かめの答えを読めなかった（伝わるかを確かめられていない）"] };
}

export const playVideoPath = (file: string): string | null => (/^play-\d+-\d+\.mp4$/.test(file) ? path.join(dataDir("videos"), file) : null);
// 録画の最後の画面（遊んだ結果が出たところ）。動画と同じ名前の .jpg（X の宣伝に付ける画像。12/4 に運営者が決めた。AI で描いた絵ではなく、本物の画面を使う）
export const playShotPath = (file: string): string | null => {
  const v = playVideoPath(file);
  return v ? v.replace(/\.mp4$/, ".jpg") : null;
};
// 動画のファイルが残っているか（片付けで消したあとも、行は残る。storageCleanup.ts）
export const playVideoExists = (file: string): boolean => {
  const p = playVideoPath(file);
  return p !== null && fs.existsSync(p);
};
const removePlayFiles = (file: string) => {
  for (const f of [playVideoPath(file), playShotPath(file)]) if (f) fs.rmSync(f, { force: true });
};

// 公開中の版の、いちばん新しい遊ぶ様子の動画と、その最後の画面（ファイルが残っているものだけ。確かめで問題が残ったものは使わない）
export function latestPlayMedia(projectId: number, version: number): { video: string; shot: string | null } | null {
  // 運営者が「この動画で公開する」と確かめた動画を先に、次にルーティンが撮って編集した動画（source = 'routine'）を使う（新作の初投稿の動画。docs/design-routine-video.md）
  return firstMedia(publishVideoRows(projectId, version));
}
// その版の、投稿に使う順に並べた使える動画（確かめた動画 → ルーティンの動画 → 新しい順）。公開の前に運営者が確かめる動画と、投稿に付ける動画を同じ選び方にする
const publishVideoRows = (projectId: number, version: number) =>
  db().prepare("SELECT id, file, hook, source, confirmed_at FROM play_videos WHERE project_id = ? AND version = ? AND ok = 1 ORDER BY (confirmed_at IS NOT NULL) DESC, (COALESCE(source, '') = 'routine') DESC, id DESC").all(projectId, version) as
    { id: number; file: string; hook: string; source: string | null; confirmed_at: string | null }[];

// ---- 公開の前に、運営者が動画を確かめる（12/29 に運営者が決めた。docs/design-video-before-publish.md） ----
// 「広がる」の動くツールの初めての公開は、その版の動画を運営者が確かめてから出す（初投稿にその動画を付けるため。動画がないまま公開の時刻に作っていた）
// 運営者は、公開の判断待ちのカード（承認で確かめたことにする）か、案件の画面の「この動画で公開する」で確かめる
// 設定の「「広がる」の新作は、動画を確かめてから公開する」がオフなら、前と同じく確かめない
export const needsVideoConfirm = (p: Pick<ProjectRow, "kind" | "aim" | "published_at" | "public_slug" | "demo">): boolean => p.kind === "tool" && !p.demo && isSpreadFirst(p) && getSettings().videoBeforePublish;
// その版の、公開に使う動画（投稿に付けるのと同じ選び方。ファイルが残っているものだけ）。なければ null
export function publishVideo(projectId: number, version: number): { id: number; file: string; hook: string; routine: boolean; confirmed: boolean } | null {
  for (const r of publishVideoRows(projectId, version)) {
    const video = playVideoPath(r.file);
    if (video && fs.existsSync(video)) return { id: r.id, file: r.file, hook: r.hook, routine: r.source === "routine", confirmed: !!r.confirmed_at };
  }
  return null;
}
// 今の版の動画を、運営者が確かめたか（確かめた動画のファイルが残っているときだけ）
export const videoConfirmed = (p: Pick<ProjectRow, "id" | "lp_version">): boolean => !!publishVideo(p.id, p.lp_version)?.confirmed;
// 運営者が「この動画で公開する」と確かめる。今の版の、確かめを通った動画だけ。同じ版のほかの動画の印は外す（公開に使う動画を1本にする）
export function confirmPlayVideo(projectId: number, videoId: number, how = "案件の画面で"): void {
  const p = getProject(projectId);
  if (!p) throw new Error("案件が見つかりません");
  // 対象（「広がる」の動くツールの初めての公開・設定がオン）でなければ、印を変えない（投稿に使う動画の順も変えない。PR の手元のレビューの指摘）
  if (!needsVideoConfirm(p)) throw new Error("この案件は、公開の前に動画を確かめる作品ではありません（「広がる」の動くツールの、初めての公開だけです）");
  const v = db().prepare("SELECT id, version, ok, file, hook FROM play_videos WHERE id = ? AND project_id = ?").get(videoId, projectId) as { id: number; version: number; ok: number; file: string; hook: string } | undefined;
  if (!v) throw new Error("動画が見つかりません");
  if (v.version !== p.lp_version) throw new Error(`この動画は第${v.version}版のものです。今の第${p.lp_version}版の動画を選んでください`);
  if (!v.ok) throw new Error("確かめで問題が残った動画は、公開に使えません。作り直してください");
  const file = playVideoPath(v.file);
  if (!file || !fs.existsSync(file)) throw new Error("動画のファイルが残っていません。作り直してください");
  db().transaction(() => {
    db().prepare("UPDATE play_videos SET confirmed_at = NULL WHERE project_id = ? AND version = ? AND id != ?").run(projectId, v.version, v.id);
    db().prepare("UPDATE play_videos SET confirmed_at = datetime('now') WHERE id = ?").run(v.id);
  })();
  logEvent(projectId, "human", "video-confirm", `${how}、第${v.version}版の遊ぶ様子の動画（「${v.hook}」）を、公開に使う動画として確かめました`);
}
// 運営者が書いた、遊ぶ様子の動画の指示（見せ場・終わり方）
export const VIDEO_NOTE_MAX = 300;
export function setVideoNote(projectId: number, text: unknown): void {
  if (typeof text !== "string") throw new Error("動画の指示を文字で書いてください");
  const note = text.trim();
  if (note.length > VIDEO_NOTE_MAX) throw new Error(`動画の指示は${VIDEO_NOTE_MAX}文字までです`);
  if (!getProject(projectId)) throw new Error("案件が見つかりません");
  db().prepare("UPDATE projects SET video_note = ?, updated_at = datetime('now') WHERE id = ?").run(note || null, projectId);
  logEvent(projectId, "human", "video-note", note ? `遊ぶ様子の動画の指示を書きました: ${note}` : "遊ぶ様子の動画の指示を消しました");
}
// 台本を書く AI に渡す、運営者の動画の指示（なければ空）
export const videoNoteText = (p: Pick<ProjectRow, "video_note">, fixedSteps = false): string =>
  p.video_note?.trim() ? `\n\n運営者の動画の指示（見せ場・終わり方。台本に反映する${fixedSteps ? "。手順は変えられないので、一言と投稿文に反映する" : ""}）: ${p.video_note.trim()}` : "";
// 見本に使う動画（maxVersion の版まででいちばん新しい版の、使える動画）。gameRefs.ts の自分たちの当たりと、片付け（storageCleanup.ts）で同じ選び方にする
export function refPlayVideo(projectId: number, maxVersion: number): { version: number; file: string } | null {
  const versions = db().prepare("SELECT DISTINCT version FROM play_videos WHERE project_id = ? AND ok = 1 AND version <= ? ORDER BY version DESC").pluck().all(projectId, maxVersion) as number[];
  for (const v of versions) {
    const m = latestPlayMedia(projectId, v);
    if (m) return { version: v, file: path.basename(m.video) };
  }
  return null;
}
// その版の、使えるルーティンの動画（確かめを通り、ファイルが残っているもの）。なければ null
export function routineMedia(projectId: number, version: number): { video: string; shot: string | null } | null {
  return firstMedia(db().prepare("SELECT file FROM play_videos WHERE project_id = ? AND version = ? AND ok = 1 AND source = 'routine' ORDER BY id DESC").all(projectId, version) as { file: string }[]);
}
function firstMedia(rows: { file: string }[]): { video: string; shot: string | null } | null {
  for (const r of rows) {
    const video = playVideoPath(r.file);
    if (!video || !fs.existsSync(video)) continue;
    const shot = playShotPath(r.file);
    return { video, shot: shot && fs.existsSync(shot) ? shot : null };
  }
  return null;
}

// ffmpeg を裏で動かす（同期で待つと、その間ほかのリクエストを受けられない。PR #310 の ai-review の指摘）。時間を超えたら止める
export function ffmpeg(args: string[], timeoutMs = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-y", "-loglevel", "error", "-threads", "1", ...args]);
    let err = "";
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("ffmpeg が時間内に終わりませんでした")); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(err.slice(0, 200) || `ffmpeg が失敗しました（${code}）`)); });
  });
}

// X に上げる動画（X の推奨の 720×1280 に縮める。遊ぶ様子の録画は 1080×1920 で、X の動画の上限 1280×1024 を超えるため）
export async function xVideoFor(video: string): Promise<Buffer> {
  const out = path.join(dataDir("videos"), `x-${crypto.randomBytes(6).toString("hex")}.mp4`);
  try {
    await ffmpeg(["-i", video, "-vf", "scale=720:1280,setsar=1,fps=30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", out]);
    if (!fs.existsSync(out)) throw new Error("X 向けに動画を縮められませんでした");
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(out, { force: true });
  }
}

// 最後の画面を残す前に作った録画は、動画の終わりの1コマを結果の画面として取り出して残す（本物の画面のまま。PR #310 の ai-review の指摘）
async function shotFromVideo(video: string, shot: string): Promise<boolean> {
  try {
    await ffmpeg(["-sseof", "-0.3", "-i", video, "-frames:v", "1", "-q:v", "3", shot], 30_000);
    return fs.existsSync(shot);
  } catch {
    fs.rmSync(shot, { force: true });
    return false;
  }
}
export const listPlayVideos = (projectId: number) => db().prepare("SELECT * FROM play_videos WHERE project_id = ? ORDER BY id DESC LIMIT 5").all(projectId) as PlayVideoRow[];

// 台本の手順の書き方（AIが台本を書くときと、Claude Code に貼る依頼文で同じものを使う）
export const PLAY_STEP_RULES = `- click: target に、押すボタンなどに見えている文字（そのまま。一部でもよい）を書く。JavaScript で作るボタン（textContent に入れる文字など）も、コードにある文字をそのまま使う（言い換えない。例: コードが「焼きへ（」+ 数 +「個）」なら「焼きへ」）。手順・見出しなどの、押せない文字と取り違えない。文字で見分けられないときだけ、HTMLにある CSS のセレクタ（#id や .class）を書く
- fill: target に入力欄のセレクタ（#id など）か、入力欄のラベルの文字を書き、value に入れる値を書く（自然な例。実在の人の名前・連絡先は使わない）
- drag: 指やマウスで動かして遊ぶツール（ドラッグで置く・動かす・canvas の上でなぞる など）で使う。target に押さえる要素（見えている文字か、#id などのセレクタ。canvas なら canvas のセレクタ）、dx・dy に動かす距離を、その要素の幅・高さに対する割合（-1〜1。右・下が正）で書く。押さえる位置を変えたいときだけ、from に要素の中の位置 [横, 縦]（0〜1。書かなければ真ん中）を書く。動かす先は要素の中に収める（なぞる帯を端から端までなぞるなら、from を [0.05, 0.5]、dx を 0.9 にする。真ん中から 0.8 右へは、帯の右端で止まり半分しか動かない）。動かすまで押せないボタンがあるツールは、そのボタンの前に drag を入れる
- 円・渦・曲線を1筆でなぞるツール（指で1周・ぐるぐる描く など）は、drag に from・dx・dy の代わりに path を書く。path は、なぞる点を要素の中の位置 [横, 縦]（0〜1）で順に並べたもの（2〜${DRAG_PATH_MAX}個。点の間は滑らかにつなぐ）。円は45度ごとに8点以上で書く（点が少ないと角の丸い四角になる）。例: 真ん中を中心に1周は [[0.5,0.2],[0.71,0.29],[0.8,0.5],[0.71,0.71],[0.5,0.8],[0.29,0.71],[0.2,0.5],[0.29,0.29],[0.5,0.2]]。ms になぞる長さ（300〜3000。書かなければ ${DRAG_PATH_MS}）を書ける。真っすぐのドラッグを何本もつないで円の代わりにしない（四角や三角になる）
- wait: ms に待つ時間（300〜3000）。結果が出るまでに演出があるツールは、結果が見えるまで待つ
- 焼ける・育つ・たまる など、ツールの中で時間がたつのを待つ場面が長いときは、wait に fast（2〜${FAST_MAX}。何倍の速さで見せるか）を付けて早送りにする。ツールの中では ms の時間（${FAST_WAIT_MAX}まで）が進み、動画では ms÷fast の長さで済む（画面の隅に「早送り」と出る）。15秒に収まらないゲームも、早送りを使って、最後の結果の画面まで見せる（それでも収まらなければ、いちばん見せたい場面（できあがっていく様子など）で終える）。ボタンを押したあとの短い待ちには付けない
- オチを先に見せる: 最初の1回は、わざと失敗して（速すぎて破れる・積みすぎて崩れる・外す など）、結果の数字や壊れた絵が出るまで最短で行く。そのあと、うまく遊んで結果を出して終える。失敗のない遊びは、いちばん驚く結果を先に出す。${PLAY_SECONDS_MAX}秒に2回分が収まらなければ、失敗のオチ1回だけでよい
- 前置きの操作は最小にする。steps は${PLAY_STEPS_MAX}個まで。最後は結果が画面に出ている状態で終える`;

// Claude Code がツールと一緒に書いた台本（ツールの HTML の <script type="application/json" id="lab-play">）
// 手順（steps）と、あれば動画の上の一言（hook）だけを持つ。投稿文の案はAIが書く（話題のハッシュタグの手がかりを使うため）
// seed: ツールの乱数の種（書いたら、その種で録る。play-check.mts で見たのと同じ動きになる）
export type GivenPlay = { steps: PlayStep[]; hook?: string; seed?: number };
// 読めて、すべての手順がそのまま使えるときだけ台本にする。そうでなければ、何がだめかの文を返す（入れるときに断る）
export function parseGivenPlay(v: unknown, limits: PlayLimits = PLAY_LIMITS): GivenPlay | string {
  if (!isObj(v) || !Array.isArray(v.steps)) return "steps（手順の配列）がありません";
  // 一言も、書いた値をそのまま使えるときだけ受け付ける（文字でない・前後に空白がある・長すぎるときは断る。PR #107 の ai-review の指摘）
  if (v.hook !== undefined && (typeof v.hook !== "string" || !v.hook.trim() || v.hook !== v.hook.trim() || v.hook.length > PLAY_HOOK_MAX)) return `hook（動画の上の一言）は、前後に空白のない${PLAY_HOOK_MAX}文字以内の文字にしてください`;
  const hook = typeof v.hook === "string" ? v.hook : undefined;
  if (v.seed !== undefined && !isPlaySeed(v.seed)) return "seed（乱数の種）は、0〜2147483647 の整数にしてください";
  const parsed = parsePlayScript({ hook: hook ?? "x", caption: "x", steps: v.steps }, limits);
  if (!parsed) return "押す・なぞる手順が1つもないか、手順の形が違います";
  if (v.steps.length > limits.steps) return `手順は${limits.steps}個までです（${v.steps.length}個あります）`;
  if (parsed.steps.length !== v.steps.length) return `${v.steps.length}個の手順のうち、${parsed.steps.length}個しか使えません（形が違う手順があるか、${limits.seconds}秒に収まりません）`;
  // 数の範囲などをそろえた手順が、書いたものと違うときも断る（書いた人が確かめた台本と、録画する台本を同じにするため）
  // 書いた値は、そろえたあとも同じでなければならない（範囲の外の値・使えない値は、変えられたり落とされたりする）。書かなかった値（dy など）は既定の値でよい
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const changed = (v.steps as unknown[]).some((raw, i) => !isObj(raw) || Object.keys(raw).some((k) => !same(raw[k], (parsed.steps[i] as Record<string, unknown>)[k])));
  if (changed) return "手順の値が決まりの範囲の外です（待つ時間・倍速・動かす割合などを確かめてください）";
  return { steps: parsed.steps, ...(hook ? { hook } : {}), ...(isPlaySeed(v.seed) ? { seed: v.seed } : {}) };
}

export const htmlHash = (html: string) => crypto.createHash("sha256").update(html).digest("hex");
// 入れたツールの HTML（台本の要素を除いたもの）と結び付けて残す。ツールを入れ直すと、新しい HTML の台本になる
export function savePlayScript(projectId: number, html: string, given: GivenPlay) {
  db().prepare("INSERT INTO play_scripts (project_id, html_hash, script) VALUES (?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET script = excluded.script, at = datetime('now'), failed_version = NULL")
    .run(projectId, htmlHash(html), JSON.stringify(given));
}
// ツールを入れるときに、その HTML の台本を入れ替える（台本なしで入れ直したら消す）。戻す関数を返す（取り込みが失敗したときに、前の台本に戻すため。PR #107 の ai-review の指摘）
// 取り込みが終わってから残すのではなく先に入れ替えるのは、自動で公開する案件では、取り込みの途中で動画づくりが始まることがあるため
export function replacePlayScript(projectId: number, html: string, given: GivenPlay | null): () => void {
  const hash = htmlHash(html);
  const before = db().prepare("SELECT script, at FROM play_scripts WHERE project_id = ? AND html_hash = ?").get(projectId, hash) as { script: string; at: string } | undefined;
  if (given) savePlayScript(projectId, html, given);
  else db().prepare("DELETE FROM play_scripts WHERE project_id = ? AND html_hash = ?").run(projectId, hash);
  return () => {
    if (before) db().prepare("INSERT INTO play_scripts (project_id, html_hash, script, at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, html_hash) DO UPDATE SET script = excluded.script, at = excluded.at").run(projectId, hash, before.script, before.at);
    else db().prepare("DELETE FROM play_scripts WHERE project_id = ? AND html_hash = ?").run(projectId, hash);
  };
}
// 今のツールの HTML に結び付いた台本（なければ null。AIが台本を書く）
export function givenPlayScript(projectId: number, html: string): GivenPlay | null {
  const r = db().prepare("SELECT script FROM play_scripts WHERE project_id = ? AND html_hash = ?").get(projectId, htmlHash(html)) as { script: string } | undefined;
  if (!r) return null;
  const g = parseGivenPlay(JSON.parse(r.script));
  return typeof g === "string" ? null : g;
}

// 今の HTML に結び付いた台本がないときに使う、前の版の台本（作った人が書いた、いちばん新しいもの）
// ツールを1文字でも直すと台本との結び付きが切れ、AI が一から書き直していた。集客中の5件すべてで切れていて、元の台本なら結果まで映るツールでも落ちていた（12/8 に分かった）
// failed: 今の版で、この台本の動画が確かめに落ちている（その手順のままではもう使わない。同じ台本で落ち続けて、費用がかかるのを防ぐ）
export function inheritedPlayScript(projectId: number, version: number, html: string): { script: GivenPlay; hash: string; failed: boolean } | null {
  const r = db().prepare("SELECT script, html_hash, failed_version FROM play_scripts WHERE project_id = ? AND html_hash != ? ORDER BY at DESC, rowid DESC LIMIT 1").get(projectId, htmlHash(html)) as { script: string; html_hash: string; failed_version: number | null } | undefined;
  if (!r) return null;
  const g = parseGivenPlay(JSON.parse(r.script));
  return typeof g === "string" ? null : { script: g, hash: r.html_hash, failed: r.failed_version === version };
}

// AI が手順を書くときは、ツールの全文を渡す（前は先頭の3万文字だけで、4万〜7万文字のツールの結果の出し方などが見えていなかった）
// 手順が決まっていて一言と投稿文だけを書くときは、先頭だけで足りる（費用を抑える）
export const playHtmlFor = (html: string, stepsFixed: boolean) => html.slice(0, stepsFixed ? 30_000 : TOOL_HTML_MAX);

// given: Claude Code が書いた台本。手順はそのまま使い、AIは一言（なければ）と投稿文の案だけを書く
// prev: 前の台本（録画して問題があったとき、どこを直すかが分かるように渡す）
// hint: 運営者が作り直しのときに書いた指示（任意）。台本（手順・一言・投稿文）に反映させる
// Claude Code の台本に一言があっても、運営者の指示があるときは、一言を指示に合わせて書き直す
export const keepGivenHook = (given: Pick<GivenPlay, "hook"> | undefined, hint: string | undefined): boolean => !!given?.hook && !hint?.trim();
async function writePlayScript(p: ProjectRow, html: string, issues: string[] = [], opts: { given?: GivenPlay; prev?: PlayScript; hint?: string } = {}): Promise<PlayScript> {
  const { given, prev, hint } = opts;
  // 運営者の指示（作り直しの指示・案件の動画の指示）があるときは、Claude Code の台本の一言も、指示に合わせて書き直させる（手順は変えない。PR #171 の ai-review の指摘）
  const keepHook = keepGivenHook(given, hint?.trim() || p.video_note?.trim() || undefined);
  const fixed = given ? `\n\nこのツールを作った人が、手元で録画して確かめた台本の手順がある。steps はこのまま返し、${keepHook ? "hook もこのまま返して、" : "hook と "}caption を書く:\n${JSON.stringify(given)}` : "";
  const before = prev ? `\n\n前の台本: ${JSON.stringify({ hook: prev.hook, steps: prev.steps })}` : "";
  const script = await callJson<PlayScript>({
    purpose: "遊ぶ様子の動画の台本",
    projectId: p.id,
    modelId: lightModelId(),
    system: `あなたは短い縦長の動画（Xのタイムラインで流れる、10〜15秒ほど）の台本を書く担当です。動くツールを実際に遊ぶ様子を録画して、見た人が1秒で何をするものか分かり、遊んでみたくなる動画にします。
ツールのHTMLを読み、押すボタン・入れる値の順番（steps）を書きます。
${PLAY_STEP_RULES}
- ${PLAY_TIME_RULE}
- hook: 動画の上に大きく出す一言（20文字以内）。何をするものか・何が起きるかが一言で分かるもの。誇大な表現・実在の人物や作品の名前は使わない
- caption: 投稿の本文の案（120文字以内。リンクは付けない（あとで付ける）。${tagRule(PLAY_TAG_MAX)}）
出力はJSONのみ: {"hook":"","steps":[{"do":"click","target":"回す"},{"do":"wait","ms":1500}],"caption":""}（ドラッグの例: {"do":"drag","target":"#board","from":[0.2,0.8],"dx":0.3,"dy":-0.3}。1周なぞる例: {"do":"drag","target":"canvas","path":[[0.5,0.2],[0.71,0.29],[0.8,0.5],[0.71,0.71],[0.5,0.8],[0.29,0.71],[0.2,0.5],[0.29,0.29],[0.5,0.2]],"ms":1200}。早送りの例: {"do":"wait","ms":8000,"fast":4}）`,
    user: `ツール名: ${p.title}\n対象: ${p.target}\n何ができるか: ${p.solution}${tagHints()}\n\nツールのHTML:\n${external(playHtmlFor(html, !!given))}${fixed}${before}${issues.length ? `\n\n前の台本で録画したら、次の問題があった。直した台本を書く:\n${issues.map((x) => `- ${x}`).join("\n")}` : ""}${hint ? `\n\n運営者からの指示（台本に反映する${given ? "。手順は変えられないので、一言と投稿文に反映する" : ""}）: ${hint}` : ""}${videoNoteText(p, !!given)}`,
    validate: (v): v is PlayScript => parsePlayScript(v) !== null,
  }).then((v) => parsePlayScript(v)!);
  // 作った人が書いた種は、そのまま使う（AI が書いた種は使わない。AI は録った動画を見ていないため）
  const written: PlayScript = { hook: script.hook, steps: script.steps, caption: script.caption };
  return given ? { ...written, steps: given.steps, hook: keepHook ? given.hook! : script.hook, ...(given.seed !== undefined ? { seed: given.seed } : {}) } : written;
}

// 上の帯の高さ（一言は2行まで入る）。ツールの枠の高さは (1920 - TOP - BOTTOM) / SCALE = 510px（#66 の動画で、一番下の一言が欠けたので 500px から少し高くした）
const TOP = 270;
const BOTTOM = 120;
// 録画の画面（1080×1920）の上下の帯の高さ。帯を除いた所がツールの枠（公開サイトのバナーに使う画面を切り出すとき。playCard.ts）
export const PLAY_BANDS = { top: TOP, bottom: BOTTOM, width: 1080, height: 1920 } as const;
// ツールの枠を 360px 幅で開く（ツールから見た画面の幅もスマホと同じ。幅で並びを変えるツールもスマホの並びになる）
// 録る画面そのものを幅360px（1080÷SCALE）で開き、画素の倍率（REC_DPR）を上げて撮る。撮ったコマは 1080×1920 に合わせて動画にする（steppedRecord.ts・videoRender.ts）
// 前は 1080px の画面に、360px の枠を3倍に引き伸ばして映していた。ツールの中の canvas（3D の絵）は 360px の細かさで描かれたまま3倍になり、
// 縁がギザギザ・中が市松模様のむらになっていた（#119 の氷・#117 のクレープの動画。12/27 に運営者が「動画のクオリティが微妙」と指摘して分かった）
const SCALE = 3;
const PHONE_W = 1080 / SCALE;
// 画素の倍率。2 で 720×1280 のコマになる（X に上げる動画と同じ細かさ）。3 にすると GPU のないサーバーで 3D の描き直しが重く、1コマずつ録る時間の上限に届きやすい
export const REC_DPR = 2;
// 画素2倍で時間に収まらないときに録り直す倍率（前の録り方と同じ細かさ）。GPU のない本番のサーバーでは、#112 の 3D が画素2倍だと6分で194コマ（約6秒分）しか撮れず、
// 代わりのふつうの録り方でも描き直しで画面が手いっぱいになり、押す操作が1つもできなかった（12/28。PR #575 のあと）
export const REC_DPR_LOW = 1;
// 録る画面の CSS の長さ（1080×1920 の動画の長さを、幅360px の画面の長さにする）
const u = (v: number) => +(v / SCALE).toFixed(2);

// 下の帯に出すツール名。「ひだ包み職人 ― 餃子を包んで…」のような長い名前は、「―」より前だけにする（帯からはみ出して切れていた。#66 の動画）
// 名前の「（仮）」は、動画の帯に出さない（provisionalTitle.ts）
export const bandTitle = (title: string) => { const t = stripProvisional(title); return t.split(/\s*[―—]\s*/)[0].trim() || t; };

// 見えている文字・セレクタから、押す所・入れる所を探す
// wait: 見つからないとき、出てくるのを待つ長さ（録画の前は待たない。待つ間にもツールの時間が進み、台本とずれるため。PR #104 の ai-review の指摘）
// 押せる所（ボタン・リンクなど。ツールが「使った」と数える所と同じ考え方）。文字で探して見つけた所は、この中か、指の形のカーソルの所だけを押す
// 押せる役の印（role）は、メニューの項目・切り替え・木の形の一覧の項目も含める（PR #106 の ai-review の指摘）
const CLICKABLE = "button,a,summary,label,canvas,input,select,[onclick]," + ["button", "tab", "option", "slider", "link", "checkbox", "radio", "menuitem", "menuitemcheckbox", "menuitemradio", "switch", "treeitem", "gridcell", "combobox", "spinbutton"].map((r) => `[role=${r}]`).join(",");
// tick: 待つ間に時間を進める（1コマずつ録るときは、止めた時計を進めながら待つ。進めないと、ツールのタイマーで出てくるボタンがいつまでも出ない）
export async function find(frame: Frame, step: PlayStep, wait = FIND_WAIT_MS, tick?: (ms: number) => Promise<void>) {
  const t = step.target!;
  // clickable: 文字で探したときは、押しても何も起きない文字（手順の表示など）を押したことにしない
  // #66 で、台本の「焼く」が、ボタン「焼きへ（1個）」ではなく、上の手順の表示「包む → 焼く → 返す」の文字に当たり、押せたことになって先へ進めなかった
  const tries: { make: () => Locator; clickable?: boolean }[] = step.do === "fill"
    ? [{ make: () => frame.getByLabel(t, { exact: false }) }, { make: () => frame.getByPlaceholder(t, { exact: false }) }, { make: () => frame.locator(t) }]
    // 押せる所だけに絞るのは押す手順だけ（なぞる帯は、ボタンでも指の形のカーソルでもないことが多い。PR #106 の ai-review の指摘）
    : [{ make: () => frame.getByRole("button", { name: t, exact: false }) }, { make: () => frame.getByText(t, { exact: false }), clickable: step.do === "click" }, { make: () => frame.locator(t) }];
  // 同じ文字の候補が複数あるとき（PC用とスマホ用など）は、見えている最初のものを使う
  // 前の操作の演出（閉じる・切り替わるなど）のあとに出るボタンもあるので、少しのあいだ出てくるのを待つ（#66 の「焼きへ」）
  const until = Date.now() + wait;
  let waited = 0;
  for (;;) {
    for (const { make, clickable } of tries) {
      try {
        const all = make();
        // 押せる所だけに絞るときは、同じ文字の押せない見出しが多くても見落とさないよう、先まで探す（PR #106 の ai-review の指摘）
        const n = Math.min(await all.count(), clickable ? 50 : 10);
        for (let i = 0; i < n; i++) {
          const l = all.nth(i);
          if (!(await l.isVisible())) continue;
          // JS で onclick を付けた要素（属性に出ない）も、その要素か親の要素にあれば押せる所とする（PR #106 の ai-review の指摘）
          if (clickable && !(await l.evaluate((el, sel) => {
            if (el.closest(sel) || getComputedStyle(el).cursor === "pointer") return true;
            for (let e: Element | null = el; e; e = e.parentElement) if ((e as HTMLElement).onclick) return true;
            return false;
          }, CLICKABLE))) continue;
          return l;
        }
      } catch {}
    }
    if (tick ? waited >= wait : Date.now() >= until) return null;
    if (tick) await tick(150);
    else await frame.waitForTimeout(150);
    waited += 150;
  }
}

// いま見えているボタンの名前（押す所が見つからなかったとき、知らせに添える。台本を書き直すAIが、正しい名前を使えるように）
// 入力欄の形のボタン・リンクの役の要素も数える。名前は、正式な名前（ボタンの名前で探すときに使う名前）の決まりに近い順で取る:
// aria-labelledby の先の文字 → aria-label → 表の文字 → value → alt（画像の形の送信ボタン）→ 中の画像の alt（PR #106 の ai-review の指摘）
const BUTTON_LIKE = "button,[role=button],a,[role=link],input[type=button],input[type=submit],input[type=reset],input[type=image]";
async function visibleButtons(frame: Frame): Promise<string[]> {
  return frame.evaluate((sel) => Array.from(document.querySelectorAll(sel))
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; })
    .map((el) => ((el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => (id && document.getElementById(id)?.textContent) || "").join(" ").trim()
      || el.getAttribute("aria-label") || (el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute("alt")
      || el.querySelector("img[alt]")?.getAttribute("alt") || "").replace(/\s+/g, " ").trim().slice(0, 20))
    .filter(Boolean).slice(0, 8), BUTTON_LIKE).catch(() => []);
}

// 押す・なぞる所を、ツールの枠の見えている所に入れる（少しでも見えていると動かない scrollIntoViewIfNeeded は使わない）
// 枠の下の端に半分だけ出ている要素は、真ん中を押さえると枠の外（下の帯）を押してしまい、ツールに届かなかった（#66 の動画）
async function bringIntoView(l: Locator) {
  await l.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }), undefined, { timeout: 1500 });
}

// 台本どおりに遊ぶ様子を録画する。押す前に、指の印をその場所へ動かす（何を押したか分かるように）
// 返す shots は、最初・途中・最後の画面（AIの確かめに使う。録画には入らない）
// 1コマずつ録るときの、録り終えるまでの時間の上限。サーバーが遅くてこれを超えたら、ふつうの録り方で録り直す
export const STEPPED_BUDGET_MS = 6 * 60_000;
// seed: ツールの乱数の種（書かなければ 1。同じ種なら、録るたびに同じ動きになる）
// realtime: 1コマずつではなく、ふつうの録り方で録る（時間の流れのまま画面を受け取る。前の録り方）
// stepBudgetMs: 1コマずつ録るときの時間の上限（テストで短くする。書かなければ STEPPED_BUDGET_MS）
// maxSeconds: 録る長さの上限（書かなければ PLAY_SECONDS_MAX）
export type RenderOpts = { data?: unknown[]; fonts?: boolean; illustration?: string; images?: ToolImages; files?: ToolFiles; seed?: number; realtime?: boolean; stepBudgetMs?: number; maxSeconds?: number };
// stepped: 1コマずつ録れたか。fallback: 1コマずつ録れず、ふつうの録り方にしたときの理由
// lowRes: 画素2倍では録れず、画素1倍（REC_DPR_LOW）で録ったときの理由
// fastFrames: 1コマずつ録ったときの、早送りの間のコマの番号（ふつうの録り方では分からないので空）
// trimmed: 長さに収めるため、終わりの待ちを縮めた・省いた手順（ふつうの録画では失敗にしない。ルーティンの録画では、台本どおりに録れていないので失敗にする。scripts/play-record.mts）
export type PlayRender = { done: number; failed: string[]; shots: Buffer[]; stepped?: boolean; fallback?: string; lowRes?: string; fastFrames?: number[]; trimmed?: string[] };
// 1コマずつ録れなかったとき（時間を超えた・途中で失敗した）は、ふつうの録り方で録り直す（動画づくりを止めない）
// 時刻で待つ書き方のツール（while (Date.now() - t < 30) など）は、止めた時計の上では先へ進まず、ページが止まる（テストで分かった）
// 録り方の順: 画素2倍で1コマずつ → 時間に収まらなければ画素1倍で1コマずつ → それも駄目なら画素1倍のふつうの録り方
// （ふつうの録り方は、描き直しが重いと操作が届かなくなるので、画素1倍にする）
export async function renderPlay(script: PlayScript, toolHtml: string, opts: RenderOpts, title: string, out: string): Promise<PlayRender> {
  if (opts.realtime) return { ...(await renderOnce(script, toolHtml, opts, title, out, false, REC_DPR_LOW)), stepped: false };
  const whyOf = (e: unknown) => (e instanceof SteppedTimeout ? e.message : `1コマずつ録る途中で失敗しました: ${(e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200)}`);
  let lowRes: string | undefined;
  try {
    return { ...(await renderOnce(script, toolHtml, opts, title, out, true, REC_DPR)), stepped: true };
  } catch (e) {
    // 時間に収まらなかったときだけ、画素1倍で1コマずつ録り直す（ほかの失敗は、細かさを下げても直らないので、ふつうの録り方へ）
    if (!(e instanceof SteppedTimeout)) return { ...(await renderOnce(script, toolHtml, opts, title, out, false, REC_DPR_LOW)), stepped: false, fallback: whyOf(e) };
    lowRes = `画素2倍では時間に収まらなかった（${whyOf(e)}）`;
  }
  try {
    return { ...(await renderOnce(script, toolHtml, opts, title, out, true, REC_DPR_LOW)), stepped: true, lowRes };
  } catch (e) {
    return { ...(await renderOnce(script, toolHtml, opts, title, out, false, REC_DPR_LOW)), stepped: false, fallback: `${lowRes}。画素1倍でも、${whyOf(e)}`, lowRes };
  }
}

async function renderOnce(script: PlayScript, toolHtml: string, opts: RenderOpts, title: string, out: string, stepped: boolean, dpr: number): Promise<{ done: number; failed: string[]; shots: Buffer[]; fastFrames?: number[]; trimmed?: string[] }> {
  const browser = await launch();
  if (typeof browser === "string") throw new Error(browser);
  // 1コマずつ録るときの見張り: ページが止まって（時刻で待つツールなど）時計を進める呼び出しが返らないときも、時間の上限（と少しの余裕）でブラウザを閉じて終える
  // 期限は、ページを開く所から動画に変換し終えるまでの全体にかける（PR #513 の ai-review の指摘）
  const budget = opts.stepBudgetMs ?? STEPPED_BUDGET_MS;
  // 録る長さの上限（ふだんは PLAY_SECONDS_MAX。ルーティンが編集の元に長めに録るときだけ延ばす。scripts/play-record.mts）
  const maxS = opts.maxSeconds ?? PLAY_SECONDS_MAX;
  const deadline = Date.now() + budget;
  let timedOut = false;
  const watchdog = stepped ? setTimeout(() => { timedOut = true; void browser.close().catch(() => undefined); }, budget + Math.min(30_000, budget)) : undefined;
  try {
    // スマホと同じく、指で触る画面として開く（hover のない画面）。前はパソコンとして開いていて、スマホでは出ないキーボードの説明が映り、#86 の動画が確かめに落ちていた（12/8 に分かった）
    const ctx = await browser.newContext({ viewport: { width: PHONE_W, height: u(1920) }, deviceScaleFactor: dpr, locale: "ja-JP", hasTouch: true });
    const page = await ctx.newPage();
    // 1コマずつ録るときと、早送りで待つ台本のときは、ページの時計（時刻・タイマー・アニメーションの合図）を、こちらで進められるものに替える（ツールの枠の中にも効く）
    // ふつうの録り方では、替えても時間はふつうに流れ、早送りの間だけ、こちらで先へ進める。1コマずつ録るときは、録り始めに止める（steppedRecord.ts）
    const fastForward = script.steps.some((s) => s.fast);
    if (stepped) {
      // 1コマずつ録るときは、ツールを開く前に止める（開いたあとの時間は、下で決まった長さだけ進める。毎回同じ動きにするため）
      // 時刻は「録る日の12時ちょうど」から始める。同じ日に録れば、時刻で変わるツールも同じ動きになる（日付で変わる出題などは、録る日のものになる。PR #513 の ai-review の指摘）
      const t = Date.parse(`${new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10)}T12:00:00+09:00`);
      await page.clock.install({ time: t });
      await page.clock.pauseAt(t + 1000);
    } else if (fastForward) await page.clock.install();
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    await page.setContent(`<!doctype html><html lang="ja"><meta charset="utf-8"><style>
*{margin:0;box-sizing:border-box}html,body{width:${PHONE_W}px;height:${u(1920)}px;overflow:hidden;background:#fff;font-family:"Hiragino Sans","Noto Sans CJK JP",sans-serif}
#top{position:absolute;top:0;left:0;width:${PHONE_W}px;height:${u(TOP)}px;display:flex;align-items:center;justify-content:center;text-align:center;padding:0 ${u(56)}px;background:#111;color:#fff;font-size:${u(76)}px;font-weight:800;line-height:1.3;word-break:auto-phrase;text-wrap:balance}
#bottom{position:absolute;bottom:0;left:0;width:${PHONE_W}px;height:${u(BOTTOM)}px;display:flex;align-items:center;justify-content:center;padding:0 ${u(48)}px;background:#111;color:#bbb;font-size:${u(40)}px;font-weight:700}
#bottom span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
iframe{position:absolute;top:${u(TOP)}px;left:0;width:${PHONE_W}px;height:${(1920 - TOP - BOTTOM) / SCALE}px;border:0;background:#fff}
#ff{position:absolute;top:${u(TOP + 28)}px;right:${u(28)}px;padding:${u(10)}px ${u(26)}px;border-radius:999px;background:rgba(17,17,17,.78);color:#fff;font-size:${u(44)}px;font-weight:800;display:none;z-index:6}
#finger{position:absolute;width:${u(84)}px;height:${u(84)}px;margin:-${u(42)}px 0 0 -${u(42)}px;border-radius:50%;background:radial-gradient(circle at 40% 35%,rgba(255,255,255,.95),rgba(235,235,235,.75) 60%,rgba(200,200,200,.6));border:${u(4)}px solid rgba(40,40,40,.55);box-shadow:0 ${u(6)}px ${u(20)}px rgba(0,0,0,.4);opacity:0;transition:left .3s ease,top .3s ease,opacity .2s,transform .12s;z-index:5;pointer-events:none}
#ring{position:absolute;width:${u(84)}px;height:${u(84)}px;margin:-${u(42)}px 0 0 -${u(42)}px;border-radius:50%;border:${u(6)}px solid rgba(255,255,255,.9);opacity:0;z-index:5;pointer-events:none}
#trail{position:absolute;left:0;top:0;width:${PHONE_W}px;height:${u(1920)}px;z-index:4;pointer-events:none}
${stepped ? "#finger{transition:none!important}" : ""}
</style><div id="top">${esc(script.hook || title)}</div><iframe id="f"></iframe><div id="bottom"><span>${esc(bandTitle(title))}｜登録なしで遊べる</span></div><div id="ff">▶▶ 早送り</div><canvas id="trail"></canvas><div id="ring"></div><div id="finger"></div><script>
// その場で AI・みんなで共有する保存の頼みには、すぐ「使えない」と答える（録画では呼ばない・書かない。待たせて録画を止めないため。toolAi.ts・toolShared.ts）
// 枠は、ping を受け取るまで頼みを預かるので、聞かれたら（ready-ask）ping を返す（toolHtml.ts の GATES）
addEventListener("message",function(e){var f=document.getElementById("f");if(!f||e.source!==f.contentWindow||!e.data)return;if(e.data.__lab==="ready-ask"){f.contentWindow.postMessage({__lab:"ping"},"*");return}if((e.data.__lab!=="ai-ask"&&e.data.__lab!=="shared"&&e.data.__lab!=="api")||!e.ports[0])return;e.ports[0].postMessage({ok:false,reason:"unavailable"});e.ports[0].close()});
</script>`);
    const frameEl = page.locator("#f");
    // lab-libs で書いたライブラリも、公開サイトと同じく枠の中に埋め込む（toolLibs.ts）
    // ツールの乱数を、決まった種から作るものに替える（同じ台本・同じ種なら、録るたびに同じ動きになる。steppedRecord.ts）
    const { seed = 1, realtime: _realtime, stepBudgetMs: _budget, ...frameOpts } = opts;
    void _realtime;
    void _budget;
    // 録画の印（window.labRecording）。ツールは、遅い環境（GPU がない など）で描く細かさを落とす処理を、録画のときは止める（1コマずつ撮るので遅くてもカクつかない。
    // #119 は GPU がないと分かると細かさを半分にしていて、動画の氷がギザギザだった。12/27。loop.ts の動画の台本の決まり）
    const doc = wrapToolHtml(`<script>window.labRecording=true</script>` + seededRandomScript(seed) + toolHtml, { ...frameOpts, libs: await libsForHtml(toolHtml) });
    await frameEl.evaluate((el, html) => { (el as HTMLIFrameElement).srcdoc = html; }, doc);
    await page.waitForTimeout(400);
    const frame = page.frames().find((f) => f.parentFrame());
    if (!frame) throw new Error("ツールの枠を開けませんでした");
    await frame.waitForLoadState("load").catch(() => undefined);
    await page.waitForTimeout(500);
    // 止めた時計は、ふつうの録り方で開いたあとに待つのと同じ長さだけ進める（ツールの最初の描き・タイマーを動かす）
    if (stepped) await page.clock.runFor(900);
    const shots: Buffer[] = [];
    const failed: string[] = [];
    const trimmed: string[] = [];
    let done = 0;
    // 押したあと・なぞったあとは、マウスをツールの枠の外（下の帯の隅）へ逃がす。スマホの指は画面から離れるので、マウスが残ったままの hover（星の吹き出しなど）は、
    // 遊ぶ人の画面では出ない。録画にだけ残ると、結果の文字に重なって確かめに落ちていた（#93 の公開のときの動画。12/9 に分かった）
    const moveAway = () => { const v = page.viewportSize() ?? { width: PHONE_W, height: u(1920) }; return page.mouse.move(v.width - 4, v.height - 4); };
    const ripple = async (x: number, y: number, clock: RecClock) => {
      for (const [k, o] of [[1, 0.9], [1.6, 0.55], [2.2, 0.2]] as const) {
        await page.evaluate(({ x, y, k, o }) => { const r = document.getElementById("ring")!; r.style.left = `${x}px`; r.style.top = `${y}px`; r.style.transform = `scale(${k})`; r.style.opacity = String(o); }, { x, y, k, o });
        await clock.wait(40);
      }
      await page.evaluate(() => { document.getElementById("ring")!.style.opacity = "0"; });
    };
    const tap = async (box: { x: number; y: number; width: number; height: number }, clock: RecClock) => {
      await page.evaluate(({ x, y }) => { const f = document.getElementById("finger")!; f.style.opacity = "1"; f.style.left = `${x}px`; f.style.top = `${y}px`; }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      await clock.wait(FINGER_MS);
      await page.evaluate(() => { document.getElementById("finger")!.style.transform = "scale(.8)"; });
      // 押した所に、広がって消える輪を出す（指で触った感じを見せる。CSS の動きは止めた時計に従わないので、こちらで3回に分けて広げる）
      await ripple(box.x + box.width / 2, box.y + box.height / 2, clock);
      await page.evaluate(() => { document.getElementById("finger")!.style.transform = "scale(1)"; });
    };
    // ドラッグ: 指の印を押さえる所へ動かし、押さえたまま動かす先まで滑らせて離す（指の印も一緒に動く）
    // 動かす先は、押さえた要素の大きさに対する割合で決める（ツールの中の位置を、台本から画素で書かせないため）
    // ツールの枠の、画面に映っている所（押さえる・動かす先は、この中に収める。外は上下の帯で、ツールに届かない）
    const view = await frameEl.boundingBox();
    if (!view) throw new Error("ツールの枠の位置が分かりませんでした");
    const drag = async (box: { x: number; y: number; width: number; height: number }, step: PlayStep, clock: RecClock) => {
      // 枠の右端・下端は枠の内側に入らないので、押さえる位置は端から1画素だけ内側に収める（from が 0・1 でも、その要素を押さえる。PR #95 の ai-review の指摘）
      const inside = (v: number, size: number) => Math.min(Math.max(v, 1), Math.max(1, size - 1));
      const within = (v: number, lo: number, size: number) => Math.min(Math.max(v, lo + 1), lo + size - 1);
      // 要素が枠より大きく、押さえる位置が映っていないときは、要素の映っている所に寄せる。要素がまったく映っていなければ、押さえない
      const top = Math.max(box.y, view.y), bottom = Math.min(box.y + box.height, view.y + view.height);
      const left = Math.max(box.x, view.x), right = Math.min(box.x + box.width, view.x + view.width);
      if (bottom - top < 2 || right - left < 2) throw new Error("押さえる所が画面に映っていない");
      // なぞる点（画面の位置）。path があれば、その点を滑らかにつないで1筆でなぞる（円・渦を描くゲーム用）。なければ from から dx・dy だけ真っすぐ
      // 要素の中の位置を、画面の位置にする（要素の端から1画素内側・要素の映っている所に収める）
      const onEl = (fx: number, fy: number) => [within(box.x + inside(box.width * fx, box.width), left, right - left), within(box.y + inside(box.height * fy, box.height), top, bottom - top)] as const;
      const [sx, sy] = onEl(...dragPoints(step)[0]);
      // 動かす先は枠の中に収める（外は上下の帯で、ツールに届かない）
      const inView = (x: number, y: number) => [within(x, view.x, view.width), within(y, view.y, view.height)] as const;
      // 真っすぐは、前と同じく、押さえた所（枠の中に寄せたあと）から dx・dy だけ動かす
      // 曲線は、すべての点を押さえる所と同じ決まりで画面の位置にする（同じ点は同じ所になり、1周を閉じられる。手元のレビューの指摘）
      const pts = step.path
        ? step.path.map(([fx, fy]) => onEl(fx, fy))
        : [[sx, sy] as const, inView(sx + box.width * (step.dx ?? 0), sy + box.height * (step.dy ?? 0))];
      const finger = (x: number, y: number) => page.evaluate(({ x, y }) => {
        const f = document.getElementById("finger")!;
        f.style.left = `${x}px`;
        f.style.top = `${y}px`;
        // 指の通った跡を、少しのあいだ残す（どう動かしたかが分かるように。古い点ほど薄くする）
        const c = document.getElementById("trail") as HTMLCanvasElement;
        const w = window as unknown as { __trail?: [number, number][] };
        const t = (w.__trail ??= []);
        t.push([x, y]);
        if (t.length > 16) t.shift();
        const dpr = window.devicePixelRatio || 1;
        if (c.width !== Math.round(c.clientWidth * dpr)) { c.width = Math.round(c.clientWidth * dpr); c.height = Math.round(c.clientHeight * dpr); }
        const g = c.getContext("2d")!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, c.clientWidth, c.clientHeight);
        g.lineCap = "round";
        for (let i = 1; i < t.length; i++) {
          g.strokeStyle = `rgba(255,255,255,${(0.75 * i) / t.length})`;
          g.lineWidth = 3 + (5 * i) / t.length;
          g.beginPath();
          g.moveTo(t[i - 1][0], t[i - 1][1]);
          g.lineTo(t[i][0], t[i][1]);
          g.stroke();
        }
      }, { x, y });
      const clearTrail = () => page.evaluate(() => {
        const c = document.getElementById("trail") as HTMLCanvasElement;
        c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
        (window as unknown as { __trail?: [number, number][] }).__trail = [];
      });
      await page.evaluate(({ x, y }) => { const f = document.getElementById("finger")!; f.style.opacity = "1"; f.style.left = `${x}px`; f.style.top = `${y}px`; }, { x: sx, y: sy });
      await clock.wait(FINGER_MS);
      await page.evaluate(() => { const f = document.getElementById("finger")!; f.style.transform = "scale(.8)"; f.style.transition = "opacity .2s, transform .12s"; });
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      const ms = dragMs(step);
      // 1コマ（1/30秒）に1回動かす（真っすぐの短いドラッグは、前と同じ18回。曲線は、1コマに2回動かすと同じ時刻に2回届き、指の速さを測るゲームで狂う。手元のレビューの指摘）
      const n = step.path ? Math.max(2, Math.round((ms / 1000) * 30)) : Math.max(18, Math.round((ms / 1000) * 30));
      // 曲線のふくらみは、要素の映っている所に収める（点と同じ範囲）
      const at = pathSampler(pts, step.path ? ([x, y]) => [within(x, left, right - left), within(y, top, bottom - top)] as const : undefined);
      for (let k = 1; k <= n; k++) {
        // 真っすぐは、初めはゆっくり、途中で速く、最後はゆっくり（手で動かしたように見せる）
        // 曲線は、初めだけゆっくりで、あとは同じ速さのまま離す（1周を閉じる所で遅くすると、「指が止まった」と受け取るゲームがある。#117 の手元の録画）
        // 滑らかにつないだ線は、点の外へふくらむことがあるので、pathSampler で枠の中に収めてから長さを測る
        const [x, y] = at(step.path ? pathProgress(k / n) : (1 - Math.cos((Math.PI * k) / n)) / 2);
        // 曲線は、時間を進めてから動かし、終点に着いたらすぐ離す（終点で1コマ止まると「指が止まった」と受け取るゲームがある。手元のレビューの指摘）
        if (step.path) await clock.wait(ms / n);
        await page.mouse.move(x, y);
        await finger(x, y);
        if (!step.path) await clock.wait(ms / n);
      }
      await page.mouse.up();
      await moveAway();
      await clearTrail();
      await page.evaluate(() => { const f = document.getElementById("finger")!; f.style.transform = "scale(1)"; f.style.transition = ""; });
    };
    // 最初に操作する所が、初めから見えているようにする（枠の下の端で帯に隠れたまま始まらないように。#66 の動画）
    const first = script.steps.find((s) => s.do !== "wait");
    // 今見えているときだけ動かす（出てくるのを待たない）
    const firstEl = first ? await find(frame, first, 0) : null;
    if (firstEl) await bringIntoView(firstEl).catch(() => undefined);
    await page.waitForTimeout(200);
    if (stepped) await page.clock.runFor(200);
    shots.push(await page.screenshot({ type: "jpeg", quality: 70 }));
    // 早送りで待つ（ふつうの録り方）: 時間はふつうに流しつつ、0.1秒ごとに残りを先へ進めて、ツールの中で ms の時間を進める（動画では ms÷fast の長さ）
    // 先へ進める間に重い描き直しがあると、動画の方が少し長くなるが、ツールの中の時間は ms ちょうどにする（結果の出る時刻を台本どおりにするため）
    // 1コマずつ録るときは、1コマごとに fast コマ分の時間を進める（steppedRecord.ts）
    const fastWait = async (ms: number, fast: number) => {
      // 1回に待つ実時間は、0.1秒か「残り÷倍速」の短い方（短い早送りでも、実時間が ms÷fast を超えないように。PR #104 の ai-review の指摘）
      let passed = 0;
      while (passed < ms) {
        const tick = Math.max(1, Math.min(100, (ms - passed) / fast));
        await page.waitForTimeout(tick);
        passed += tick;
        const jump = Math.min(tick * (fast - 1), ms - passed);
        if (jump > 0) await page.clock.runFor(jump);
        passed += jump;
      }
    };
    // 途中のコマは、真ん中の手順のあとに、うまくいったかにかかわらず必ず撮る（コマは最初・途中・最後の3枚にそろえる）
    const mid = Math.floor((script.steps.length - 1) / 2);
    // 確かめ用のコマ（AIに見せる。録画には入らない）は、押す所を示す赤い丸を消して撮る
    // 丸が文字に重なると「読めない」と指摘され、その指摘を直そうとしたAIが台本の手順を壊した（#66 の動画）。動画の方には丸を残す
    const checkShot = async () => {
      await page.evaluate(() => { const f = document.getElementById("finger")!; f.dataset.o = f.style.opacity; f.style.transition = "none"; f.style.opacity = "0"; });
      shots.push(await page.screenshot({ type: "jpeg", quality: 70 }));
      await page.evaluate(() => { const f = document.getElementById("finger")!; f.style.opacity = f.dataset.o ?? ""; f.style.transition = ""; });
    };
    // 録画の中の手順。時間は clock で進める（ふつうの録り方と、1コマずつ録る形で同じ手順にする）
    const body = async (clock: RecClock) => {
      // 録画に入った時間（撮らない間は除く）。15秒に収まらない手順は、やる前に打ち切る（台本の見積もりより操作が遅れても、上限を守る）
      const recorded = () => clock.seconds();
      const tick = stepped ? (ms: number) => clock.wait(ms) : undefined;
      // 押す・入れるまでの待ち（1.5秒まで）。1コマずつ録るときは、止めた時計を進めながら、短い間隔で押せるかを試す
      // ツールのタイマーで押せるようになるボタン（覆いが消える・無効が外れる）は、時計を進めないと押せるようにならない（PR #513 の ai-review の指摘）
      const act = async (fn: (timeout: number) => Promise<unknown>) => {
        if (!stepped) { await fn(1500); return; }
        for (let waited = 0; ; waited += 100) {
          try { await fn(300); return; } catch (e) {
            if (waited >= 1500) throw e;
            await clock.wait(100);
          }
        }
      };
      await clock.wait(700);
      const runWait = async (w: PlayStep) => {
        if (!w.fast) return clock.wait(w.ms ?? 800);
        await page.evaluate((x) => { const b = document.getElementById("ff")!; b.textContent = `▶▶ 早送り ×${x}`; b.style.display = "block"; }, w.fast);
        await clock.wait(w.ms ?? 800, w.fast);
        await page.evaluate(() => { document.getElementById("ff")!.style.display = "none"; });
      };
      for (const [i, step] of script.steps.entries()) {
        if (recorded() + stepSeconds(step) + 2.2 > maxS) {
          // 残りが待つ手順だけなら、失敗にしない。入る分だけ待って終え、結果が映ったかは、動画の最後のコマで確かめる（#83 では、結果が出ているのに最後の1.5秒の待ちが切れただけで落ちる。12/8 に分かった）
          const rest = script.steps.slice(i);
          if (rest.every((s) => s.do === "wait")) {
            trimmed.push(`${maxS}秒に収めるため、${i + 1}番目から先の待ちを縮めた・省いた`);
            for (const w of rest) {
              const left = maxS - 2.2 - recorded();
              if (left < 0.1) break;
              await runWait(waitWithin(w, left));
            }
          } else failed.push(`${maxS}秒に収めるため、${i + 1}番目から先の手順を切った`);
          break;
        }
        try {
          if (step.do === "wait") {
            await runWait(step);
            continue;
          }
          const l = await find(frame, step, FIND_WAIT_MS, tick);
          if (!l) {
            // 添えるのは押す手順だけ（なぞる所が見つからないときにボタンを候補と取り違えないように。PR #106 の ai-review の指摘）
            const names = step.do === "click" ? await visibleButtons(frame) : [];
            failed.push(`${i + 1}番目の「${step.target}」が見つからなかった${names.length ? `（見えているボタン: ${names.join("・")}）` : ""}`);
            continue;
          }
          try {
            await bringIntoView(l);
            const box = await l.boundingBox();
            if (step.do === "drag") {
              if (!box) throw new Error("押さえる所の位置が分からない");
              await drag(box, step, clock);
              done++;
              await clock.wait(STEP_PAUSE_MS);
              continue;
            }
            if (box) await tap(box, clock);
            // 入れられない・押せない所（止められている・ほかの要素に覆われているなど）は、短い時間で諦めて次へ進む
            if (step.do === "fill") {
              await act((timeout) => l.fill("", { timeout }));
              // 1コマずつ録るときは、1文字ずつ入れて時計を進める（まとめて入れると、動画では一瞬で全部入って見える）
              if (stepped) for (const ch of step.value ?? "") { await l.pressSequentially(ch, { timeout: 1500 }); await clock.wait(70); }
              else await l.pressSequentially(step.value ?? "", { delay: 70, timeout: 1500 + 100 * (step.value ?? "").length });
            } else await act((timeout) => l.click({ timeout }));
            await moveAway();
            done++;
            await clock.wait(STEP_PAUSE_MS);
          } catch (e) {
            failed.push(`${i + 1}番目の「${step.target}」を操作できなかった（${(e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 80)}）`);
          }
        } finally {
          if (i === mid) await clock.hold(checkShot);
        }
      }
      // 途中で打ち切って真ん中まで届かなかったときも、途中のコマを撮る（コマは最初・途中・最後の3枚にそろえる）
      if (shots.length < 2) await clock.hold(checkShot);
      await page.evaluate(() => { document.getElementById("finger")!.style.opacity = "0"; });
      // 結果を読めるよう、最後に止める（残りの時間まで。動画は最後に15秒で切るので、結果を見せる場面が切れないよう短くする）
      await clock.wait(Math.max(300, Math.min(2200, (maxS - recorded()) * 1000)));
    };
    let fastFrames: number[] | undefined;
    if (stepped) fastFrames = (await recordStepped(page, body, out, () => browser.close(), { maxSeconds: maxS, deadline })).fastFrames;
    else await recordToMp4(page, async (rawHold) => {
      const start = Date.now();
      let held = 0;
      await body({
        wait: (ms, fast) => (fast && fastForward ? fastWait(ms, fast) : page.waitForTimeout(ms)),
        hold: async (fn) => { const t = Date.now(); await rawHold(fn); held += Date.now() - t; },
        seconds: () => (Date.now() - start - held) / 1000,
      });
    }, out, () => browser.close(), { maxSeconds: maxS });
    // 最後のコマは、15秒で切ったあとの動画の終わりから取る。録画の画面から撮ると、切れて動画に映っていない結果を見て、合格にすることがある（PR #355 の ai-review の指摘）
    const lastShot = out.replace(/\.mp4$/, "") + "-last.jpg";
    try {
      if (!(await shotFromVideo(out, lastShot))) throw new Error("動画の最後のコマを取り出せませんでした");
      shots.push(fs.readFileSync(lastShot));
    } finally {
      fs.rmSync(lastShot, { force: true });
    }
    return { done, failed, shots, ...(fastFrames ? { fastFrames } : {}), ...(trimmed.length ? { trimmed } : {}) };
  } catch (e) {
    if (timedOut) throw new SteppedTimeout(`1コマずつ録る時間の上限（${Math.round(budget / 1000)}秒）を超えました（ページが止まった可能性があります）`);
    throw e;
  } finally {
    clearTimeout(watchdog);
    await browser.close().catch(() => undefined);
  }
}

// コマを確かめる AI への指示。録画でできることと、台本を書く AI に渡している終わり方の決まり（PLAY_STEP_RULES）も伝える
// edited: 作った人（ルーティン）が編集して、オチを頭に置いた動画（最初のコマにオチが映っているかも見る。docs/routine-tool-build.md の 8）
export const playCheckSystem = (edited = false) => `あなたは短い縦長の動画（Xのタイムラインで流れる）の編集者です。動くツールを遊ぶ様子を録画した動画の、最初・途中・最後のコマを見て、次に当てはまる問題だけを挙げます（好みの問題は挙げない）。
- 最初のコマと上の一言で、何をするものかが分からない${edited ? `
- 最初のコマに、オチ（失敗した結果の数字・破れた・崩れた・壊れた絵、または、いちばん驚く結果）が映っていない（「はじめる」の画面・遊び方の案内・遊ぶ前のまま・作業の途中だけ）。この動画は編集して、オチを頭に置く決まり` : ""}
- 最後のコマで、遊んだ結果（答え・オチ・できあがったもの）が見えていない（エラー・空の画面・押す前のまま）。わざと失敗した結果（破れた・崩れた・けがをした・ゲームオーバー・0点など、失敗のオチが分かる画面）で終わるのは、結果が見えているとみなす（台本の決まりで、最初の1回はわざと失敗してオチを見せる。うまく遊べていない・点が低いことを問題にしない）
- 文字が小さすぎて読めない・はみ出している・重なっている
${edited ? `この動画は、作った人が長めに録った素材（台本はその素材のもの）を編集したもの。完成した動画の長さ・順番は、台本と違ってよい。
編集の決まり（直し方は、この中でできることだけを書く）:
- 完成した動画は${ROUTINE_EDIT_SECONDS_MAX}秒まで。切る・並べ替える・速さを変える・寄る（中央を切り抜く。上下の帯と帯の文字は切らずに残す）・文字を重ねる、ができる。ツールの画面そのものを描き変える・別の画面を足すことはできない
- 素材の台本は、録り直せる（click・fill・drag（曲線は path）・wait）` : `録画の決まり（直し方は、この中でできることだけを書く）:
- ${PLAY_TIME_RULE}
- 使える手順は click・fill・drag（曲線は path）・wait（早送りは fast を2〜${FAST_MAX}、ms は${FAST_WAIT_MAX}まで）だけで、${PLAY_STEPS_MAX}個まで。ツールの見た目を変える・要素を隠す・画面を切り取ることはできない`}
- 早送りを使っても${edited ? ROUTINE_EDIT_SECONDS_MAX : PLAY_SECONDS_MAX}秒では最後の結果まで届かないツール（何問も答える・何面も進む など）は、いちばん見せたい場面（1回分の答えや判定・できあがっていく様子）がはっきり見えて終わっていれば、結果が見えていないとはしない。早送りや手順の入れ替えで最後まで届くなら、その直し方を書く
- ツールの枠は幅${PHONE_W}px・高さ${(1920 - TOP - BOTTOM) / SCALE}pxで、下の端より下は映らない。遊び方や結果が分かるのに関わらない小さな注意書きが、下の端で切れているだけなら挙げない
問題がなければ issues は空。
出力はJSONのみ: {"issues":["問題と、台本をどう直すか"]}`;

// 録画のコマ（最初・途中・最後）をAIに見せて、伝わるかを確かめる（Claude のキーがなければ確かめを飛ばす）
export async function checkPlay(p: ProjectRow, script: PlayScript, shots: Buffer[], opts: { edited?: boolean } = {}): Promise<PlayCheck> {
  if (!claudeModelId()) return { ok: true, issues: [], skipped: "Claude のキーがないため、コマの確かめを飛ばしました" };
  const out = await callClaude({
    purpose: "遊ぶ様子の動画の確かめ",
    projectId: p.id,
    modelId: lightModelId(),
    system: playCheckSystem(opts.edited),
    content: [
      { type: "text", text: `ツール名: ${p.title}\n上の一言: ${script.hook}\n台本: ${script.steps.map((s) => (s.do === "wait" ? `待つ${s.ms}ms${s.fast ? `（${s.fast}倍の早送り）` : ""}` : s.do === "drag" ? `${s.path ? "曲線でなぞる" : "動かす"}「${s.target}」` : `${s.do === "fill" ? "入力" : "押す"}「${s.target}」${s.value ? `に「${s.value}」` : ""}`)).join(" → ")}` },
      ...shots.flatMap((b, i) => [{ type: "text" as const, text: ["最初", "途中", "最後"][i] ?? `${i + 1}枚目` }, { type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: b.toString("base64") } }]),
    ],
    maxTokens: 2000,
  });
  return parsePlayCheck(out);
}

const g = globalThis as unknown as { __aiLabPlayQueue?: Promise<unknown>; __aiLabPlayPending?: Set<number> };
// 動画を作っている（順番待ちを含む）案件。同じ案件の動画を重ねて頼まれても受け付けない（同じ動画が何本もでき、そのぶん費用がかかるため）
const pending = (g.__aiLabPlayPending ??= new Set());
export const playVideoPending = (projectId: number) => pending.has(projectId);

// 動くツールの案件の、今の版を遊ぶ様子の動画を作る。台本 → 録画 → コマの確かめ。問題があれば台本を1回だけ直して撮り直す
// 同時に作るのは1本だけ（ブラウザと動画の変換でメモリを使うため）。作っている途中に頼まれたら、順番待ちにして、前のものが終わってから作る（断らない）
// 同じ版のいちばん新しい動画に、確かめで残った指摘（問題なしだった・動画がない・別の版の動画なら空）
export function lastPlayIssues(projectId: number, version: number): string[] {
  const last = db().prepare("SELECT ok, check_json FROM play_videos WHERE project_id = ? AND version = ? ORDER BY id DESC LIMIT 1").get(projectId, version) as { ok: number; check_json: string } | undefined;
  if (!last || last.ok) return [];
  const issues = (JSON.parse(last.check_json) as Partial<PlayCheck>).issues;
  return Array.isArray(issues) ? issues.filter((x): x is string => typeof x === "string").slice(0, 10) : [];
}

// hint: 作り直すときの運営者の指示（任意。300文字まで）
export function makePlayVideo(projectId: number, hint?: string): Promise<number> {
  if (pending.has(projectId)) throw new Error("この案件の遊ぶ様子の動画は、いま作っています（順番待ちを含む）。できあがるまでお待ちください");
  pending.add(projectId);
  const before = (g.__aiLabPlayQueue ?? Promise.resolve()).catch(() => undefined);
  // 順番待ちの間から「いまAIがやっていること」に出す（右下の表示・オフィス・マージ前の確認に出るように）
  const run = withActivity({ key: `play-video-${projectId}`, title: `遊ぶ様子の動画「${getProject(projectId)?.title ?? `#${projectId}`}」`, models: [claudeModelId() ?? "claude-opus-5-5"], room: "pr", doing: "遊ぶ様子の動画", projectId }, async (step) => {
    step("順番待ちです");
    await before;
    return makeOnce(projectId, step, hint);
  }).finally(() => pending.delete(projectId));
  g.__aiLabPlayQueue = run.catch(() => undefined);
  return run;
}

// deps: テストで、AI と録画を差し替える
export type PlayDeps = { write: typeof writePlayScript; render: typeof renderPlay; check: typeof checkPlay };
export async function makeOnce(projectId: number, step: (status: string) => void = () => {}, hint?: string, deps: Partial<PlayDeps> = {}): Promise<number> {
  const { write, render, check: look } = { write: writePlayScript, render: renderPlay, check: checkPlay, ...deps };
  const p = getProject(projectId);
  if (!p || p.kind !== "tool") throw new Error("動くツールの案件だけ、遊ぶ様子の動画を作れます");
  const lp = versionLp(p, p.lp_version);
  if (!lp?.tool) throw new Error("ツールがまだありません");
  // 途中で失敗したら、この回に作った動画のファイルを消す（どこからも参照されないファイルを残さない）
  const made: string[] = [];
  let saved = false;
  try {
    const tool = lp.tool;
    const opts = { data: tool.data, fonts: tool.fonts, illustration: lp.design?.illustration?.url, images: tool.images, files: tool.files };
    // Claude Code がツールと一緒に書いた台本があれば、その手順で録画する（AIは一言と投稿文の案だけを書く）
    const given = givenPlayScript(p.id, tool.html);
    if (given) logEvent(p.id, "system", "play-video", "ツールを作った人（Claude Code）が書いた台本の手順で録画します");
    // 作り直すときは、同じ版のいちばん新しい動画に残った指摘を、最初の台本から渡す（前の指摘が次の台本に伝わらず、同じ問題が続いていたため。運営者が決めた）
    const prevIssues = lastPlayIssues(p.id, p.lp_version);
    if (prevIssues.length || hint) logEvent(p.id, "human", "play-video", `遊ぶ様子の動画を作り直します${prevIssues.length ? `（前の動画の指摘${prevIssues.length}件を台本に渡します）` : ""}${hint ? `。運営者の指示: ${hint}` : ""}`);
    // 今の版の台本がなければ、前の版の台本（作った人が書いたもの）を、今の版で録画してみる（AI は呼ばない）。すべての手順ができたら、その手順を使う
    // できなければ（ツールが変わって押す所がないなど）、その台本とできなかった手順を渡して、AI に書き直させる。運営者の指示があるときも、手順に反映できるよう、元にして書き直させる
    const old = given ? null : inheritedPlayScript(p.id, p.lp_version, tool.html);
    let inherited = false; // 前の版の台本の手順で録画しているか
    let base: PlayScript | undefined;
    let notes0: string[] = [];
    if (old) {
      const oldScript: PlayScript = { hook: old.script.hook ?? bandTitle(p.title).slice(0, PLAY_HOOK_MAX), steps: old.script.steps, caption: "", ...(old.script.seed !== undefined ? { seed: old.script.seed } : {}) };
      // 指示があるときは、今の版で落ちた台本でも、書き直しの元として渡す（PR #355 の ai-review の指摘）
      if (hint?.trim()) base = oldScript;
      else if (!old.failed) {
        step("前の版の台本が、今の版でも動くか試しています");
        const trial = `play-${p.id}-${Date.now()}${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}.mp4`;
        made.push(trial);
        const r = await render(oldScript, tool.html, { ...opts, seed: oldScript.seed ?? 1 }, p.title, playVideoPath(trial)!);
        removePlayFiles(trial);
        if (r.done > 0 && !r.failed.length) {
          inherited = true;
          logEvent(p.id, "system", "play-video", "前の版のときに、ツールを作った人（Claude Code）が書いた台本が今の版でも動いたので、その手順で録画します");
        } else {
          base = oldScript;
          notes0 = r.failed;
          logEvent(p.id, "system", "play-video", `前の版の台本は今の版に合わないため、AIが書き直します: ${r.failed.join(" / ").slice(0, 300)}`);
        }
      }
    }
    step("台本を書いています");
    // 前の版の台本の手順を使うときは、前の動画（別の台本）に残った指摘は渡さない
    let script = await write(p, tool.html, inherited ? [] : [...notes0, ...prevIssues], { ...(given ? { given } : inherited ? { given: old!.script } : {}), ...(base ? { prev: base } : {}), hint });
    let file = "";
    let check: PlayCheck = { ok: false, issues: [] };
    // 録った乱数の種（動画と一緒に残す。同じ台本・同じ種で、同じ動きを録り直せる）
    let seed = 1;
    for (let round = 0; round < 2; round++) {
      // 同じ案件・同じ時刻でも重ならないよう、時刻のうしろに乱数を足す
      file = `play-${p.id}-${Date.now()}${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}.mp4`;
      made.push(file);
      step(round === 0 ? "遊ぶ様子を録画しています" : "撮り直しています");
      // AI が書いた台本は、撮り直しでは種を変える（同じ種では、同じ動きにしかならないため）
      // 作った人の台本（今の版・前の版）は、種を書いていなくても1のまま（手元の play-check.mts と同じ動きにする。PR #513 の ai-review の指摘）
      seed = script.seed ?? (given || inherited ? 1 : round + 1);
      const r = await render(script, tool.html, { ...opts, seed }, p.title, playVideoPath(file)!);
      if (r.fallback) logEvent(p.id, "system", "play-video", `1コマずつ録れなかったため、画素1倍のふつうの録り方で録りました（${r.fallback}）`);
      else if (r.lowRes) logEvent(p.id, "system", "play-video", `画素2倍では時間に収まらなかったため、画素1倍で1コマずつ録りました（${r.lowRes}）`);
      // 最後の画面（遊んだ結果）を、動画と並べて残す（X の宣伝に付ける画像）
      const last = r.shots.at(-1);
      if (r.done > 0 && last) fs.writeFileSync(playShotPath(file)!, last);
      if (r.done > 0) step("録画したコマを確かめています");
      const notes = [...r.failed, ...(r.done === 0 ? ["台本の操作が1つもできなかった（押す所の文字やセレクタが、HTMLと合っていない）"] : [])];
      check = r.done === 0 ? { ok: false, issues: notes } : await look(p, script, r.shots);
      if (r.done > 0 && notes.length) check = { ...check, ok: false, issues: [...notes, ...check.issues] };
      if (check.ok || round === 1) break;
      removePlayFiles(file);
      // 1回目の確かめの指摘も経過に残す（最後の回の指摘しか残らず、撮り直しで何が変わったかを追えなかったため。#66 の動画）
      logEvent(p.id, "ai", "play-video", `遊ぶ様子の動画の1回目の確かめで問題があったため、撮り直します: ${check.issues.join(" / ").slice(0, 300)}`);
      // 今の版を作った人が確かめた台本があるときは、撮り直しでも手順は変えない（AIは一言と投稿文の案だけを書き直す）
      // #66 では、見た目の指摘を直そうとしたAIが「ふたを開ける」を使えない手順に書き換え、最後まで届かなくなった
      // 前の版の台本は、今の版で確かめたものではないので、確かめに落ちたら、AI に手順も直させる
      // 落ちたことは、撮り直しを待たずに残す（撮り直しが途中で失敗しても、次に同じ台本を使わないように。PR #355 の ai-review の指摘）
      if (inherited) db().prepare("UPDATE play_scripts SET failed_version = ? WHERE project_id = ? AND html_hash = ?").run(p.lp_version, p.id, old!.hash);
      inherited = false;
      script = await write(p, tool.html, check.issues, given ? { given, prev: script, hint } : { prev: script, hint });
    }
    const id = Number(db().prepare("INSERT INTO play_videos (project_id, version, file, hook, caption, script, check_json, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(p.id, p.lp_version, file, script.hook, script.caption, JSON.stringify({ ...script, seed }), JSON.stringify(check), check.ok ? 1 : 0).lastInsertRowid);
    saved = true;
    // 公開中の版の動画ができたら、公開サイトのバナーに使う遊んだ結果の画面も入れる（AI は呼ばない。失敗しても動画づくりは止めない）
    // 公開中かどうか・どの版かは、入れるときに読み直して見る（録画の間に公開されることがあるため）
    if (check.ok) {
      void import("./playCard").then((m) => m.syncPlayCard(p.id)).catch((e) => logEvent(p.id, "system", "play-video", `公開サイトのバナーの画面を入れられませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
    }
    logEvent(p.id, "ai", "play-video", `遊ぶ様子の動画を作りました（第${p.lp_version}版。「${script.hook}」${check.ok ? "" : `。確かめで残った問題: ${check.issues.join(" / ").slice(0, 200)}`}）`);
    return id;
  } finally {
    if (!saved) for (const f of made) removePlayFiles(f);
  }
}

// 見た目の確かめ（lookCheck.ts）に使う、遊んでいる画面のコマ（1秒に1枚。ツールの枠だけを切り出す）。作った人の台本がない・1つも操作できないときは null
// AI は呼ばない。動画づくりと同じ順番待ちに入れる（ブラウザと動画の変換でメモリを使うので、同時に録画しない）。録画とコマのファイルは残さない
export function playFrames(p: ProjectRow, lp: Lp): Promise<Buffer[] | null> {
  return playLook(p, lp).then((x) => x?.frames ?? null);
}
// 公開前の見た目の確かめに見せる、1秒ごとのコマと、動きの連続8コマ（12/23。motionStrip.ts）
// 動きの8コマは、1コマずつ録れたときだけ作る（早送りの区間を避けるため。ふつうの録り方では、早送りの区間が分からない）。選べなければ null
export function playLook(p: ProjectRow, lp: Lp): Promise<{ frames: Buffer[]; motion: Buffer | null } | null> {
  const tool = lp.tool;
  const given = tool ? givenPlayScript(p.id, tool.html) : null;
  if (!tool || !given) return Promise.resolve(null);
  const before = (g.__aiLabPlayQueue ?? Promise.resolve()).catch(() => undefined);
  const run = before.then(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "look-"));
    try {
      const mp4 = path.join(dir, "play.mp4");
      const r = await renderPlay({ hook: given.hook ?? bandTitle(p.title).slice(0, PLAY_HOOK_MAX), steps: given.steps, caption: "" }, tool.html, { data: tool.data, fonts: tool.fonts, illustration: lp.design?.illustration?.url, images: tool.images, files: tool.files, seed: given.seed ?? 1 }, p.title, mp4);
      if (!r.done) return null;
      await ffmpeg(["-i", mp4, "-vf", `fps=1,crop=1080:${1920 - TOP - BOTTOM}:0:${TOP},scale=${PHONE_W}:-2`, "-q:v", "3", path.join(dir, "f%02d.jpg")]);
      const frames = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort().slice(0, PLAY_SECONDS_MAX + 1).map((f) => fs.readFileSync(path.join(dir, f)));
      const motion = r.stepped && r.fastFrames ? await motionStrip(mp4, { crop: `crop=1080:${1920 - TOP - BOTTOM}:0:${TOP},`, exclude: new Set(r.fastFrames) }).catch(() => null) : null;
      return { frames, motion };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  g.__aiLabPlayQueue = run.catch(() => undefined);
  return run;
}

// 公開中の版の遊ぶ様子の動画と最後の画面。なければ作る（作っている途中なら、終わるまで待つ）
// 今は X の宣伝に自動では付けない（画像・動画は運営者が手で X に出す。12/4 に運営者が決めた）。運営者が用意した画像・動画を自動で出す形にするときのために残す
// 確かめで問題が残った動画は使わない（来た人に、伝わらない動画を見せないため）
// 設定の「公開したときに動画を自動で作る」がオフでも、届け方が画像・動画を求めているときは作る（12/4 に運営者が決めた）
// 予算の自動運転が「節約」のときは、新しくは作らない（すでにある録画は使う）
export async function ensurePlayMedia(projectId: number, version: number, need: "image" | "video"): Promise<{ video: string; shot: string | null }> {
  let got = latestPlayMedia(projectId, version);
  if (!got) {
    const s = getSettings();
    if (s.budgetAutopilot && autopilotLevel().level === "saving") throw new Error("予算の自動運転が「節約」のため、遊ぶ様子の録画は新しく作りません");
    if (pending.has(projectId)) await (g.__aiLabPlayQueue ?? Promise.resolve()).catch(() => undefined);
    else await makePlayVideo(projectId);
    got = latestPlayMedia(projectId, version);
    if (!got) throw new Error("遊ぶ様子の動画を作りましたが、確かめで問題が残ったため使いません");
  }
  // 画像が要るのに最後の画面がない（前に作った録画）ときは、動画の終わりから取り出す
  if (need === "image" && !got.shot) {
    const shot = got.video.replace(/\.mp4$/, ".jpg");
    if (await shotFromVideo(got.video, shot)) got = { ...got, shot };
  }
  return got;
}

// 公開したときに、ねらいが「広がる」の案件は、裏で遊ぶ様子の動画を作っておく（投稿に使う。失敗しても公開は止めない）
// 設定の「公開したときに動画を自動で作る」がオンのときだけ（運営者が、必要なときだけ作れればよいと決めた。案件の画面のボタンからはいつでも作れる）
export function makePlayVideoOnPublish(p: Pick<ProjectRow, "id" | "kind" | "aim">) {
  const s = autoSettings(); // 予算の自動運転で止めることがある
  if (!s.playVideoOnPublish || p.kind !== "tool" || p.aim !== "spread" || s.killSwitch || pending.has(p.id)) return;
  // ルーティンが撮った、公開した版の動画が使えるなら作らない（費用をかけて、使わない動画を作らないように）
  // 使えるか（ファイルが残っているか）は、動画を選ぶときと同じ決まりで見る（行だけ残っていて使えないときは作る。PR #532 の ai-review の指摘）
  const live = (db().prepare("SELECT public_version FROM projects WHERE id = ?").pluck().get(p.id) as number | null) ?? null;
  if (live !== null && routineMedia(p.id, live)) return;
  void makePlayVideo(p.id).catch((e) => logEvent(p.id, "system", "play-video-error", `遊ぶ様子の動画を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
}

// ---- 公開の前に、動画を用意しておく（12/29 に運営者が決めた。docs/design-video-before-publish.md） ----
// 新作の動画は、ツールを作ったルーティンが、チェックを通ったあとに録って入れる。入らなかった・確かめに落ちたときは、公開の時刻に作るのではなく、
// 公開の判断待ちが出てから VIDEO_ROUTINE_WAIT_MIN 分たっても使える動画がなければ（予約済みなら、すぐ）、サーバーが作る（運営者が公開の前に見られるように）
export const VIDEO_ROUTINE_WAIT_MIN = 60;
// サーバーが1つの版に作る回数（1回で台本の書き直しと撮り直しを1回するので、2回で4本まで録る）。超えたら運営者に知らせ、案件の画面で指示を書いて作り直してもらう
export const VIDEO_SERVER_TRIES = 2;
// 見回りが作り始めたときの経過の書き出し（作り始めた回数を数えるのに使う）
const PREPARE_MARK = "公開の前に見られるよう、";
const waitedOnce = (projectId: number, kind: string, mark: string) =>
  !!db().prepare("SELECT 1 FROM events WHERE project_id = ? AND kind = ? AND message LIKE ?").get(projectId, kind, `%${mark}%`);
// 1つの版につき1回だけ、経過に残して運営者に知らせる
function noticeOnce(p: Pick<ProjectRow, "id" | "title" | "lp_version">, kind: string, text: (mark: string) => string): void {
  const mark = `第${p.lp_version}版`;
  if (waitedOnce(p.id, kind, mark)) return;
  const msg = text(mark);
  logEvent(p.id, "system", kind, msg);
  notifyHuman(`#${p.id}「${p.title}」: ${msg}`);
}
// 予約の時刻になったが、今の版の動画を運営者が確かめていないので、公開を待つ（loop.ts の publishScheduledNow）
export function videoWaitNotice(p: Pick<ProjectRow, "id" | "title" | "lp_version">): void {
  const has = !!publishVideo(p.id, p.lp_version);
  noticeOnce(p, "video-wait", (mark) => has
    ? `公開の時刻になりましたが、${mark}の遊ぶ様子の動画をまだ確かめていないので、公開を待っています。案件の画面の動画で「この動画で公開する」を押すと、次の見回りで公開します`
    : `公開の時刻になりましたが、${mark}の遊ぶ様子の動画がまだないので、公開を待っています（動画を作り、できたら確かめてもらいます）`);
}
// 動画ができたら、確かめてもらうよう知らせる（公開を承認したあとに作った動画。1つの版につき1回。12/30）
export function videoReadyNotice(projectId: number): void {
  const p = getProject(projectId);
  if (!p || !needsVideoConfirm(p) || !approvedForPublish(p) || !publishVideo(p.id, p.lp_version) || videoConfirmed(p)) return;
  noticeOnce(p, "video-ready", (mark) => `${mark}の遊ぶ様子の動画ができました。案件の画面の動画で見て「この動画で公開する」を押すと、予約の時刻に公開します`);
}
// 今の版の公開を承認したか（予約がある、または今の版を入れたあとに出た公開の判断待ちを承認した）
export const approvedForPublish = (p: Pick<ProjectRow, "id" | "publish_at">): boolean => !!p.publish_at || !!db().prepare(
  `SELECT 1 FROM approvals a WHERE a.project_id = ? AND a.kind = 'publish' AND a.status = 'approved'
     AND a.created_at >= COALESCE((SELECT MAX(v.created_at) FROM lp_versions v WHERE v.project_id = a.project_id), '')`).get(p.id);

// 公開を承認した「広がる」の新作で、今の版の使える動画がないものに、サーバーで動画を作る（5分ごとの見回りから。1回に1件）。作り始めた案件の番号を返す
// 12/30 から、承認する前（版ごと）には作らない。承認したらまずルーティンに頼み（toolRoutine.ts の startVideoRoutine）、頼めなかった・1時間たっても届かないときだけ作る
// make: テストで差し替える
export function prepareVideosBeforePublish(now = Date.now(), make: (projectId: number) => Promise<unknown> = (id) => makePlayVideo(id)): number[] {
  const s = autoSettings();
  if (s.killSwitch || !s.videoBeforePublish) return [];
  const rows = db().prepare(
    `SELECT * FROM projects p WHERE p.demo = 0 AND p.kind = 'tool' AND p.aim = 'spread' AND p.published_at IS NULL AND p.public_slug IS NULL AND p.stage = 'lp'
       AND (p.video_routine_version IS NOT p.lp_version OR p.video_routine_at <= ?)
     ORDER BY COALESCE(p.publish_at, '9999'), p.id`,
  ).all(toDbTime(now - VIDEO_ROUTINE_WAIT_MIN * 60_000)) as ProjectRow[];
  for (const p of rows) {
    if (pending.has(p.id) || buildingNow(p.id) || publishVideo(p.id, p.lp_version) || !approvedForPublish(p)) continue;
    // 作り始めた回数で数える（台本や録画で失敗して動画が残らなくても、5分ごとに作り直し続けないように。PR の手元のレビューの指摘）
    const tries = db().prepare("SELECT COUNT(*) FROM events WHERE project_id = ? AND kind = 'play-video' AND message LIKE ?").pluck().get(p.id, `${PREPARE_MARK}第${p.lp_version}版%`) as number;
    if (tries >= VIDEO_SERVER_TRIES) {
      noticeOnce(p, "video-fail", (mark) => `${mark}の遊ぶ様子の動画を自動で${tries}回作りましたが、使える動画ができませんでした（確かめで問題が残った・作れなかった）。案件の画面の「作り直す」に指示を書いて作り直してください（動画を確かめるまで、公開を待ちます）`);
      continue;
    }
    if (s.budgetAutopilot && autopilotLevel().level === "saving") {
      noticeOnce(p, "video-fail", (mark) => `予算の自動運転が「節約」のため、${mark}の遊ぶ様子の動画を自動では作りません。案件の画面の「動画を作る」で作ってください（動画を確かめるまで、公開を待ちます）`);
      continue;
    }
    logEvent(p.id, "system", "play-video", `${PREPARE_MARK}第${p.lp_version}版の遊ぶ様子の動画を作ります（公開を承認したあと、ルーティンの動画が届かない・確かめに落ちたため。${tries + 1}回目）`);
    void make(p.id).then(() => videoReadyNotice(p.id), (e) => logEvent(p.id, "system", "play-video-error", `遊ぶ様子の動画を作れませんでした: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`));
    return [p.id];
  }
  return [];
}
