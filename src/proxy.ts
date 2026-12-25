import { NextResponse, type NextRequest } from "next/server";
import { OWNER_COOKIE, ownerToken } from "@/lib/ownerToken";

// サーバーに置いたときは、だれでも閲覧だけできる（ポートフォリオとして見せるため）。操作できるのはログインした運営者だけ
// - DASHBOARD_PASSWORD を設定しなければ、このPCで動かすときと同じく、すべて運営者として開ける
// - 運営者かどうかは、/login で付けるクッキーか、Basic 認証（スクリプト用）で確かめる
// - 来た人の操作（GET 以外の呼び出し）は、ここで全部断る。費用がかかる操作も、データの変更もできない
export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // 見ている人をページに伝える（外から送られた値は使わない）
  const headers = new Headers(req.headers);
  headers.delete("x-viewer");
  const pass = (viewer: "owner" | "guest") => {
    headers.set("x-viewer", viewer);
    return NextResponse.next({ request: { headers } });
  };
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) return pass("owner");
  if (await isOwnerRequest(req, password)) return pass("owner");

  const method = req.method.toUpperCase();
  if (pathname === "/api/login" && method === "POST") return pass("guest");
  // ツールを作るルーティンの入口は、合言葉（Bearer）を付けたときだけ通す。合言葉が正しいかは、入口（/api/tool-jobs）で確かめる
  if (pathname.startsWith("/api/tool-jobs/") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  // データを作るルーティンの入口も同じ（合言葉は /api/data-jobs で確かめる）
  if (pathname.startsWith("/api/data-jobs/") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  // 設計書を書くルーティンの入口も同じ（合言葉は /api/design-jobs で確かめる）
  if (pathname.startsWith("/api/design-jobs/") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  // 見た目の練習の入口も同じ（ツールを作るルーティンが使う。合言葉は /api/practice-jobs で確かめる）
  if (pathname.startsWith("/api/practice-jobs/") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  // 案を選ぶルーティンの入口も同じ（合言葉は /api/select-jobs で確かめる）
  if (pathname.startsWith("/api/select-jobs/") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  // コードの見直しのルーティンの入口と、提案箱のルーティンが見送る入口も同じ（合言葉が正しいかは、それぞれの入口で確かめる）
  if ((pathname === "/api/code-review" || pathname === "/api/code-review/skip") && method === "POST" && (req.headers.get("authorization") ?? "").startsWith("Bearer ")) return pass("guest");
  if (method !== "GET" && method !== "HEAD") {
    return NextResponse.json({ error: "公開中のデモでは操作できません（実際の操作では、AIやAPIの費用がかかります）" }, { status: 403 });
  }
  // 開くだけで登録が走るページ（ブックマークレットの窓）と、他人のサイトの画面は、来た人には出さない
  if (pathname === "/refs/add" || pathname === "/viral/add") return NextResponse.redirect(new URL("/login", req.url));
  // 練習の見本（運営者が入れた、公開しない画像）と、練習の見本のページも出さない
  if (pathname.startsWith("/api/refs/") || pathname.startsWith("/api/game-refs/") || pathname.startsWith("/api/practice/")) return new NextResponse("公開中のデモでは表示しません", { status: 403 });
  return pass("guest");
}

async function isOwnerRequest(req: NextRequest, password: string): Promise<boolean> {
  const cookie = req.cookies.get(OWNER_COOKIE)?.value;
  if (cookie && same(cookie, await ownerToken(password))) return true;
  const user = process.env.DASHBOARD_USER || "admin";
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(header.slice(6));
  } catch {}
  const i = decoded.indexOf(":");
  return i >= 0 && same(decoded.slice(0, i), user) && same(decoded.slice(i + 1), password);
}

// 比べる時間で中身が推測されないよう、最後まで比べる
function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
