// 人の動きを録った動き（Mixamo などの FBX）を、素材の骨入りの体（Tripo の骨入れ。骨の名前は Mixamo と同じ）に合わせた動きの GLB にする
// 使い方: npx tsx scripts/fbx-to-glb.mts --body <骨入りの体の .glb> --out <出す .glb> [--in-place] [--fps 30] 名前=<動きの .fbx> [名前=<.fbx> ...]
//   例: npx tsx scripts/fbx-to-glb.mts --body swordsman.glb --out moves.glb slash=Slash.fbx parry=Block.fbx
// - 出す GLB には、体の骨（中身の形なし）と、名前を付けた動き（animations）だけが入る。ツールでは、体と動きを別々に GLTFLoader で読み、
//   new THREE.AnimationMixer(体の scene) で再生する（骨の名前が同じなので、そのまま当たる）
// - 骨の向きの違いは、構えの形（T ポーズ）どうしの差で直す（元の骨の世界での回り × 元の構えの逆 × 体の構え）。骨の名前が同じでも、骨の向き（軸）が違う体に当てられる
// - 腰（Hips）の移動は、腰の高さの比で縮めて体に合わせる。--in-place で前後左右の移動を消す（その場で動く）
// - 読み込み・書き出しは、ツールと同じ版の three.js（toolLibs の TOOL_LIBS.three）の FBXLoader・GLTFLoader・GLTFExporter を、手元の Chromium（Playwright）の中で動かす
//   three は npm から取って、空の作業用のフォルダで開く（中のスクリプトは動かさない。scripts/vendor-tool-libs.mts と同じ）
//   Chromium は、CHROMIUM_PATH か、~/Library/Caches/ms-playwright の chrome-headless-shell を使う
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { glbProblem } from "../src/lib/toolAssets";
import { parseArgs, sampleTimes } from "./fbxToGlbArgs";
import { TOOL_LIBS } from "../lp-site/src/lp/toolLibs";

// ページの中で動かす部分（three は window.T に置く。ページの中の three は型を持たないので any で扱う）
/* eslint-disable @typescript-eslint/no-explicit-any */
type PageIn = { body: string; fbx: { name: string; b64: string }[]; inPlace: boolean; fps: number };
type PageOut = { glb: string; report: { name: string; seconds: number; matched: number; missing: string[] }[] };
function inPage(o: PageIn): Promise<PageOut> {
  const T = (window as unknown as { T: Record<string, any> }).T;
  const ab = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
  return new Promise<PageOut>((resolve, reject) => {
    new T.GLTFLoader().parse(ab(o.body), "", (g: any) => {
      try {
        const root = g.scene;
        root.updateMatrixWorld(true);
        const bones: any[] = [];
        root.traverse((x: any) => { if (x.isBone) bones.push(x); });
        if (!bones.length) throw new Error("体の GLB に骨がありません（骨入れした体を渡してください）");
        // 体の構え（読み込んだときの形）の、骨ごとの回りと位置
        const restLocal = new Map(bones.map((b) => [b, b.quaternion.clone()]));
        const restWorld = new Map(bones.map((b) => [b, b.getWorldQuaternion(new T.Quaternion())]));
        // 全身の動きを写すのに要る骨（腰・背骨・頭・腕・脚）。体と動きの両方になければ止める（一部だけ動く動きを、うまくいったように出さない。PR の手元のレビューの指摘）
        const KEY = ["Hips", "Spine", "Head", "LeftArm", "RightArm", "LeftForeArm", "RightForeArm", "LeftUpLeg", "RightUpLeg", "LeftLeg", "RightLeg"];
        const plain = (n: string) => n.replace(/^mixamorig:?/, "");
        const lack = KEY.filter((k) => !bones.some((b) => plain(b.name) === k));
        if (lack.length) throw new Error(`体に、全身の動きに要る骨がありません: ${lack.join(", ")}（体は Mixamo の骨の名前で骨入れしたものを使ってください）`);
        const hips = bones.find((b) => plain(b.name) === "Hips");
        const hipsRestPos = hips.position.clone();
        const tBox = new T.Box3().setFromObject(root);
        const hipsRestWorldY = hips.getWorldPosition(new T.Vector3()).y - (Number.isFinite(tBox.min.y) ? tBox.min.y : 0);
        const clips: any[] = [];
        const report: PageOut["report"] = [];
        for (const f of o.fbx) {
          const src = new T.FBXLoader().parse(ab(f.b64), "");
          const clip = src.animations?.[0];
          if (!clip) throw new Error(`${f.name}: FBX に動き（animations）がありません`);
          src.updateMatrixWorld(true);
          const sb: any[] = [];
          src.traverse((x: any) => { if (x.isBone) sb.push(x); });
          const sByName = new Map(sb.map((b) => [b.name, b]));
          const srcRestWorld = new Map(sb.map((b) => [b, b.getWorldQuaternion(new T.Quaternion())]));
          const sHips = sb.find((b) => /hips$/i.test(b.name));
          const sHipsRest = sHips ? sHips.getWorldPosition(new T.Vector3()) : null;
          // 足もとの高さ（形のない FBX は箱が空なので、地面を 0 とする）
          const sBox = new T.Box3().setFromObject(src), sMinY = Number.isFinite(sBox.min.y) ? sBox.min.y : 0;
          const scale = sHipsRest && sHipsRest.y - sMinY > 1e-6 ? hipsRestWorldY / (sHipsRest.y - sMinY) : 1;
          const pairs = bones.filter((b) => sByName.has(b.name)).map((b) => [b, sByName.get(b.name)]);
          const missing = bones.filter((b) => !sByName.has(b.name)).map((b) => b.name);
          const key = missing.filter((n) => KEY.includes(plain(n)));
          if (key.length) throw new Error(`${f.name}: 全身の動きに要る骨が、動きの FBX にありません: ${key.join(", ")}（体は Mixamo の骨の名前で骨入れしたものを使ってください）`);
          if (pairs.length < 10) throw new Error(`${f.name}: 骨の名前が体とほとんど合いません（合ったのは${pairs.length}本）。体は Mixamo の骨の名前で骨入れしたものを使ってください`);
          const mixer = new T.AnimationMixer(src);
          // 1回だけ再生し、終わりの時刻で止める（繰り返しのままだと、終わりの時刻で先頭の姿勢に戻る。PR の手元のレビューの指摘）
          const act = mixer.clipAction(clip);
          act.setLoop(T.LoopOnce, 1); act.clampWhenFinished = true; act.play();
          // 最後のコマは、必ず動きの終わりの時刻にする
          const times = Float32Array.from((window as unknown as { sampleTimes: (d: number, f: number) => number[] }).sampleTimes(clip.duration, o.fps));
          const n = times.length;
          const q = new Map(pairs.map(([b]) => [b, new Float32Array(n * 4)]));
          const hp = new Float32Array(n * 3);
          const tw = new T.Quaternion(), pw = new T.Quaternion(), d = new T.Vector3(), inv = new T.Matrix4();
          for (let i = 0; i < n; i++) {
            const t = times[i];
            mixer.setTime(t);
            src.updateMatrixWorld(true);
            for (const b of bones) b.quaternion.copy(restLocal.get(b));
            root.updateMatrixWorld(true);
            // 親から順に（bones は traverse の順なので、親が先）
            for (const [b, s] of pairs) {
              s.getWorldQuaternion(tw);
              tw.multiply(srcRestWorld.get(s).clone().invert()).multiply(restWorld.get(b));
              b.parent.getWorldQuaternion(pw);
              b.quaternion.copy(pw.invert().multiply(tw));
              b.updateMatrixWorld(true);
              q.get(b)!.set([b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w], i * 4);
            }
            let p = hipsRestPos.clone();
            if (sHips && sHipsRest && sByName.get(hips.name) === sHips) {
              d.copy(sHips.getWorldPosition(new T.Vector3())).sub(sHipsRest).multiplyScalar(scale);
              if (o.inPlace) { d.x = 0; d.z = 0; }
              // 世界での移動を、腰の親の中の向き・大きさに直す
              inv.copy(hips.parent.matrixWorld).invert();
              const w0 = hips.parent.localToWorld(hipsRestPos.clone());
              p = w0.add(d).applyMatrix4(inv);
            }
            hp.set([p.x, p.y, p.z], i * 3);
          }
          const tracks: any[] = [...q.entries()].map(([b, v]) => new T.QuaternionKeyframeTrack(`${b.name}.quaternion`, times, v));
          tracks.push(new T.VectorKeyframeTrack(`${hips.name}.position`, times, hp));
          clips.push(new T.AnimationClip(f.name, clip.duration, tracks));
          report.push({ name: f.name, seconds: Math.round(clip.duration * 100) / 100, matched: pairs.length, missing: missing.slice(0, 20) });
        }
        // 体の構えに戻し、形（mesh）を外して骨だけを書き出す
        for (const b of bones) b.quaternion.copy(restLocal.get(b));
        hips.position.copy(hipsRestPos);
        const drop: any[] = [];
        root.traverse((x: any) => { if (x.isMesh) drop.push(x); });
        for (const x of drop) {
          // 骨が形の子になっている書き出しもあるので、子があれば、同じ位置・向き・大きさの空の物に置き換える（骨の世界での位置を変えない。PR の手元のレビューの指摘）
          const parent = x.parent;
          if (x.children.length) {
            const g = new T.Object3D();
            g.name = x.name; g.position.copy(x.position); g.quaternion.copy(x.quaternion); g.scale.copy(x.scale);
            for (const c of [...x.children]) g.add(c);
            parent.children.splice(parent.children.indexOf(x), 0, g); g.parent = parent;
          }
          parent.remove(x);
        }
        new T.GLTFExporter().parse(root, (res: ArrayBuffer) => {
          const u = new Uint8Array(res);
          let s = "";
          for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
          resolve({ glb: btoa(s), report });
        }, (e: unknown) => reject(e), { binary: true, animations: clips, onlyVisible: false });
      } catch (e) { reject(e); }
    }, (e: unknown) => reject(e));
  });
}

/* eslint-enable @typescript-eslint/no-explicit-any */

export async function threeBundle(): Promise<string> {
  const lib = TOOL_LIBS.three;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fbx-to-glb-"));
  try {
    const tgz = execFileSync("npm", ["pack", "--silent", `${lib.npm}@${lib.version}`], { cwd: tmp, encoding: "utf8" }).trim().split("\n").at(-1)!;
    execFileSync("tar", ["-xzf", tgz, "-C", tmp], { cwd: tmp });
    const entry = `import * as THREE from "./package/build/three.module.js";
import { FBXLoader } from "./package/examples/jsm/loaders/FBXLoader.js";
import { GLTFLoader } from "./package/examples/jsm/loaders/GLTFLoader.js";
import { GLTFExporter } from "./package/examples/jsm/exporters/GLTFExporter.js";
window.T = Object.assign({}, THREE, { FBXLoader, GLTFLoader, GLTFExporter });`;
    const out = await build({
      stdin: { contents: entry, resolveDir: tmp }, bundle: true, format: "iife", write: false, target: "es2020", logLevel: "error",
      plugins: [{ name: "three", setup(b) { b.onResolve({ filter: /^three$/ }, () => ({ path: path.join(tmp, "package/build/three.module.js") })); } }],
    });
    return out.outputFiles[0].text;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function chromiumPath(): string {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = path.join(os.homedir(), "Library/Caches/ms-playwright");
  for (const d of fs.existsSync(base) ? fs.readdirSync(base).filter((x) => x.startsWith("chromium_headless_shell-")).sort().reverse() : []) {
    for (const sub of fs.readdirSync(path.join(base, d))) {
      const p = path.join(base, d, sub, "chrome-headless-shell");
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error("Chromium が見つかりません（CHROMIUM_PATH に chrome-headless-shell の場所を入れてください）");
}

// テストから引数の読み方だけを使えるように、トップレベルの await を使わない
async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  const body = fs.readFileSync(a.body);
  const why = glbProblem(body);
  if (why) throw new Error(`体の GLB が読めません: ${why}`);
  const fbx = a.clips.map((c) => {
    const b = fs.readFileSync(c.file);
    if (!b.subarray(0, 18).toString("latin1").startsWith("Kaydara FBX Binary") && !b.subarray(0, 200).toString("latin1").includes("FBXHeaderExtension")) throw new Error(`${c.file} は FBX ではありません`);
    return { name: c.name, b64: b.toString("base64") };
  });
  // 出す先が、読む体・動きのファイルと同じなら止める（上書きして元を失わないように。リンクでつながったものも同じとみなす。PR の手元のレビューの指摘）
  const real = (f: string) => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
  const same = (x: string, y: string) => {
    if (real(x) === real(y)) return true;
    try { const s1 = fs.statSync(x), s2 = fs.statSync(y); return s1.dev === s2.dev && s1.ino === s2.ino; } catch { return false; }
  };
  for (const f of [a.body, ...a.clips.map((c) => c.file)]) if (same(a.out, f)) throw new Error(`出す先（${a.out}）が、読むファイル（${f}）と同じです。別の名前にしてください`);
  const js = await threeBundle();
  const browser = await chromium.launch({ executablePath: chromiumPath() });
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><title>fbx-to-glb</title>");
    // tsx が関数に付ける名前の補助（__name）を、ページの中でも使えるようにする
    await page.addScriptTag({ content: "window.__name=function(f){return f};" });
    await page.addScriptTag({ content: js });
    await page.addScriptTag({ content: `window.sampleTimes=${sampleTimes.toString()};` });
    const res = await page.evaluate(inPage, { body: body.toString("base64"), fbx, inPlace: a.inPlace, fps: a.fps });
    const out = Buffer.from(res.glb, "base64");
    const bad = glbProblem(out);
    if (bad) throw new Error(`書き出した GLB が読めません: ${bad}`);
    fs.writeFileSync(a.out, out);
    for (const r of res.report) console.log(`${r.name}: ${r.seconds}秒・骨${r.matched}本${r.missing.length ? `（体にあって動きにない骨: ${r.missing.join(", ")}）` : ""}`);
    console.log(`${a.out}: ${(out.length / 1024).toFixed(0)}KB`);
  } finally {
    await browser.close();
  }
}
if (process.argv[1] && /fbx-to-glb\.mts$/.test(process.argv[1])) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
