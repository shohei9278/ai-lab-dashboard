import OpenAI, { toFile } from "openai";
import { db, getSettings, monthSpendUsd } from "./db";
import { gemini } from "./gemini";
import { MODELS, imageModelFor, pickModel, type ImageModel } from "./illustration";
import { getProject, logEvent } from "./loop";
import { publishingConfigured } from "./publish";
import { AssetGuardError, addToolAsset, assetVersionId, toolAssetBody, toolAssets } from "./toolAssets";
import { spawn } from "node:child_process";
import { wellFormed } from "./wellFormed";
import { fetchStock, parseStock, stockLabel, stockOf, stockText, type StockCache, type StockWant } from "./stockAssets";
import { MODEL3D_PER_RUN, MODEL3D_PROMPT_MAX, MODEL3D_WAIT_MS, model3dOf, model3dText, parseModel3d, stepModel3d, type Model3dJob } from "./model3dAssets";
import { TOOL_ASSET_KIND_LABEL, TOOL_ASSET_NOTE_MAX, TOOL_IMAGE_NAME, type ToolAssetKind } from "../../lp-site/src/lp/content";
import { TRIPO_MOTIONS } from "./tripoMotions";
import { askMixamo, copyFromShelf, motionOf, motionRoute, motionText, parseMotion, type MotionWant } from "./assetShelf";

// 作る側が要る画像を書き、ダッシュボードが画像AIで作る（段2。12/24 に運営者が決めた。docs/design-tool-assets-2.md）
// - 設計書（API の AI もルーティンも）が「要る画像」を書くと、開発待ちができたときに頼まれた画像として残る。ツールのルーティンには、作り終えてから頼む
// - ツールのルーティンも、作る途中で足りないと分かったら頼める（1つの開発待ちで WANT_ROUTINE_MAX 枚まで）
// - 運営者は、画像AIで作った画像を、ひとこと添えて作り直させられる（その画像を元にして作る）
// - 作った画像は、素材・見本としてそのまま入る（公開は、今までどおり公開の承認で決める）
// - 費用: 1枚 約0.17ドル（gpt-image-2）。設定の「1つの案件の上限」「1日の上限」と、月の予算・緊急停止で止まる

export const WANT_DESIGN_MAX = 12;
export const WANT_ROUTINE_MAX = 8;
const PROMPT_MAX = 1500;
const HINT_MAX = 200;
export type WantSize = "square" | "portrait" | "landscape";
const SIZES: Record<WantSize, { openai: "1024x1024" | "1024x1536" | "1536x1024"; gemini: string; label: string }> = {
  square: { openai: "1024x1024", gemini: "1:1", label: "正方形" },
  portrait: { openai: "1024x1536", gemini: "2:3", label: "縦長" },
  landscape: { openai: "1536x1024", gemini: "3:2", label: "横長" },
};
// stock: 画像AIで作らず、Poly Haven（CC0）から取るもの（stockAssets.ts。12/25）。そのときの prompt は、画面と経過に出す1行
// model3d: 画像でなく、Tripo で物の3Dモデル（.glb）を作るもの（model3dAssets.ts。12/26）。prompt は Tripo への文
// shelf: 案件をまたいで使える棚から写すもの（棚の名前。assetShelf.ts。1/2）。prompt は画面と経過に出す1行
// motion: 人の動き（当てる体と、合う Tripo の用意された動き。assetShelf.ts。1/2）。prompt は動きの説明（英語。Mixamo で探す言葉にもなる）
export type WantImage = { name: string; kind: ToolAssetKind; use: string | null; size: WantSize; transparent: boolean; prompt: string; base: string | null; stock?: StockWant | null; model3d?: Model3dJob | null; shelf?: string | null; motion?: MotionWant | null };

// 設計書に書かせる「要る画像」の決まり（devDesignPrompt の出力の形に足す。じっくり案件のツールだけ）
export const WANT_IMAGES_RULE = `
images（要る画像。なければ空の配列）: 写真のような質感・キャラクター・入れる物の絵など、コードで描くと見劣りするものに、画像AIで作る画像を頼める（${WANT_DESIGN_MAX}枚まで。1枚 約25円かかるので、売りの瞬間と画面の見た目に効くものだけ）。ダッシュボードが作ってからツールを作る側に渡す
- name: 英小文字で始まる英小文字・数字・_ の24文字まで（ツールでは window.labAssets.images.name で読む。下の「人が用意したもの」に同じ名前があれば、それを作り直す）
- kind: "asset"（ツールの中で使う素材。公開する）か "ref"（見た目の目標にする見本。公開しない・画面に貼らない）
- use: 使い道を1行（例: 背景にそのまま使う・おじいちゃんの手の驚いた形）
- size: "square" / "portrait"（縦長 2:3）/ "landscape"（横長 3:2）
- transparent: 背景を透明にするか（重ねて動かす部品・キャラクターは true）
- prompt: 画像AIへの指示（英語。1枚に1つの主役。構図・目線・光・質感・画風をはっきり書く。画像どうしで光と画風をそろえる）
- base: 元にする画像の name（表情違い・同じ物の別の状態など、そろえたいとき。同じ設計書で先に書いた画像か、人が用意した画像。自分と同じ name を書くと、今ある画像を元にした作り直し。なければ空の文字）
切り絵の人形にするとき（作り方を切り絵の人形にしたとき）:
- まず全身の絵を1枚頼む（transparent: true。手足を体から少し離したポーズ。name は 人物（例: grandpa））
- それを base にして、部品ごとの絵を transparent: true で頼む（name は 人物_部品。例: grandpa_head・grandpa_body・grandpa_arm_l・grandpa_arm_r・grandpa_leg_l・grandpa_leg_r・grandpa_hand_r）。prompt には「同じ人物・同じ絵柄の、その部品だけ」と書き、つなぎ目の側を少し長めに描かせる（重ねたとき継ぎ目が隠れる）
- use に、部品の名前と、つなぎ目（首・肩・肘・腰・膝）が絵のどの辺にあるかを書く
- 表情や持ち物を差し替えるなら、それも部品として頼む（例: grandpa_face_surprised）。背景は写真のような1枚絵（transparent: false）にすると、絵柄の人物が映える
本物の景色（HDR）と、壁・床・地面・木・石・布などの写真の質感は、画像AIで作らず、Poly Haven（CC0・無料）から取れる。立体（three）の作品の写真らしさに効く。費用はかからず、画像AIの枚数の上限にも数えない（1つの設計書で頼める数には数える）
- 書き方: prompt・size・transparent・base の代わりに stock: "polyhaven"・type・query を書く。kind は "asset"
- type: "hdri"（景色。three の環境光と背景に使う。1k の .hdr。ツールでは window.labAssets.file("name") で中身を読む）か "texture"（質感の写真。1k の JPEG。window.labAssets.images.name で読む）
- map（texture のときだけ。1枚に1つ）: "diff"（色）/ "nor_gl"（凹凸。three 向き）/ "rough"（ざらつき）/ "ao"（くぼみの陰）/ "arm"（陰・ざらつき・金属を1枚に）/ "disp"（高さ）。同じ質感の地図は、name を変えて同じ query で頼む
- query: Poly Haven の素材の名前（例: brown_photostudio_02）か、英語の探す言葉（例: "night city"・"red brick wall"）
例: {"name":"sky","kind":"asset","use":"夜の街の環境光と背景","stock":"polyhaven","type":"hdri","query":"night city"} / {"name":"wall_nor","kind":"asset","use":"れんがの壁の凹凸","stock":"polyhaven","type":"texture","map":"nor_gl","query":"red brick wall"}
物の3Dモデル（立体（three）の作品で、画面の主役になる物・本物らしさが要る物。例: 積む具材・手に持つ道具・磨く石）は、Tripo（有料。1体 約78円）で作れる。コードで組んだ形より、ずっと本物らしくなる。背景・床・小物・たくさん並ぶ同じ形は、今までどおりコードで組むか画像で済ませる
- 書き方: size・transparent・base の代わりに model3d: true と size_cm（実物のだいたいの大きさ。いちばん長い辺の cm）を書く。kind は "asset"
- prompt: 英語で、その物1つだけを書く（形・素材・色・質感・状態。例: "thick grilled beef burger patty with char marks"）。動物（四足など）は頼まない
- 1つの物を1つのモデルにする（同じ物を何個も並べるときも、頼むのは1体で、ツールの中で複製する）
- ツールでは await window.labAssets.file("name") を THREE_ADDONS.GLTFLoader の parse で読む。大きさと向き（Tripo の出す向きは +X が前）は、読み込んだあとにツールの中でそろえる（Box3 で測って、決めた大きさに縮める・中心を合わせる）
- 作れなかった・読めなかったときの代わり（コードで組んだ簡単な形）を必ず用意する
例: {"name":"patty","kind":"asset","use":"主役の具材。焼き目のあるパティ","model3d":true,"size_cm":10,"prompt":"thick grilled beef burger patty with char marks, juicy, realistic"}
人（人型）の3Dモデルは、rig: true を足すと、骨（二足・65本。名前は Mixamo と同じ形）の入った体で作れる（1体 約115円。生成のあと骨入れを通す）。コードで筒や箱をつないだ人形より、ずっと人らしい形になる（#130 で、コードで組んだ剣士がロボットのように見えた）。動く人・戦う相手・踊る人など、人の形と動きが見せ場になる作品で使う
- 頼むのは体1つ。T ポーズ（両腕を横にまっすぐ伸ばす）の全身1人で、手に何も持たせない（決まりの文はダッシュボードが足す）。prompt には見た目（服・髪・体つき）だけを書く。武器・帽子・鎧などの持ち物は、別の3Dモデル（rig なし）かコードで作り、ツールの中で骨に付ける
- 相手を何人も出すときも、体は1つで足りることが多い。持ち物・服の色・大きさ・動きで別の相手に見せる
- 素材に、人の動きを録った動きの GLB（体と同じ骨の名前。運営者が Mixamo などから入れる）があれば、それを再生するのがいちばん自然に動く（読み方は素材の一覧の説明を見る）。動きの GLB がない動き・つなぎは、ツールのコードで骨を回して作る。読み込んだ体の中から、名前で骨を探す（gltf.scene.traverse で isBone のもの。GLTFLoader は名前の「:」を消すので、mixamorig:Hips は mixamorigHips になる）。主な骨: mixamorigHips・Spine・Spine1・Spine2・Neck・Head・LeftShoulder/RightShoulder・LeftArm/RightArm・LeftForeArm/RightForeArm・LeftHand/RightHand・LeftUpLeg/RightUpLeg・LeftLeg/RightLeg・LeftFoot/RightFoot（どれも mixamorig を前に付ける。指の骨もある）。回すときは、読み込んだときの向き（quaternion）を控え、そこに回転を掛けて決める（関節ごとに少しずつ遅らせると自然に動く）
- 持ち物は、手の骨の子にする（mixamorigRightHand.add(刀)）。同じ体を何体も同時に出すときは、同じ中身を GLTFLoader の parse でもう一度読んで別々に作る（SkeletonUtils は使えない）
例: {"name":"swordsman","kind":"asset","use":"相手の剣士の体（骨入り）。刀と笠は別に付ける","model3d":true,"rig":true,"size_cm":175,"prompt":"Japanese samurai swordsman in a kimono with wide hanging sleeves and wide pleated hakama trousers, hair tied in a topknot, lean athletic build"}
案件をまたいで使える素材の棚（下に一覧を出す）にあるもの（骨入りの人型・人の動き・HDR の景色・音）は、作らずに写せる（費用なし。画像AIや Tripo の上限にも数えない）。同じ物が棚にあれば、新しく頼まずに棚から写す
- 書き方: prompt・size・transparent・base の代わりに shelf: "棚の名前" を書く。kind は "asset"。name は、この作品で読む名前（棚の名前と同じでよい）
- 読み方は、同じ種類の素材と同じ（3Dモデル・HDR・音は await window.labAssets.file("name")）
例: {"name":"mannequin","kind":"asset","use":"転ぶ人の体（骨入り）","shelf":"mannequin_wood"}
人の動き（骨入りの人型に当てる、歩く・よろける・倒れる などの動き）は、棚にあれば shelf で写す。なければ motion: true で頼む
- 書き方: prompt・size・transparent・base の代わりに motion: true・body（当てる体の name。この作品の骨入りの人型）・tripo を書く。kind は "asset"
- tripo: Tripo の用意された動き（${TRIPO_MOTIONS.join(" / ")}）のうち、欲しい動きに合うものがあれば、その名前。合うものがなければ書かない
- prompt: どんな動きかを英語で短く（例: "stumble backward and fall on the back"。Mixamo で探す言葉にもなる）
- tripo が合えば、ダッシュボードが Tripo で作る（1本 約16円。体の骨入れから7日以内だけ）。合わない・7日を過ぎた体は、運営者に Mixamo から探して入れるよう頼む（すぐには入らないので、その動きはツールのコードで骨を回して作っておく）
- できた動きは、体と同じ骨の名前の動きの GLB（形なし）。await window.labAssets.file("name") を GLTFLoader の parse で読み、gltf.animations を new THREE.AnimationMixer(体の scene) で再生する
例: {"name":"fall_back","kind":"asset","use":"後ろに倒れる","motion":true,"body":"mannequin","tripo":"fall","prompt":"stumble backward and fall on the back"}
実在の人物・既存の作品のキャラクター・ロゴ・商品名は描かせない。画像の中に文字を入れさせない`;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");

// 「要る画像」を読む。形の合わないものは外す（設計書そのものは断らない）。名前の重なり・上限を超えた分も外す
export function parseWantImages(v: unknown, max = WANT_DESIGN_MAX): WantImage[] {
  if (!Array.isArray(v)) return [];
  const out: WantImage[] = [];
  for (const x of v) {
    if (out.length >= max) break;
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    // 名前と元にする画像の名前は、切り詰めずに決まりを確かめる（長すぎる名前を切って、別の画像を指さないように。PR #534 の ai-review の指摘）
    const name = str(o.name, 100);
    // 棚から写すもの: 素材だけ。ほかの作り方とは一緒に使わない
    if (o.shelf !== undefined) {
      const shelf = str(o.shelf, 100);
      if (!TOOL_IMAGE_NAME.test(shelf) || o.model3d !== undefined || o.stock !== undefined || o.motion !== undefined || !TOOL_IMAGE_NAME.test(name) || out.some((w) => w.name === name) || (o.kind !== undefined && o.kind !== "asset")) continue;
      out.push({ name, kind: "asset", use: str(o.use, TOOL_ASSET_NOTE_MAX) || null, size: "square", transparent: false, prompt: `棚の「${shelf}」を写す`, base: null, shelf });
      continue;
    }
    // 人の動き: 素材だけ。当てる体と、どんな動きか（英語）が要る
    if (o.motion !== undefined) {
      const m = parseMotion(o);
      const prompt = str(o.prompt, MODEL3D_PROMPT_MAX);
      if (!m || !prompt || o.model3d !== undefined || o.stock !== undefined || !TOOL_IMAGE_NAME.test(name) || m.body === name || out.some((w) => w.name === name) || (o.kind !== undefined && o.kind !== "asset")) continue;
      out.push({ name, kind: "asset", use: str(o.use, TOOL_ASSET_NOTE_MAX) || null, size: "square", transparent: false, prompt, base: null, motion: m });
      continue;
    }
    // Tripo で作る3Dモデル: 素材だけ（見本にしない）。元にする画像・透明・Poly Haven とは一緒に使わない
    if (o.model3d !== undefined) {
      const m = parseModel3d(o);
      const prompt = str(o.prompt, MODEL3D_PROMPT_MAX);
      if (!m || !prompt || o.stock !== undefined || !TOOL_IMAGE_NAME.test(name) || out.some((w) => w.name === name) || (o.kind !== undefined && o.kind !== "asset")) continue;
      out.push({ name, kind: "asset", use: str(o.use, TOOL_ASSET_NOTE_MAX) || null, size: "square", transparent: false, prompt, base: null, model3d: m });
      continue;
    }
    // Poly Haven から取るもの: 景色・質感の写真は素材だけ（見本にしない）。元にする画像・透明は使わない
    if (o.stock !== undefined) {
      const stock = parseStock(o);
      if (!stock || !TOOL_IMAGE_NAME.test(name) || out.some((w) => w.name === name) || (o.kind !== undefined && o.kind !== "asset")) continue;
      out.push({ name, kind: "asset", use: str(o.use, TOOL_ASSET_NOTE_MAX) || null, size: "square", transparent: false, prompt: stockLabel(stock), base: null, stock });
      continue;
    }
    const prompt = str(o.prompt, PROMPT_MAX);
    // 種類は asset か ref だけ。ない・ほかの値は外す（見本のつもりの画像を、公開の素材として作らないように。PR #534 の ai-review の指摘）
    if (!TOOL_IMAGE_NAME.test(name) || !prompt || out.some((w) => w.name === name) || (o.kind !== "asset" && o.kind !== "ref")) continue;
    // 元にする画像: 書かない（なし・null・空の文字）か、名前の文字だけ。文字以外の値は外す（元なしで作らない）
    if (o.base !== undefined && o.base !== null && typeof o.base !== "string") continue;
    const base = str(o.base, 100);
    // 名前の決まりに合わないものは外す。同じ名前を書いたときは、今ある画像を元にした作り直しとして受け付ける（作るときに、今の画像を読めなければ作らない）
    if (base && !TOOL_IMAGE_NAME.test(base)) continue;
    out.push({
      name,
      kind: o.kind,
      use: str(o.use, TOOL_ASSET_NOTE_MAX) || null,
      size: o.size === "portrait" || o.size === "landscape" ? o.size : "square",
      transparent: o.transparent === true,
      prompt,
      base: base || null,
    });
  }
  return out;
}

// 頼まれた画像として残す（開発待ちと結び付ける。運営者の作り直しは null）
export function queueWants(projectId: number, approvalId: number | null, wants: WantImage[], source: "design" | "routine" | "redo"): number {
  const ins = db().prepare("INSERT INTO asset_wants (project_id, approval_id, source, name, kind, use, size, transparent, prompt, base, stock, model3d, shelf, motion) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const w of wants) ins.run(projectId, approvalId, source, w.name, w.kind, w.use, w.size, w.transparent ? 1 : 0, w.prompt, w.base, w.stock ? stockText(w.stock) : null, w.model3d ? model3dText(w.model3d.rig ? { sizeCm: w.model3d.sizeCm, rig: true } : { sizeCm: w.model3d.sizeCm }) : null, w.shelf ?? null, w.motion ? motionText(w.motion) : null);
  const by = source === "design" ? "設計書" : source === "routine" ? "ツールを作るルーティン" : "運営者の作り直し";
  const drawn = wants.filter((w) => !w.stock && !w.model3d && !w.shelf && !w.motion);
  const shelves = wants.filter((w) => w.shelf);
  const motions = wants.filter((w) => w.motion);
  const stocks = wants.filter((w) => w.stock);
  const models = wants.filter((w) => w.model3d);
  if (drawn.length) logEvent(projectId, source === "redo" ? "human" : "ai", "asset-want", `画像AIで作る画像を頼みました（${by}）: ${drawn.map((w) => `${w.name}（${TOOL_ASSET_KIND_LABEL[w.kind]}）`).join("・")}`);
  if (stocks.length) logEvent(projectId, "ai", "asset-want", `Poly Haven（CC0）から取る素材を頼みました（${by}）: ${stocks.map((w) => `${w.name}（${stockLabel(w.stock!)}）`).join("・")}`);
  if (models.length) logEvent(projectId, "ai", "asset-want", `Tripo で作る物の3Dモデルを頼みました（${by}）: ${models.map((w) => w.name).join("・")}`);
  if (shelves.length) logEvent(projectId, "ai", "asset-want", `棚から写す素材を頼みました（${by}）: ${shelves.map((w) => `${w.name}（棚の「${w.shelf}」）`).join("・")}`);
  if (motions.length) logEvent(projectId, "ai", "asset-want", `人の動きを頼みました（${by}）: ${motions.map((w) => `${w.name}（体「${w.motion!.body}」${w.motion!.tripo ? `・Tripo の ${w.motion!.tripo}` : "・Tripo に合う動きなし"}）`).join("・")}`);
  return wants.length;
}

// ツールのルーティンが、作る途中で足りない画像を頼む（1つの開発待ちで WANT_ROUTINE_MAX 枚まで）。頼めた画像を返す。1枚も頼めなければ理由を投げる
export class WantClosedError extends Error {}
export function routineWants(projectId: number, approvalId: number, raw: unknown): (WantImage & { id: number })[] {
  return db().transaction(() => routineWantsNow(projectId, approvalId, raw)).immediate();
}
function routineWantsNow(projectId: number, approvalId: number, raw: unknown): (WantImage & { id: number })[] {
  // 本文を読んでいる間に開発待ちが終わっていたら、受け付けない（PR #534 の ai-review の指摘）
  if (!db().prepare("SELECT 1 FROM approvals WHERE id = ? AND project_id = ? AND status = 'pending'").get(approvalId, projectId)) throw new WantClosedError("開発待ちが終わっています");
  const used = (db().prepare("SELECT COUNT(*) AS n FROM asset_wants WHERE approval_id = ? AND source = 'routine'").get(approvalId) as { n: number }).n;
  const left = WANT_ROUTINE_MAX - used;
  if (left <= 0) throw new Error(`この開発待ちで頼める画像は${WANT_ROUTINE_MAX}枚までです（もう頼み終えています）`);
  const wants = parseWantImages(raw, left);
  if (!wants.length) throw new Error("want_images は、name（英小文字で始まる24文字まで）と prompt のある画像か、stock: \"polyhaven\"・type・query（texture は map も）のある素材か、model3d: true と prompt のある3Dモデルか、shelf: \"棚の名前\" か、motion: true・body・prompt のある人の動きの配列で送ってください");
  const from = (db().prepare("SELECT COALESCE(MAX(id), 0) AS m FROM asset_wants").get() as { m: number }).m;
  queueWants(projectId, approvalId, wants, "routine");
  const ids = db().prepare("SELECT id, name FROM asset_wants WHERE approval_id = ? AND id > ? ORDER BY id").all(approvalId, from) as { id: number; name: string }[];
  return wants.map((w) => ({ ...w, id: ids.find((x) => x.name === w.name)?.id ?? 0 }));
}

// 開発待ちの、頼んだ画像の様子（ルーティンが ?file=status で待つ）
// id: 頼んだ番号（同じ名前を前にも頼んでいたとき、今回の分を見分けるため。PR #534 の ai-review の指摘）
// result: できた画像の版の印（?file=assets の id と同じ）。一覧の id と違えば、そのあと差し替わっている
export function approvalWants(approvalId: number): { id: number; name: string; status: string; error: string | null; result: string | null }[] {
  return db().prepare("SELECT id, name, status, error, result FROM asset_wants WHERE approval_id = ? ORDER BY id").all(approvalId) as { id: number; name: string; status: string; error: string | null; result: string | null }[];
}

// 作っている途中で止まった（30分たっても working のまま）ものは、作る前に戻す
const STALE_SQL = "(status = 'waiting' OR (status = 'working' AND claimed_at < datetime('now', '-30 minutes')))";
// その開発待ちに、まだ作り終わっていない画像があるか（ルーティンに頼むのを待つ）
export function wantsWaiting(approvalId: number): boolean {
  return !!db().prepare("SELECT 1 FROM asset_wants WHERE approval_id = ? AND status IN ('waiting', 'working') LIMIT 1").get(approvalId);
}

// 運営者の画面に出す、頼まれた画像の様子（作る前・作っているものは全部、終わったものは新しい順に10件。作っている最中のものが隠れないように）
export type WantView = { id: number; name: string; kind: ToolAssetKind; status: string; error: string | null; at: string };
export function wantViews(projectId: number): WantView[] {
  const open = db().prepare("SELECT id, name, kind, status, error, at FROM asset_wants WHERE project_id = ? AND status IN ('waiting', 'working') ORDER BY id DESC").all(projectId) as WantView[];
  const done = db().prepare("SELECT id, name, kind, status, error, at FROM asset_wants WHERE project_id = ? AND status NOT IN ('waiting', 'working') ORDER BY id DESC LIMIT 10").all(projectId) as WantView[];
  return [...open, ...done];
}

// 運営者が、画像AIで作った画像を、ひとこと添えて作り直させる（その画像を元にして作る）
export function redoAsset(projectId: number, name: string, hint: unknown): number {
  const a = toolAssets(projectId).find((x) => x.name === name);
  if (!a) throw new Error(`画像「${name}」が見つかりません`);
  if (a.source !== "ai" || !a.prompt) throw new Error("作り直せるのは、画像AIで作った画像だけです");
  const h = str(hint, HINT_MAX);
  if (!h) throw new Error("どう直すかを、ひとこと書いてください");
  // 同じ名前を作る前・作っている間は断る。確かめと残すのを1つのトランザクションにする（二重に頼まない。PR #534 の ai-review の指摘）
  return db().transaction(() => {
    if (db().prepare("SELECT 1 FROM asset_wants WHERE project_id = ? AND name = ? AND status IN ('waiting', 'working')").get(projectId, name)) throw new Error("この画像は、いま作っています");
    const size = (db().prepare("SELECT size, transparent FROM asset_wants WHERE project_id = ? AND name = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(projectId, name) as { size: WantSize; transparent: number } | undefined);
    return queueWants(projectId, null, [{ name, kind: a.kind, use: a.note, size: size?.size ?? "square", transparent: !!size?.transparent, prompt: `${a.prompt}\nRevision requested by the operator (keep everything else): ${h}`, base: name }], "redo");
  }).immediate();
}

// 画像AIに送る文（決まりを足す）
export function wantPrompt(w: Pick<WantImage, "prompt" | "transparent">, hasBase: boolean): string {
  return [
    w.prompt,
    hasBase ? "Use the attached image as the base: keep its subject identity, style, lighting and composition unless the instruction above says otherwise." : "",
    w.transparent ? "Isolated subject on a fully transparent background. No floor, no backdrop, no drop shadow box." : "",
    "Strictly no real people, no existing characters from games/anime/films, no logos, no brand names, no text, no letters, no numbers, no watermarks.",
  ].filter(Boolean).join("\n");
}

export type Draw = (o: { model: ImageModel; prompt: string; size: WantSize; transparent: boolean; base: { type: string; body: Buffer } | null }) => Promise<{ bytes: Buffer; type: string }>;

// 画像AIを呼ぶ（OpenAI は元の画像があれば images.edit、なければ images.generate。透明の背景は WebP で頼む）
const drawImage: Draw = async ({ model, prompt, size, transparent, base }) => {
  const text = wellFormed(prompt, { purpose: "ツールの画像" });
  if (MODELS[model].provider === "openai") {
    const common = { model, prompt: text, size: SIZES[size].openai, quality: "high" as const, n: 1, output_format: transparent ? ("webp" as const) : ("jpeg" as const), output_compression: 85, ...(transparent ? { background: "transparent" as const } : {}) };
    const r = base
      ? await new OpenAI().images.edit({ ...common, image: await toFile(base.body, `base.${base.type.split("/")[1] ?? "png"}`, { type: base.type }) })
      : await new OpenAI().images.generate(common);
    const b64 = r.data?.[0]?.b64_json;
    if (!b64) throw new Error("画像が返ってきませんでした");
    return { bytes: Buffer.from(b64, "base64"), type: transparent ? "image/webp" : "image/jpeg" };
  }
  // Gemini では背景を透明にする指定ができないので、透明の画像は作らない（背景の付いた部品を「できた」としないように。PR #534 の ai-review の指摘）
  if (transparent) throw new Error("背景が透明の画像は、OpenAI の画像AIでしか作れません（キーがありません）");
  const r = await gemini().models.generateContent({
    model,
    contents: base ? [{ role: "user", parts: [{ inlineData: { mimeType: base.type, data: base.body.toString("base64") } }, { text }] }] : text,
    config: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: SIZES[size].gemini } },
  });
  const part = r.candidates?.[0]?.content?.parts?.find((x) => x.inlineData?.data);
  if (!part?.inlineData?.data) throw new Error("画像が返ってきませんでした");
  return { bytes: Buffer.from(part.inlineData.data, "base64"), type: part.inlineData.mimeType ?? "image/png" };
};

// WebP に透明な所があるか（VP8X の印か、VP8L の透明の印）。透明を頼んだのに付いていない画像は、できたとしない
export function webpHasAlpha(b: Buffer): boolean {
  if (b.length < 30 || b.subarray(0, 4).toString("latin1") !== "RIFF" || b.subarray(8, 12).toString("latin1") !== "WEBP") return false;
  const chunk = b.subarray(12, 16).toString("latin1");
  if (chunk === "VP8X") return (b[20] & 0x10) !== 0;
  if (chunk === "VP8L") return b[20] === 0x2f && ((b[24] >> 4) & 1) === 1;
  return false;
}

// 本当に透明な画素があるか（ffmpeg で透明さだけを取り出し、ほぼ不透明でない画素を探す。印だけで、中身は全部不透明な画像を通さない。PR #534 の ai-review の指摘）
export function hasClearPixels(b: Buffer): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-loglevel", "error", "-max_pixels", "40000000", "-i", "pipe:0", "-vf", "format=rgba,alphaextract", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
    let clear = false;
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(false); }, 30_000);
    child.stdout.on("data", (d: Buffer) => { if (!clear && d.some((x) => x < 250)) clear = true; });
    child.on("error", () => { clearTimeout(timer); resolve(false); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 && clear); });
    child.stdin.on("error", () => {});
    child.stdin.end(b);
  });
}

type WantRow = { id: number; project_id: number; approval_id: number | null; source: string; name: string; kind: ToolAssetKind; use: string | null; size: WantSize; transparent: number; prompt: string; base: string | null; stock: string | null; model3d: string | null; shelf: string | null; motion: string | null };
const PURPOSE = "ツールの画像";
const finish = (id: number, status: "done" | "failed" | "skipped", error: string | null) =>
  db().prepare("UPDATE asset_wants SET status = ?, error = ?, done_at = datetime('now') WHERE id = ?").run(status, error, id);
// 棚から写す・人の動きの終わりを残す（経過の文は「棚から素材「x」を写せませんでした: 理由」の形）
const endAs = (from: string, verb: string, w: Pick<WantRow, "id" | "project_id" | "name">, status: "skipped" | "failed", why: string) => {
  finish(w.id, status, why);
  logEvent(w.project_id, "system", "asset-want", `${from}${from ? "素材" : ""}「${w.name}」${from ? "を" : "の"}${verb}: ${why}`);
};

// 頼まれた画像を、古い順に作る（見回りと、頼まれたすぐあとに呼ぶ）。作った数を返す
// - 設定でオフ・案件の上限・1日の上限・キーや置き場がない・開発待ちが終わった・元にする画像がない: 作らずに skipped か failed にする（ルーティンを待たせ続けないように）
// - 緊急停止・月の予算の上限: そのまま待つ（止めたのを解けば作る）。1枚ごとに、画像AIを呼ぶ直前に見直す
// - 作る処理は、同時に1つだけ動かす（ダッシュボードは1つのサーバーで動く。見回りと、ルーティンが頼んだすぐあとが重なっても、数の上限と予算を一緒に超えないように。PR #534 の ai-review の指摘）
let running: Promise<number> | null = null;
type GenOpts = { draw?: Draw; max?: number; alphaCheck?: (b: Buffer) => Promise<boolean>; fetchImpl?: typeof fetch; stockMax?: number; model3dMax?: number; sleep?: (ms: number) => Promise<void>; model3dWaitMs?: number; now?: () => number };
export const STOCK_PER_RUN = 12;
export function generateWantedAssets(o: GenOpts = {}): Promise<number> {
  const go = async () => {
    if (running) await running.catch(() => 0);
    return generateNow(o);
  };
  const p = go();
  const chained = p.catch(() => 0);
  running = chained;
  void chained.then(() => { if (running === chained) running = null; });
  return p;
}

async function generateNow(o: GenOpts): Promise<number> {
  if (getSettings().killSwitch) return 0;
  // 作らずに終えられるもの（上限・設定・終わった開発待ち）まで届くよう、多めに読む。画像AIを呼ぶのは1回に max 枚まで
  // 予算で待っている依頼が先頭にたまっても、後ろの費用なしで終えられる依頼（上限・設定・終わった開発待ち）まで届くよう、待っている依頼を全部見る（500件まで）
  const rows = db().prepare(`SELECT * FROM asset_wants WHERE ${STALE_SQL} ORDER BY id LIMIT 500`).all() as WantRow[];
  let made = 0;
  let drawCount = 0;
  // Poly Haven の一覧は、1回の見回りで1度だけ読む
  const stockCache: StockCache = new Map();
  // 1回の見回りで Poly Haven から取る数（残りは次の見回りで取る。見回りが長くなりすぎないように。PR #545 の「あとで直す」）
  let stockCount = 0;
  // 1回の見回りで扱う3Dモデルの数（Tripo で作り終わるのを少し待つので、画像を作るのが後ろにずれすぎないように）
  let model3dCount = 0;
  // 3Dモデルを待つ締め切りは、見回りで1つ決めて分け合う（3体が順に4分ずつ待って、画像を作るのが遅れすぎないように）
  const model3dUntil = (o.now ?? Date.now)() + (o.model3dWaitMs ?? MODEL3D_WAIT_MS);
  for (const w of rows) {
    const s = getSettings();
    // 緊急停止は、1枚ごとに見直す（作っている途中で止めたら、残りは作る前のまま待つ）
    if (s.killSwitch) break;
    // 先に「作っている」を記録できたものだけ作る（見回りと、頼まれたすぐあとの呼び出しが重なっても、2回作らない）
    if (!db().prepare(`UPDATE asset_wants SET status = 'working', claimed_at = datetime('now') WHERE id = ? AND ${STALE_SQL}`).run(w.id).changes) continue;
    const label = `${TOOL_ASSET_KIND_LABEL[w.kind]}「${w.name}」`;
    const end = (status: "skipped" | "failed", why: string) => { finish(w.id, status, why); logEvent(w.project_id, "system", "asset-want", `画像AIで${label}を${status === "skipped" ? "作りませんでした" : "作れませんでした"}: ${why}`); };
    const back = () => db().prepare("UPDATE asset_wants SET status = 'waiting', claimed_at = NULL WHERE id = ?").run(w.id);
    const p = getProject(w.project_id);
    if (!p) { finish(w.id, "skipped", "案件がありません"); continue; }
    // 開発待ちにひも付く画像は、その開発待ちが終わっていれば作らない（見送った・先にツールを入れた。PR #534 の ai-review の指摘）
    const open = () => w.approval_id === null || !!db().prepare("SELECT 1 FROM approvals WHERE id = ? AND status = 'pending'").get(w.approval_id);
    // 3Dモデルは、頼んだあとなら費用を直してから終えるので、stepModel3d の中で見る
    if (!w.model3d && !open()) { end("skipped", "開発待ちが終わりました"); continue; }
    // 棚から写すもの（費用なし。置き場も増えない）
    if (w.shelf) {
      if (!s.assetImagesAuto) { endAs("棚から", "写しませんでした", w, "skipped", "設定の「要る画像を自動で作る」がオフです"); continue; }
      try {
        const made1 = copyFromShelf(w.project_id, w.shelf, w.name, { note: w.use, guard: open });
        db().prepare("UPDATE asset_wants SET result = ? WHERE id = ?").run(assetVersionId(made1), w.id);
        finish(w.id, "done", null);
        made++;
      } catch (e) {
        if (e instanceof AssetGuardError) endAs("棚から", "写しませんでした", w, "skipped", "写している間に、開発待ちが終わりました");
        else endAs("棚から", "写せませんでした", w, "failed", (e instanceof Error ? e.message : String(e)).slice(0, 300));
      }
      continue;
    }
    // 人の動き: Tripo の用意された動きで作れるなら、Tripo の3Dモデルと同じ流れに乗せる。作れなければ、運営者に Mixamo を頼む
    // Tripo にまだ頼んでいない間（予算待ちなどで戻したときも）は、毎回、体と骨入れの番号を見直す（待っている間に体を差し替えた・期限が来たときに、古い番号で頼まないように。PR の手元のレビューの指摘）
    if (w.motion && !model3dOf(w.model3d)?.gen) {
      const m = motionOf(w.motion);
      if (!m) { endAs("", "動きを作れませんでした", w, "failed", "頼んだ中身（motion）を読めませんでした"); continue; }
      // 一度待ちに戻して model3d が入ったものは、上の「開発待ちが終わった」の確かめを通らないので、ここでも見る（終わった開発待ちのために、Mixamo を頼まないように。PR #611 の ai-review の指摘）
      if (!open()) { endAs("", "動きを作りませんでした", w, "skipped", "開発待ちが終わりました"); continue; }
      // 当てる体を、同じ案件でまだ作っている（同じ設計書で体も頼んだ）ときは、体ができてから見る（配列で体を動きより後に書いたときも待つ。PR の手元のレビューの指摘）
      if (db().prepare("SELECT 1 FROM asset_wants WHERE project_id = ? AND name = ? AND id != ? AND motion IS NULL AND status IN ('waiting', 'working')").get(w.project_id, m.body, w.id)) { back(); continue; }
      if (!s.assetImagesAuto) { endAs("", "動きを作りませんでした", w, "skipped", "設定の「要る画像を自動で作る」がオフです"); continue; }
      const route = motionRoute(w.project_id, m);
      if (route.via === "none") { endAs("", "動きを作れませんでした", w, "failed", route.why); continue; }
      if (route.via === "mixamo") {
        askMixamo(w.project_id, { name: w.name, use: w.use, prompt: w.prompt, body: m.body }, route.why);
        endAs("", "動きをすぐには作りませんでした", w, "skipped", `${route.why}ので、運営者に Mixamo から探して入れるよう頼みました（入るまでは、ツールのコードで骨を回して作る）`);
        continue;
      }
      // 混み合いで頼み直した回数は引き継ぐ（見直すたびに消えて、頼み直しの上限に届かなくならないように。PR の手元のレビューの指摘）
      const tries = model3dOf(w.model3d)?.tries;
      w.model3d = model3dText({ sizeCm: null, motion: { preset: route.preset, rigTask: route.rigTask }, ...(tries ? { tries } : {}) });
      db().prepare("UPDATE asset_wants SET model3d = ? WHERE id = ?").run(w.model3d, w.id);
    }
    // Tripo で作る3Dモデル（画像AIは呼ばない。3Dモデルの数の上限と、月の予算で止まる。途中なら作る前に戻し、次の見回りで続きを見る）
    if (w.model3d) {
      const take = () => (model3dCount >= (o.model3dMax ?? MODEL3D_PER_RUN) ? 0 : ++model3dCount);
      if ((await stepModel3d(w, { open, fetchImpl: o.fetchImpl, sleep: o.sleep, until: model3dUntil, take, taken: () => model3dCount, now: o.now })) === "done") made++;
      continue;
    }
    // Poly Haven から取るもの（画像AIは呼ばない。費用・枚数の上限・予算には数えない）
    if (w.stock) {
      if (stockCount >= (o.stockMax ?? STOCK_PER_RUN)) { back(); continue; }
      stockCount++;
      if (await takeStock(w, { open, fetchImpl: o.fetchImpl, cache: stockCache })) made++;
      continue;
    }
    // 元にする画像: 同じ案件で、先に頼んだ同じ名前の画像がまだ作り終わっていなければ、後回しにする（作り終わってから、その版を元にする）
    if (w.base && db().prepare("SELECT 1 FROM asset_wants WHERE project_id = ? AND name = ? AND id < ? AND status IN ('waiting', 'working')").get(w.project_id, w.base, w.id)) { back(); continue; }
    // 見本（公開しない画像）を元にして、公開する素材は作らない。先に頼んだ同じ名前の画像を作り終えてから、今の種類で見る（差し替えの途中で断らないように。PR #534 の ai-review の指摘）
    if (w.base && w.kind === "asset" && toolAssets(w.project_id).find((a) => a.name === w.base)?.kind === "ref") { end("failed", `見本「${w.base}」を元にして、公開する素材は作れません`); continue; }
    const model = pickModel();
    if (!s.assetImagesAuto) { end("skipped", "設定の「要る画像を自動で作る」がオフです"); continue; }
    if (!model) { end("skipped", "画像を描けるAIのキーがありません"); continue; }
    if (w.kind === "asset" && !publishingConfigured()) { end("skipped", "素材を置く場所（Supabase）の設定がありません"); continue; }
    const perProject = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE project_id = ? AND purpose = ?").get(w.project_id, PURPOSE) as { n: number }).n;
    if (perProject >= s.assetImagesPerProject) { end("skipped", `1つの案件で作る上限（${s.assetImagesPerProject}枚）に達しました`); continue; }
    const perDay = (db().prepare("SELECT COUNT(*) AS n FROM ai_calls WHERE purpose = ? AND at >= datetime('now', '-1 day')").get(PURPOSE) as { n: number }).n;
    if (perDay >= s.assetImagesPerDay) { end("skipped", `1日に作る上限（${s.assetImagesPerDay}枚）に達しました`); continue; }
    // 透明の背景を作れない画像AIしかないときは、呼ばずに終える（数の上限に数えない。PR #534 の ai-review の指摘）
    if (w.transparent && MODELS[model].provider !== "openai") { end("skipped", "背景が透明の画像は、OpenAI の画像AIでしか作れません（キーがありません）"); continue; }
    // 背景が透明の画像は、透明に対応したモデルで作る（gpt-image-2 は透明の背景を断るようになった。費用もそのモデルで数える）
    const use = imageModelFor(model, !!w.transparent);
    // 予算: これから作る1枚分の目安を足しても、月の上限に収まるときだけ作る（PR #534 の ai-review の指摘）
    const overBudget = () => (monthSpendUsd() + MODELS[use].costUsd) * getSettings().usdJpy > getSettings().monthlyBudgetJpy;
    // 予算に収まらないものは、作る前に戻して次へ（後ろの、費用なしで終えられる依頼まで止めない。PR #534 の ai-review の指摘）
    if (overBudget() || drawCount >= (o.max ?? 6)) { back(); continue; }
    const base = w.base ? await toolAssetBody(w.project_id, w.base).catch(() => null) : null;
    // 元にする画像を読めないときは、元なしで作らない（関係のない画像で置き換えないように。PR #534 の ai-review の指摘）
    if (w.base && !base) { end("failed", `元にする画像「${w.base}」を読めませんでした`); continue; }
    // 元にするものが画像でない（同じ名前の3Dモデル・HDR）ときも、画像AIを呼ばない（PR #536 の ai-review の指摘）
    // HDR の種類の名前も image/ で始まるので、画像AIに渡せる PNG・JPEG・WebP だけを、名前で決めて見る（PR #536 の ai-review の指摘）
    if (base && !["image/png", "image/jpeg", "image/webp"].includes(base.type)) { end("failed", `「${w.base}」は画像ではない（3Dモデル・HDR）ので、元にできません`); continue; }
    // 元の画像を読んでいる間に変わったかもしれないので、画像AIを呼ぶ直前に、緊急停止・予算・開発待ちを見直す
    if (getSettings().killSwitch) { back(); break; }
    if (overBudget()) { back(); continue; }
    if (!open()) { end("skipped", "開発待ちが終わりました"); continue; }
    let drawn = false;
    let error: string | null = null;
    try {
      drawCount++;
      const img = await (o.draw ?? drawImage)({ model: use, prompt: wantPrompt({ prompt: w.prompt, transparent: !!w.transparent }, !!base), size: w.size, transparent: !!w.transparent, base });
      drawn = true;
      if (w.transparent && !(webpHasAlpha(img.bytes) && (await (o.alphaCheck ?? hasClearPixels)(img.bytes)))) throw new Error("背景が透明になっていませんでした");
      // 開発待ちがまだ続いているかは、一覧に書くのと同じトランザクションの中で確かめる（置き場に置いている間に終わったら、入れない）
      try {
        // 置き場に置く前にも、開発待ちが続いているかを見る（置いてから断ると、置いた画像が残るため）
        if (!open()) { end("skipped", "作っている間に、開発待ちが終わりました"); continue; }
        const made1 = await addToolAsset(w.project_id, w.name, img.bytes.toString("base64"), { kind: w.kind, note: w.use, source: "ai", prompt: w.prompt, guard: open });
        // できた画像の版の印を残す（同じ名前を別々に頼んだとき、どの依頼の画像かを、一覧の id と照らして見分けられるように）
        db().prepare("UPDATE asset_wants SET result = ? WHERE id = ?").run(assetVersionId(made1), w.id);
      } catch (e) {
        if (e instanceof AssetGuardError) { end("skipped", "作っている間に、開発待ちが終わりました"); continue; }
        throw e;
      }
      finish(w.id, "done", null);
      made++;
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      end("failed", error);
    } finally {
      // 画像AIが作れたら、入れられなくても費用を記録する。呼んで失敗したときも、請求されることがあるので1回に数える（数の上限も、この記録で数える）
      db().prepare("INSERT INTO ai_calls (project_id, purpose, model_id, input_tokens, output_tokens, cost_usd, error) VALUES (?, ?, ?, 0, 0, ?, ?)")
        .run(w.project_id, PURPOSE, use, drawn ? MODELS[use].costUsd : 0, error);
    }
  }
  return made;
}

// Poly Haven から1つ取って、素材に入れる。入れられたら true（作り終えた・断った記録は、ここで残す）
async function takeStock(w: WantRow, c: { open: () => boolean; fetchImpl?: typeof fetch; cache: StockCache }): Promise<boolean> {
  const stock = stockOf(w.stock);
  const label = `素材「${w.name}」`;
  const fail = (status: "skipped" | "failed", why: string) => { finish(w.id, status, why); logEvent(w.project_id, "system", "asset-want", `Poly Haven から${label}を${status === "skipped" ? "取りませんでした" : "取れませんでした"}: ${why}`); return false; };
  if (!stock) return fail("failed", "頼んだ中身（stock）を読めませんでした");
  // 運営者が「要る画像を自動で作る」を切ったときは、取るのも止める（作る側の頼みで素材が入るのを、まとめて止められるように）
  if (!getSettings().assetImagesAuto) return fail("skipped", "設定の「要る画像を自動で作る」がオフです");
  if (!publishingConfigured()) return fail("skipped", "素材を置く場所（Supabase）の設定がありません");
  try {
    const got = await fetchStock(stock, { fetchImpl: c.fetchImpl, cache: c.cache });
    // 取っている間に、開発待ちが終わった・設定を切った・緊急停止に入ったときは、入れない（一覧に書く直前にも見直す。PR #545 の ai-review の指摘）
    const still = () => c.open() && getSettings().assetImagesAuto && !getSettings().killSwitch;
    if (!still()) return fail("skipped", "取っている間に、開発待ちが終わったか、設定で止めました");
    const made1 = await addToolAsset(w.project_id, w.name, got.bytes.toString("base64"), { kind: "asset", note: w.use, credit: `Poly Haven・CC0（${got.id}）`, source: "stock", prompt: null, guard: still });
    db().prepare("UPDATE asset_wants SET result = ? WHERE id = ?").run(assetVersionId(made1), w.id);
    finish(w.id, "done", null);
    return true;
  } catch (e) {
    if (e instanceof AssetGuardError) return fail("skipped", "取っている間に、開発待ちが終わったか、設定で止めました");
    return fail("failed", (e instanceof Error ? e.message : String(e)).slice(0, 300));
  }
}
