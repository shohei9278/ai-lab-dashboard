// 案件をまたいで使える素材の棚（1/2 に運営者が決めた。docs/design-asset-shelf.md）
// - 素材は案件ごとに持っていて、ほかの案件の素材は読めなかった。同じ Poly Haven の景色を3案件で別々に取っていた
// - 棚に置くのは、3Dモデル（骨入りの人型・人の動き）・HDR の景色・音（ファイルの素材）だけ。画像AIの1枚絵と見本は置かない
// - 棚の1件は、元の素材と同じ公開用の置き場の URL を指す（置き場のファイルは、素材を外しても消さない。removeToolAsset）
//   作る側が名前で頼むと、その URL のまま案件の素材に写す（費用も置き場も増えない。写した先の版は、棚があとで変わっても変わらない）
// - 人の動きは、棚 → Tripo の用意された動き → 運営者に Mixamo から入れるよう頼む、の順で探す
//   Tripo の用意された動きは、Tripo で骨入れした体にしか当てられず、骨入れの番号は7日で使えなくなる（Tripo の決まり。code 2006）

import { FILE_ASSET_LABEL, assetVersionId, isFileType, saveToolAsset, toolAssets, type ToolAsset } from "./toolAssets";
import { db } from "./db";
import { getProject, logEvent } from "./loop";
import { addProposal } from "./voices";
import { TOOL_IMAGE_NAME } from "../../lp-site/src/lp/content";
import { TRIPO_MOTIONS, type TripoMotion } from "./tripoMotions";

export { TRIPO_MOTIONS };

export type ShelfSpec = { rig?: "mixamo"; rigTask?: string; rigAt?: string; motion?: string };
export type ShelfAsset = { name: string; url: string; type: string; bytes: number; note: string | null; credit: string | null; spec: ShelfSpec | null; from_project: number | null; at: string };
type ShelfRow = Omit<ShelfAsset, "spec"> & { spec: string | null };

// 骨入れの番号を使える日数（Tripo は7日で消す。当てる間に切れないよう、少し手前で打ち切る）
export const RIG_TASK_DAYS = 7;
const RIG_TASK_MARGIN_MS = 6 * 3600_000;

function specOf(v: string | null): ShelfSpec | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    if (!o || typeof o !== "object") return null;
    const s: ShelfSpec = {};
    if (o.rig === "mixamo") s.rig = "mixamo";
    if (typeof o.rigTask === "string" && o.rigTask) s.rigTask = o.rigTask;
    if (typeof o.rigAt === "string" && o.rigAt) s.rigAt = o.rigAt;
    if (typeof o.motion === "string" && o.motion) s.motion = o.motion;
    return s;
  } catch {
    return null;
  }
}

export function shelfAssets(): ShelfAsset[] {
  return (db().prepare("SELECT * FROM shelf_assets ORDER BY name").all() as ShelfRow[]).map((r) => ({ ...r, spec: specOf(r.spec) }));
}
export const shelfAsset = (name: string): ShelfAsset | null => shelfAssets().find((a) => a.name === name) ?? null;
// 案件の素材が棚にあるか（同じ URL を指す棚の1件）
export const shelfOfUrl = (url: string): ShelfAsset | null => (url ? shelfAssets().find((a) => a.url === url) ?? null : null);

// 骨入りの人型の、Tripo の骨入れの番号（この案件で Tripo に作らせた体か、棚から写した体）。なければ null
export function rigOfBody(projectId: number, body: ToolAsset): { rigTask: string; rigAt: string } | null {
  const shelf = shelfOfUrl(body.url)?.spec;
  if (shelf?.rigTask && shelf.rigAt) return { rigTask: shelf.rigTask, rigAt: shelf.rigAt };
  // 今の素材の版と同じものを作った記録だけを見る（同じ名前で別の体に差し替えたあと、前の体の骨入れの番号を使わないように。PR の手元のレビューの指摘）
  const version = assetVersionId(body);
  if (!version) return null;
  const rows = db().prepare("SELECT model3d FROM asset_wants WHERE project_id = ? AND name = ? AND status = 'done' AND model3d IS NOT NULL AND result = ? ORDER BY id DESC").all(projectId, body.name, version) as { model3d: string }[];
  for (const r of rows) {
    try {
      const j = JSON.parse(r.model3d) as { rig?: unknown; rigTask?: unknown; rigAt?: unknown };
      if (j.rig === true && typeof j.rigTask === "string" && typeof j.rigAt === "string") return { rigTask: j.rigTask, rigAt: j.rigAt };
    } catch { /* 読めない記録は飛ばす */ }
  }
  return null;
}
// 今の素材の版を Tripo で作ったときの、動きの名前（棚から外して置き直しても、どの動きかを棚に残すため）。なければ null
export function motionOfAsset(projectId: number, a: ToolAsset): string | null {
  const version = assetVersionId(a);
  if (!version) return null;
  const rows = db().prepare("SELECT model3d FROM asset_wants WHERE project_id = ? AND name = ? AND status = 'done' AND model3d IS NOT NULL AND result = ? ORDER BY id DESC").all(projectId, a.name, version) as { model3d: string }[];
  for (const r of rows) {
    try {
      const j = JSON.parse(r.model3d) as { motion?: { preset?: unknown } };
      if (typeof j.motion?.preset === "string") return j.motion.preset;
    } catch { /* 読めない記録は飛ばす */ }
  }
  return null;
}
// 骨入れの番号が、まだ Tripo で使えるか
export const rigTaskFresh = (rigAt: string, now = Date.now()): boolean => {
  const t = Date.parse(rigAt);
  return Number.isFinite(t) && now - t < RIG_TASK_DAYS * 86400_000 - RIG_TASK_MARGIN_MS;
};

// 案件の素材を棚に置く（ファイルの素材だけ。同じ名前で別の中身が棚にあれば断る。同じ中身なら何もしない）
// 元の素材と同じ URL を指すので、置き場のファイルは増えない
export function putOnShelf(projectId: number, assetName: string, o: { shelfName?: string; spec?: ShelfSpec | null; by?: "human" | "system" } = {}): ShelfAsset {
  const a = toolAssets(projectId, "asset").find((x) => x.name === assetName);
  if (!a) throw new Error(`素材「${assetName}」が見つかりません`);
  if (!isFileType(a.type)) throw new Error(`棚に置けるのは、${FILE_ASSET_LABEL}だけです`);
  if (!a.credit) throw new Error("入手先と権利が書かれていない素材は、棚に置けません");
  const same = shelfOfUrl(a.url);
  if (same) return same;
  // 名前を決めなかったときは素材の名前。別の案件の同じ名前が棚にあれば、案件の番号を付けた名前にする（どちらも棚に残るように。PR の手元のレビューの指摘）
  // 案件の番号を付けた名前も埋まっていれば、後ろに数を足して空いている名前を探す（同じ案件で作り直したときも置けるように）
  const freeName = (): string => {
    if (!shelfAsset(a.name)) return a.name;
    for (let i = 1; i < 100; i++) {
      const suffix = `_p${projectId}${i > 1 ? `_${i}` : ""}`;
      const n = `${a.name.slice(0, 24 - suffix.length)}${suffix}`;
      if (!shelfAsset(n)) return n;
    }
    return a.name;
  };
  const name = o.shelfName ?? freeName();
  if (!TOOL_IMAGE_NAME.test(name)) throw new Error("棚の名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください");
  if (shelfAsset(name)) throw new Error(`棚に、同じ名前「${name}」の別のものがあります`);
  // 人型は、骨入れの番号も残す（棚から写した体にも、Tripo の用意された動きを当てられるように。7日まで）
  // Tripo で作った動きは、どの動きかも残す（自動で置いたときと同じ形）
  const rig = o.spec === undefined ? rigOfBody(projectId, a) : null;
  const motion = o.spec === undefined && !rig ? motionOfAsset(projectId, a) : null;
  const spec: ShelfSpec | null = o.spec !== undefined ? o.spec : rig ? { rig: "mixamo", ...rig } : motion ? { rig: "mixamo", motion } : null;
  db().prepare("INSERT INTO shelf_assets (name, url, type, bytes, note, credit, spec, from_project) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(name, a.url, a.type, a.bytes, a.note, a.credit, spec ? JSON.stringify(spec) : null, projectId);
  logEvent(projectId, o.by ?? "human", "tool-asset", `素材「${a.name}」を、案件をまたいで使える棚に「${name}」として置きました`);
  return shelfAsset(name)!;
}

export function removeFromShelf(name: string): void {
  const a = shelfAsset(name);
  if (!a) throw new Error(`棚に「${name}」がありません`);
  db().prepare("DELETE FROM shelf_assets WHERE name = ?").run(name);
  logEvent(a.from_project, "human", "tool-asset", `棚から「${name}」を外しました（写した案件の素材は、そのまま使えます）`);
}

// 棚の1件を、案件の素材に写す（費用なし。同じ URL を指す）。guard は、一覧に書く直前の確かめ
export function copyFromShelf(projectId: number, shelfName: string, asName: string, o: { note?: string | null; guard?: () => boolean } = {}): ToolAsset {
  const s = shelfAsset(shelfName);
  if (!s) throw new Error(`棚に「${shelfName}」がありません`);
  const p = getProject(projectId);
  if (!p || p.kind !== "tool" || !p.deep) throw new Error("素材を入れられるのは、じっくり案件のツールだけです");
  if (!TOOL_IMAGE_NAME.test(asName)) throw new Error("名前は、英小文字で始まる英小文字・数字・_ の24文字までにしてください");
  saveToolAsset(projectId, asName, s.url, s.type, s.bytes, { kind: "asset", note: o.note ?? s.note, credit: s.credit, source: "shelf", guard: o.guard });
  logEvent(projectId, "ai", "tool-asset", `棚の「${shelfName}」を、素材「${asName}」として写しました（${(s.bytes / 1024).toFixed(0)}KB・費用なし）。次にツールを入れた版から使えます`);
  return toolAssets(projectId).find((a) => a.name === asName)!;
}

// 作る側に渡す、棚の一覧（設計書とツールのルーティン）
export function shelfListText(): string {
  const all = shelfAssets();
  if (!all.length) return "案件をまたいで使える素材の棚: まだ何もない";
  const kindOf = (a: ShelfAsset) => (a.spec?.motion ? `動き（${a.spec.motion}）` : a.spec?.rig ? "骨入りの人型" : a.type === "image/vnd.radiance" ? "HDR の景色" : a.type.startsWith("audio/") ? "音" : "3Dモデル");
  return `案件をまたいで使える素材の棚（shelf で頼むと、費用なしで素材に写る）:\n${all.map((a) => `- ${a.name}: ${kindOf(a)}・${(a.bytes / 1024).toFixed(0)}KB${a.note ? `・${a.note}` : ""}${a.credit ? `（入手先: ${a.credit}）` : ""}`).join("\n")}`;
}

// 人の動きの頼み（asset_wants.motion）
export type MotionWant = { body: string; tripo: TripoMotion | null };
export const motionText = (m: MotionWant): string => JSON.stringify(m);
export function motionOf(v: string | null): MotionWant | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    if (!o || typeof o !== "object" || typeof o.body !== "string" || !TOOL_IMAGE_NAME.test(o.body)) return null;
    return { body: o.body, tripo: (TRIPO_MOTIONS as readonly string[]).includes(o.tripo as string) ? (o.tripo as TripoMotion) : null };
  } catch {
    return null;
  }
}
// 「要る画像」の1件から、人の動きの頼みを読む。motion: true でなければ null（body がなければ外す）
export function parseMotion(o: Record<string, unknown>): MotionWant | null {
  if (o.motion !== true || typeof o.body !== "string" || !TOOL_IMAGE_NAME.test(o.body)) return null;
  return { body: o.body, tripo: (TRIPO_MOTIONS as readonly string[]).includes(o.tripo as string) ? (o.tripo as TripoMotion) : null };
}

// 動きの頼みを、どこで満たすかを決める
// - tripo: Tripo の用意された動きで作る（体の骨入れの番号が7日以内のときだけ）
// - mixamo: 運営者に、Mixamo から探して入れるよう頼む（理由つき）
export type MotionRoute = { via: "tripo"; preset: string; rigTask: string } | { via: "mixamo"; why: string } | { via: "none"; why: string };
export function motionRoute(projectId: number, m: MotionWant, now = Date.now()): MotionRoute {
  const body = toolAssets(projectId, "asset").find((a) => a.name === m.body);
  if (!body || body.type !== "model/gltf-binary") return { via: "none", why: `当てる体「${m.body}」が、この案件の3Dモデルの素材にありません` };
  if (!m.tripo) return { via: "mixamo", why: "Tripo の用意された動きに合うものがない" };
  const rig = rigOfBody(projectId, body);
  if (!rig) return { via: "mixamo", why: `体「${m.body}」が Tripo で骨入れした体でない（Tripo の用意された動きは、Tripo で骨入れした体にしか当てられない）` };
  if (!rigTaskFresh(rig.rigAt, now)) return { via: "mixamo", why: `体「${m.body}」の骨入れの番号が、Tripo の期限（骨入れから${RIG_TASK_DAYS}日）を過ぎたか、間もなく過ぎる（当てる途中で切れないよう、6時間前で打ち切る）` };
  return { via: "tripo", preset: `preset:${m.tripo}`, rigTask: rig.rigTask };
}

// 運営者に、Mixamo から動きを入れるよう頼む（提案箱）。同じ題は重ねない
export function askMixamo(projectId: number, want: { name: string; use: string | null; prompt: string; body: string }, why: string): number | null {
  const p = getProject(projectId);
  return addProposal({
    // 案件の番号と動きの名前を先に置き、案件の名前は残りの文字数で切る（同じ名前の案件・長い名前で、別の頼みが重なって消えないように。PR の手元のレビューの指摘）
    title: `#${projectId} の動き「${want.name}」を Mixamo から入れる（${p?.title ?? ""}`.slice(0, 79) + "）",
    how: [
      `Mixamo（https://www.mixamo.com）で「${want.prompt}」に近い動きを探して落とす（FBX・Without Skin）`,
      `npx tsx scripts/fbx-to-glb.mts --body <体「${want.body}」の .glb> --out ${want.name}.glb ${want.name}=<落とした .fbx> で、体に合わせた動きの GLB にする`,
      `案件 #${projectId} の素材に「${want.name}」として入れ（入手先: Mixamo）、「棚にも置く」を押す`,
      want.use ? `使い道: ${want.use}` : "",
    ].filter(Boolean).join("\n"),
    why: `作る側が動き「${want.name}」を頼んだが、${why}ため`,
    // 題だけで重複を見る（案件や動きが違っても、言葉が似ていてまとめられ、頼みが消えないように）
    target: "human", source: "plan", scene: "素材", projectId, exact: true,
  });
}
