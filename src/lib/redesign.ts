import { db, type ProjectRow } from "./db";

// 設計書から作り直した版かを、記録から見分ける（12/8 に運営者が決めた）
// 前は、案件の画面で「指示した所だけ変える」を外したときだけ印を付けていた。#90 は、開発待ちのカードから設計書を直したので印が付かず、
// 3D に作り直したのに、判定も動画も平面の版のままになるところだった。どこから指示しても、元になった設計書が違えば作り直しとみなす

// その版の元になった設計書（版ができるまでに、最後にツールを入れた開発待ちの設計書）。なければ null（AI が書いた版など）
function designOf(projectId: number, version: number): string | null {
  const r = db().prepare(`SELECT a.payload FROM approvals a JOIN lp_versions v ON v.project_id = a.project_id AND v.version = ?
    WHERE a.project_id = ? AND a.kind = 'dev' AND a.status = 'approved' AND a.decided_at <= v.created_at ORDER BY a.decided_at DESC, a.id DESC LIMIT 1`).get(version, projectId) as { payload: string | null } | undefined;
  try {
    const d = (JSON.parse(r?.payload ?? "{}") as { design?: unknown }).design;
    return typeof d === "string" && d.trim() ? d.trim() : null;
  } catch {
    return null;
  }
}

// 2つの版の、元になった設計書が違うか（どちらかの設計書が分からなければ、同じとみなす）
export function designDiffers(projectId: number, a: number, b: number): boolean {
  if (a === b) return false;
  const x = designOf(projectId, a), y = designOf(projectId, b);
  return x !== null && y !== null && x !== y;
}

// 公開中のツールを設計書から作り直した版ができていて、まだ公開していないか（公開したら、判定をそこから数え直す。それまでは判定しない。loop.ts）
export const redesignWaiting = (p: Pick<ProjectRow, "id" | "public_slug" | "public_version" | "lp_version">): boolean =>
  !!p.public_slug && p.public_version !== null && designDiffers(p.id, p.lp_version, p.public_version);
