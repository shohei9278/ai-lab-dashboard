import { db, getSettings, type ApprovalRow } from "./db";
import { hasTool } from "./toolRoutine";
import { addApproval, applyDesignMeta, getProject, logEvent, saveDevRequest, type IdeaRevision, type Moment } from "./loop";
import type { WantImage } from "./assetImages";

// 作り込む前のモック（docs/design-mock-stage.md。12/28 に運営者が決めた）
// #125（潤餅）・#126（だし巻き卵）は、3D まで作り込んでから「題材が知られていない」「同じ題材の有名なゲームがある」「操作が単調」と分かった。
// どれも30秒遊べば分かったことなので、新作の「広がる」のゲームは、設計書のルーティンに遊びの芯だけを動かすモックも書かせ、
// 運営者が遊んで「作り込む・直してもう一度・見送り」を決めるまで、ツールを作るルーティンに頼まない

// 「直してもう一度」を続けられる回数（運営者が決めた）。超えたら、作り込むか見送るかだけを選ぶ
export const MOCK_REDO_MAX = 3;
// 確かめてほしいことの数・長さ、似たゲーム・見た目で当たる型の理由の長さ
export const MOCK_CHECKS_MAX = 3;
const MOCK_CHECK_LEN = 120;
export const MOCK_SIMILAR_MAX = 2000;
const MOCK_LOOK_MAX = 300;

export type MockExtra = { checks: string[]; similar: string; look: string | null };
export type MockPayload = MockExtra & {
  design: string;
  prototype: string | null;
  instruction: string | null;
  images: WantImage[];
  // ルーティンでモックを書けず、API の AI が設計書だけを書いたとき
  noMock?: true;
};

// 作り込むと決めたか（決めたあとは、もうモックを挟まない）
const mockApproved = (projectId: number) => !!db().prepare("SELECT 1 FROM approvals WHERE project_id = ? AND kind = 'mock' AND status = 'approved'").get(projectId);

// モックの対象か（設計書のルーティンに頼む前に決めて、依頼に残す）。設定がオン・新作（まだツールがない）・「広がる」のゲーム・まだ作り込むと決めていない
export function mockTarget(projectId: number): boolean {
  const p = getProject(projectId);
  if (!p || !getSettings().mockStage || p.demo) return false;
  return p.kind === "tool" && p.aim === "spread" && !hasTool(p.lp) && !mockApproved(projectId);
}

// 「直してもう一度」を送った回数
export const mockRounds = (projectId: number) =>
  (db().prepare("SELECT COUNT(*) FROM approvals WHERE project_id = ? AND kind = 'mock' AND status = 'revised'").pluck().get(projectId) as number) ?? 0;

// ルーティンが添えた mock（確かめてほしいこと・似たゲーム・見た目で当たる型）を読む。形が違えば理由を投げる（直して入れ直せる）
export function mockExtraOf(body: unknown): MockExtra {
  const m = typeof body === "object" && body !== null ? (body as { mock?: unknown }).mock : undefined;
  const need = `JSON に "mock": {"checks": ["このモックで確かめてほしいこと"（1〜${MOCK_CHECKS_MAX}個）], "similar": "似たゲームを調べた結果（見つからなかったときも、調べた言葉と「見つからなかった」）", "look_driven": "見た目で当たる型ならその理由。違えば null"} を足してください`;
  if (typeof m !== "object" || m === null || Array.isArray(m)) throw new Error(`この案件は作り込む前のモックの対象です。${need}`);
  const o = m as { checks?: unknown; similar?: unknown; look_driven?: unknown };
  const checks = Array.isArray(o.checks) ? o.checks.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim().slice(0, MOCK_CHECK_LEN)) : [];
  if (!checks.length || checks.length > MOCK_CHECKS_MAX || (Array.isArray(o.checks) && o.checks.length !== checks.length)) throw new Error(`mock.checks は、空でない文字を1〜${MOCK_CHECKS_MAX}個の配列で書いてください`);
  const similar = typeof o.similar === "string" ? o.similar.trim() : "";
  if (!similar) throw new Error("mock.similar が空です。似たゲームを日本語と英語で調べ、見つかったら名前・URL・同じ所と違う所を、見つからなかったら調べた言葉と「見つからなかった」を書いてください");
  if (similar.length > MOCK_SIMILAR_MAX) throw new Error(`mock.similar は${MOCK_SIMILAR_MAX.toLocaleString("en-US")}文字以内にしてください`);
  if (o.look_driven !== undefined && o.look_driven !== null && typeof o.look_driven !== "string") throw new Error("mock.look_driven は、文字か null で書いてください");
  const look = typeof o.look_driven === "string" && o.look_driven.trim() ? o.look_driven.trim().slice(0, MOCK_LOOK_MAX) : null;
  return { checks, similar, look };
}

// 設計書とモックを受け取り、モックの判断待ちにする（開発待ちにはしない）。アイデアの直しと売りの瞬間は、ここで入れる（カードに新しい名前を出す）
// 同じ案件の古いモックの判断待ちは、新しいものに置き換える（古いカードで、まだ遊んでいない新しい版を決めないように）
export function saveMockRequest(projectId: number, o: { design: string; idea: IdeaRevision | null; comment?: string; moment?: Moment | null; prototype: string | null; images: WantImage[]; instruction?: string | null; extra: MockExtra | null }): number {
  return db().transaction(() => {
    applyDesignMeta(projectId, o.idea, o.comment, o.moment);
    db().prepare("UPDATE approvals SET status = 'expired', comment = '新しいモックに置き換えた', decided_at = datetime('now') WHERE project_id = ? AND kind = 'mock' AND status = 'pending'").run(projectId);
    const p = getProject(projectId)!;
    const noMock = !o.prototype || !o.extra;
    const payload: MockPayload = {
      design: o.design, prototype: o.prototype, instruction: o.instruction ?? null, images: o.images,
      checks: o.extra?.checks ?? [], similar: o.extra?.similar ?? "", look: o.extra?.look ?? null,
      ...(noMock ? { noMock: true as const } : {}),
    };
    const id = addApproval(projectId, "mock", `「${p.title}」のモックを遊んで、作り込むか決める`,
      noMock
        ? "クラウドの Claude Code でモックを書けず、設計書だけを API の AI が書きました。設計書を読んで、作り込むか決めてください。"
        : "設計書のルーティンが、遊びの芯だけを動かすモックを書きました。少し遊んで、作り込む・直してもう一度・見送りを決めてください。決めるまで、ツールは作りません。",
      payload);
    logEvent(projectId, "ai", "mock", noMock ? "設計書を書きました。モックは書けなかったので、設計書だけでモックの判断待ちにしました" : `設計書とモック（${o.prototype!.length.toLocaleString("en-US")}文字）を書き、モックの判断待ちにしました（作り込むかは運営者が決めます）`);
    return id;
  })();
}

export const mockPayload = (a: Pick<ApprovalRow, "payload">): MockPayload => JSON.parse(a.payload ?? "{}") as MockPayload;

// 「作り込む」: 今までの開発待ちに進める（ツールを作るルーティンが作る）。モックは、確かめ済みの部品として渡す（?file=prototype）
// アイデアの直しと売りの瞬間は、モックを受け取ったときに入れたので、ここでは変えない
export function buildFromMock(a: ApprovalRow): void {
  const m = mockPayload(a);
  saveDevRequest(a.project_id, m.design, null, m.instruction ?? undefined, undefined, undefined, m.prototype, m.images ?? []);
  logEvent(a.project_id, "human", "mock-build", "モックを遊んで、作り込むと決めました。ツールを作るルーティンに頼みます（モックは確かめ済みの部品として渡します）");
}

// 判断待ちのカードに出す（モックそのものは /api/mock/[id] から。設計書は運営者にだけ入れる）
export type MockView = { checks: string[]; similar: string; look: string | null; hasMock: boolean; design: string | null; rounds: number; max: number };
export function mockView(a: Pick<ApprovalRow, "payload" | "project_id">, owner: boolean): MockView {
  const m = mockPayload(a);
  return { checks: m.checks ?? [], similar: m.similar ?? "", look: m.look ?? null, hasMock: !!m.prototype, design: owner ? m.design ?? "" : null, rounds: mockRounds(a.project_id), max: MOCK_REDO_MAX };
}

// モックの HTML（判断待ちのものだけ。決めたあと・置き換えたあとは出さない）
export function pendingMockHtml(approvalId: number): string | null {
  const a = db().prepare("SELECT * FROM approvals WHERE id = ? AND kind = 'mock' AND status = 'pending'").get(approvalId) as ApprovalRow | undefined;
  return a ? mockPayload(a).prototype ?? null : null;
}
