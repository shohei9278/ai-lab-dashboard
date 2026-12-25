// 手元で確かめるスクリプト（play-check・tool-preview）の、画像（素材）の指定を読む
// --image 名前=ファイル を、公開と同じ window.labAssets.images の形（名前 → URL）にする。手元では画像そのもの（data: の URL）を渡す
// --file 名前=ファイル（3Dモデル .glb・HDR の景色 .hdr）を、window.labAssets.file(名前) で読める形にする（12/25。docs/design-tool-assets-3.md）
import fs from "node:fs";
import { glbProblem, hdrProblem, sniffAsset, sniffImage } from "../src/lib/toolAssets";
import { TOOL_FILES_MAX, TOOL_FILE_BYTES_MAX, TOOL_IMAGES_MAX, TOOL_IMAGE_BYTES_MAX, TOOL_IMAGE_NAME, type ToolFiles, type ToolImages } from "../lp-site/src/lp/content";

export function parseArgs(argv: string[]): { positional: string[]; images: ToolImages | undefined; files: ToolFiles | undefined } {
  const positional: string[] = [];
  const images: ToolImages = {};
  const files: ToolFiles = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") {
      const spec = argv[++i] ?? "";
      const eq = spec.indexOf("=");
      const name = spec.slice(0, eq), file = spec.slice(eq + 1);
      if (eq < 1 || !TOOL_IMAGE_NAME.test(name)) throw new Error(`--file は「名前=ファイル」の形で、名前は英小文字で始まる英小文字・数字・_ の24文字まで: ${spec}`);
      const bytes = fs.readFileSync(file);
      if (bytes.length > TOOL_FILE_BYTES_MAX) throw new Error(`${file} が大きすぎます（${TOOL_FILE_BYTES_MAX / 1024 / 1024}MB まで。本番でも入れられません）`);
      const type = sniffAsset(bytes);
      if (type !== "model/gltf-binary" && type !== "image/vnd.radiance") throw new Error(`${file} は 3Dモデル（.glb）・HDR（.hdr）ではありません`);
      const why = type === "model/gltf-binary" ? glbProblem(bytes) : hdrProblem(bytes);
      if (why) throw new Error(`${file}: ${why}`);
      files[name] = `data:application/octet-stream;base64,${bytes.toString("base64")}`;
      continue;
    }
    if (argv[i] !== "--image") { positional.push(argv[i]); continue; }
    const spec = argv[++i] ?? "";
    const eq = spec.indexOf("=");
    const name = spec.slice(0, eq), file = spec.slice(eq + 1);
    if (eq < 1 || !TOOL_IMAGE_NAME.test(name)) throw new Error(`--image は「名前=ファイル」の形で、名前は英小文字で始まる英小文字・数字・_ の24文字まで: ${spec}`);
    const bytes = fs.readFileSync(file);
    if (bytes.length > TOOL_IMAGE_BYTES_MAX) throw new Error(`${file} が大きすぎます（${TOOL_IMAGE_BYTES_MAX / 1024 / 1024}MB まで。本番でも入れられません）`);
    const type = sniffImage(bytes);
    if (!type) throw new Error(`${file} は PNG・JPEG・WebP ではありません`);
    images[name] = `data:${type};base64,${bytes.toString("base64")}`;
  }
  if (Object.keys(images).length > TOOL_IMAGES_MAX) throw new Error(`画像は${TOOL_IMAGES_MAX}枚までです`);
  if (Object.keys(files).length > TOOL_FILES_MAX) throw new Error(`3Dモデル・HDR は${TOOL_FILES_MAX}つまでです`);
  return { positional, images: Object.keys(images).length ? images : undefined, files: Object.keys(files).length ? files : undefined };
}
