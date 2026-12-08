// ツールで使ってよいライブラリを、決まった版で npm から取り、lp-site/src/lp/libs/<名前>.ts に置く（toolLibs.ts の TOOL_LIBS）
// 使い方: npx tsx scripts/vendor-tool-libs.mts
// - CommonJS の版しかないもの（three.js）は、TOOL_LIBS の wrap: "cjs" で、関数で包んで window.<global> に置く
// - CommonJS の版が Node 専用のもの（cannon-es。require('perf_hooks') がある）は、ブラウザ向けの ES モジュールの版を、wrap: "esm" で同じように包む
// - 取るのは TOOL_LIBS に書いた版・ファイルだけ。置いたあと、中身の sha256 を出すので、TOOL_LIBS の sha256 と同じかを見る（テストでも確かめる）
// - 版を上げるときは、TOOL_LIBS の version を変えてから動かし、出た sha256 を TOOL_LIBS に書き、差分（ライセンスの欄も）を読んでから入れる
// - 中身は esbuild で1行に縮める（枠の中のエラーの行の番号は、ツールの HTML の行と合わせているので、前に埋め込むライブラリで行を増やさない。toolHtml.ts）
//   先頭に、名前・版と、ライセンスの全文（著作権の表示と許諾文。改行は空白にまとめる）と、中に含まれる別の作者の表示（TOOL_LIBS の notices）を
//   1行のコメントで付ける（配る写しに許諾文を残すため。PR #276 の ai-review の指摘）。全文は libs/<名前>.ts の先頭のコメントにも残す
import { execFileSync } from "node:child_process";
import { transformSync } from "esbuild";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_LIBS } from "../lp-site/src/lp/toolLibs";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "lp-site/src/lp/libs");
fs.mkdirSync(outDir, { recursive: true });

for (const [name, lib] of Object.entries(TOOL_LIBS)) {
  // 取ってきたものは、空の作業用のフォルダに置いて開く（中のスクリプトは動かさない）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tool-lib-"));
  try {
    const tgz = execFileSync("npm", ["pack", "--silent", `${lib.npm}@${lib.version}`], { cwd: tmp, encoding: "utf8" }).trim().split("\n").at(-1)!;
    execFileSync("tar", ["-xzf", tgz, "-C", tmp], { cwd: tmp });
    // CommonJS の版（exports.名前 = …）は、関数で包んで window.<global> に置く（wrap: "cjs"。three.js は npm の版に UMD がもうないため）
    // 包むのは esbuild の format: "iife" に任せる（縮める道具が足す補助の変数も関数の中に入り、ツールと同じ場所に出さない。中の名前も短くできる。
    // 元の strict モードは、関数の始めの "use strict" で保つ。PR #296 のレビューで見つけた）
    const cjs = "wrap" in lib && lib.wrap === "cjs";
    const esm = "wrap" in lib && lib.wrap === "esm";
    const file = fs.readFileSync(path.join(tmp, "package", lib.file), "utf8");
    const raw = cjs ? `"use strict";var exports={};\n${file}\n;window[${JSON.stringify(lib.global)}]=exports;`
      // ES モジュールの版は、いったん CommonJS の形（module.exports = …）に直してから包む。大域の var にしない（ツールの const CANNON = window.CANNON が、二重の宣言で止まらないように）
      : esm ? `"use strict";var module={exports:{}};\n${transformSync(file, { format: "cjs", target: "es2017" }).code}\n;window[${JSON.stringify(lib.global)}]=module.exports;`
      : file;
    const license = fs.readFileSync(path.join(tmp, "package", "LICENSE"), "utf8").trim();
    const oneLine = (s: string) => s.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim();
    const notices: readonly string[] = "notices" in lib ? lib.notices : [];
    const min = transformSync(raw, { minify: true, legalComments: "none", target: "es2017", charset: "utf8", supported: { "template-literal": false }, ...(cjs || esm ? { format: "iife" as const } : {}) }).code.replace(/\n$/, "");
    const src = `/*! ${lib.npm} ${lib.version} | ${oneLine(license)}${notices.map((n) => ` | ${oneLine(n)}`).join("")} */${min}`;
    if ([...src].some((c) => [10, 13, 0x2028, 0x2029].includes(c.charCodeAt(0)))) throw new Error(`${name}: 1行に縮められなかった（改行が残った）`);
    const sha = crypto.createHash("sha256").update(src).digest("hex");
    const body = [
      `// ${lib.npm} ${lib.version}（${lib.file}）。scripts/vendor-tool-libs.mts が npm から取って置いたもの。手で書き換えない`,
      "// ライセンス:",
      ...license.split("\n").map((l) => `// ${l}`.trimEnd()),
      `const src = ${JSON.stringify(src)};`,
      "export default src;",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(outDir, `${name}.ts`), body);
    console.log(`${name}: ${lib.npm}@${lib.version} ${src.length.toLocaleString("en-US")}文字 sha256=${sha}${sha === lib.sha256 ? "（TOOL_LIBS と同じ）" : "（TOOL_LIBS と違う）"}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
