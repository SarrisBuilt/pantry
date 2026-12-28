import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getProgress } from "@/lib/progress";

export const dynamic = "force-dynamic";

// Polled by the pages while a browser run is going.
export async function GET() {
  if (!(await getSession())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json(getProgress(), { headers: { "cache-control": "no-store" } });
}
