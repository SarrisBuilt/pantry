import { NextResponse, type NextRequest } from "next/server";
import { readSession, SESSION_COOKIE_NAME } from "@/lib/auth-edge";

// Everything needs a session except the login page, the health check, the price
// cron, which checks its own CRON_SECRET, and the MCP server, which checks its
// own Bearer token. No database access here.
const PUBLIC = ["/login", "/api/health", "/api/cron/scout"];
// This address only, and nothing below it.
const MCP = "/api/mcp";

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (pathname === MCP) return NextResponse.next();
  if (PUBLIC.some((p) => pathname === p || pathname.startsWith(p + "/"))) return NextResponse.next();
  if (await readSession(req.cookies.get(SESSION_COOKIE_NAME)?.value)) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  // Skip Next internals and static assets.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
