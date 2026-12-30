import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { db } from "../src/lib/db";
import { devRequestText } from "../src/lib/loop";
import { addToolAsset, audioProblem, panelAssets, saveToolAsset, sniffAsset, toolFiles } from "../src/lib/toolAssets";
import { toolFilesOf } from "../lp-site/src/lp/content";
import { wrapToolHtml } from "../lp-site/src/lp/toolHtml";
import { parseArgs, sampleTimes } from "../scripts/fbxToGlbArgs";

// 人の動きを録った動きと、録音した音を素材に入れる（12/30。#130 で、コードで回した動きが不自然・コードで作った音が鐘のようだった。docs/design-tool-assets-motion-sound.md）

const MP3_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/clash-0123456789.mp3";
const OGG_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/spark-0123456789.ogg";
const MOVES_URL = "https://abc.supabase.co/storage/v1/object/public/lp-images/tool-assets/p1/moves-0123456789.glb";
const addProject = () => Number(db().prepare(
  "INSERT INTO projects (title, target, problem, solution, hypothesis, ai_reason, stage, model_id, kind, deep, aim) VALUES ('剣', 't', 'p', 's', 'h', 'r', 'lp', 'claude', 'tool', 1, 'spread')",
).run().lastInsertRowid);

// MPEG-1 レイヤー III・128kbps・44.1kHz の区切りの頭（FF FB 90 00）を並べた、形だけの MP3
const mp3 = (id3 = false) => {
  const frame = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);
  const body = Buffer.concat([frame, frame, frame]);
  return id3 ? Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 20]), Buffer.alloc(20), body]) : body;
};
const wav = (format = 1, withData = true) => {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "latin1"); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(format, 8); fmt.writeUInt16LE(1, 10); fmt.writeUInt32LE(44100, 12); fmt.writeUInt32LE(88200, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22);
  const data = Buffer.concat([Buffer.from("data", "latin1"), Buffer.from([64, 0, 0, 0]), Buffer.alloc(64)]);
  // data がないときも、短すぎで断られないように、別の区切り（LIST）で長さを足す
  const list = Buffer.concat([Buffer.from("LIST", "latin1"), Buffer.from([64, 0, 0, 0]), Buffer.alloc(64)]);
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmt, withData ? data : list]);
  const head = Buffer.alloc(8); head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};
// 最初のページ（見出し27バイト・区切りの表1つ）に、見出しの包みを1つ入れた Ogg
// 拡張形式（0xfffe）の WAV。sub は SubFormat の形式の番号
const wavExt = (sub: number) => {
  const fmt = Buffer.alloc(48);
  fmt.write("fmt ", 0, "latin1"); fmt.writeUInt32LE(40, 4); fmt.writeUInt16LE(0xfffe, 8); fmt.writeUInt16LE(2, 10); fmt.writeUInt32LE(48000, 12); fmt.writeUInt32LE(192000, 16); fmt.writeUInt16LE(4, 20); fmt.writeUInt16LE(16, 22); fmt.writeUInt16LE(22, 24);
  fmt.writeUInt16LE(sub, 32); Buffer.from([0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]).copy(fmt, 34);
  const data = Buffer.concat([Buffer.from("data", "latin1"), Buffer.from([64, 0, 0, 0]), Buffer.alloc(64)]);
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmt, data]);
  const head = Buffer.alloc(8); head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};
const ogg = (codec = "\u0001vorbis", size = 30) => {
  const head = Buffer.alloc(28); head.write("OggS", 0, "latin1"); head[26] = 1; head[27] = size;
  const pk = Buffer.concat([Buffer.from(codec, "latin1"), Buffer.alloc(Math.max(0, size - codec.length))]);
  return Buffer.concat([head, pk, Buffer.alloc(40)]);
};

test("音の形: MP3・Ogg・WAV を先頭で見分け、読めない中身は理由を返す", () => {
  assert.equal(sniffAsset(mp3()), "audio/mpeg");
  assert.equal(sniffAsset(mp3(true)), "audio/mpeg");
  assert.equal(sniffAsset(wav()), "audio/wav");
  assert.equal(sniffAsset(ogg()), "audio/ogg");
  // JPEG（FF D8）や WebP（RIFF…WEBP）を音と間違えない
  assert.equal(sniffAsset(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), "image/jpeg");
  assert.equal(sniffAsset(Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP", "latin1"), Buffer.alloc(8)])), "image/webp");
  assert.equal(audioProblem(mp3(), "audio/mpeg"), null);
  assert.equal(audioProblem(mp3(true), "audio/mpeg"), null);
  assert.match(audioProblem(Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(100)]), "audio/mpeg")!, /フレーム/);
  // 最初の区切り（128kbps・44.1kHz なら 417 バイト）が途中で切れている
  assert.match(audioProblem(mp3().subarray(0, 300), "audio/mpeg")!, /途中で切れて/);
  assert.equal(audioProblem(mp3().subarray(0, 417), "audio/mpeg"), null);
  assert.equal(audioProblem(wav(), "audio/wav"), null);
  assert.equal(audioProblem(wav(3), "audio/wav"), null);
  assert.match(audioProblem(wav(85), "audio/wav")!, /PCM/);
  assert.equal(audioProblem(wavExt(1), "audio/wav"), null);
  assert.equal(audioProblem(wavExt(3), "audio/wav"), null);
  assert.match(audioProblem(wavExt(85), "audio/wav")!, /PCM/);
  assert.match(audioProblem(wav(1, false), "audio/wav")!, /data/);
  // data の中身が空・途中で切れている
  const empty = wav(); empty.writeUInt32LE(0, empty.length - 68);
  assert.match(audioProblem(empty, "audio/wav")!, /空です/);
  assert.match(audioProblem(wav().subarray(0, wav().length - 10), "audio/wav")!, /途中で切れて/);
  assert.equal(audioProblem(ogg(), "audio/ogg"), null);
  assert.equal(audioProblem(ogg("OpusHead"), "audio/ogg"), null);
  assert.match(audioProblem(ogg("theora"), "audio/ogg")!, /Vorbis・Opus/);
  // 見出しの包みが短い・途中で切れている
  assert.match(audioProblem(ogg("\u0001vorbis", 10), "audio/ogg")!, /Vorbis・Opus/);
  assert.match(audioProblem(ogg("\u0001vorbis", 200).subarray(0, 100), "audio/ogg")!, /途中で切れて/);
  // 先頭付近に文字があるだけでは通さない（包みの外）
  assert.match(audioProblem(Buffer.concat([Buffer.from("OggS\0", "latin1"), Buffer.alloc(21), Buffer.from([1, 4]), Buffer.from("abcd"), Buffer.from("OpusHead"), Buffer.alloc(60)]), "audio/ogg")!, /Vorbis・Opus/);
  assert.match(audioProblem(Buffer.from("OggS"), "audio/ogg")!, /短すぎ/);
});

test("音を入れる: 素材だけ・入手先と権利が必須。3Dモデルと同じくファイルとしてツールに渡し、読み方を依頼文に書く", async () => {
  const id = addProject();
  await assert.rejects(addToolAsset(id, "clash", mp3().toString("base64"), { kind: "ref", credit: "自作" }), /素材として入れてください/);
  await assert.rejects(addToolAsset(id, "clash", mp3().toString("base64")), /入手先と権利を書いてください/);
  await assert.rejects(addToolAsset(id, "clash", wav(85).toString("base64"), { credit: "自作" }), /PCM/);
  // テストでは公開の置き場がないので、置く所で止まる（ここまでの確かめは通っている）
  await assert.rejects(addToolAsset(id, "clash", mp3().toString("base64"), { credit: "作者名・CC0" }), /Supabase の設定がない/);
  saveToolAsset(id, "clash", MP3_URL, "audio/mpeg", 1200, { kind: "asset", credit: "作者名・CC0" });
  saveToolAsset(id, "moves", MOVES_URL, "model/gltf-binary", 300_000, { kind: "asset", credit: "Mixamo" });
  assert.deepEqual(toolFiles(id), { clash: MP3_URL, moves: MOVES_URL });
  assert.deepEqual(panelAssets(id).map((a) => [a.name, a.file3d]), [["clash", true], ["moves", true]]);
  const t = devRequestText(id, "## 一言で\n剣", null, true);
  assert.match(t, /- clash: audio\/mpeg.* → await window\.labAssets\.file\("clash"\) を AudioContext の decodeAudioData で読み/);
  assert.match(t, /- moves: model\/gltf-binary.*AnimationMixer/);
  assert.match(t, /録音した音（\.mp3・\.ogg・\.wav）があれば、コードで作る音より先に使う/);
});

test("公開する中身と枠: 音のファイルの URL も files に入り、その URL だけを読める", () => {
  assert.deepEqual(toolFilesOf({ clash: MP3_URL, spark: OGG_URL }), { clash: MP3_URL, spark: OGG_URL });
  assert.equal(toolFilesOf({ clash: MP3_URL.replace(/\.mp3$/, ".flac") }), undefined);
  const h = wrapToolHtml("<p>t</p>", { files: { clash: MP3_URL } });
  assert.match(h, new RegExp(`connect-src blob: data: ${MP3_URL.replace(/[./]/g, "\\$&")}"`));
});

test("動きの変換の引数: 体・出す先・名前付きの FBX が要り、名前の形と重なりを確かめる", () => {
  assert.deepEqual(parseArgs(["--body", "b.glb", "--out", "m.glb", "--in-place", "slash=a.fbx", "guard=b.fbx"]), { body: "b.glb", out: "m.glb", inPlace: true, fps: 30, clips: [{ name: "slash", file: "a.fbx" }, { name: "guard", file: "b.fbx" }] });
  assert.equal(parseArgs(["--body", "b", "--out", "o", "--fps", "24", "a=x.fbx"]).fps, 24);
  assert.throws(() => parseArgs(["--body", "b", "--out", "o"]), /使い方/);
  assert.throws(() => parseArgs(["--body", "b", "--out", "o", "Slash=a.fbx"]), /英小文字/);
  assert.throws(() => parseArgs(["--body", "b", "--out", "o", "a=x.fbx", "a=y.fbx"]), /同じ名前/);
  assert.throws(() => parseArgs(["--body", "b", "--out", "o", "--fps", "5", "a=x.fbx"]), /fps/);
  assert.throws(() => parseArgs(["--body", "b", "--out", "o", "x.fbx"]), /分からない引数/);
});

test("動きを写し取る時刻: 終わりの時刻で終わり、32ビットの小数にしても必ず増える", () => {
  for (const [d, fps] of [[0.1, 30], [6.583333, 30], [1, 30], [0.05, 30], [2.5, 24], [0, 30]] as const) {
    const t = sampleTimes(d, fps);
    const f = Float32Array.from(t);
    assert.equal(f[0], 0);
    assert.equal(f[f.length - 1], Math.fround(d), `${d}`);
    for (let i = 1; i < f.length; i++) assert.ok(f[i] > f[i - 1], `${d}@${fps}: ${f[i - 1]} → ${f[i]}`);
  }
  assert.equal(sampleTimes(1, 30).length, 31);
  assert.deepEqual(sampleTimes(0, 30), [0]);
});
