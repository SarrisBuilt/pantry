import { NextResponse } from "next/server";
import { checkDbHealth } from "@/lib/tenant";

export const dynamic = "force-dynamic";

// Liveness and database check for a container or uptime monitor. No session.
export async function GET() {
  try {
    await checkDbHealth();
    return NextResponse.json({ ok: true, db: "up" });
  } catch {
    return NextResponse.json({ ok: false, db: "down" }, { status: 503 });
  }
}
