import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { requestCancel } from "@/lib/progress";

export const dynamic = "force-dynamic";

// The Cancel button. Sets a flag the run checks between items; it stops there
// and leaves every cart as it is.
export async function POST() {
  if (!(await getSession())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ accepted: requestCancel() }, { headers: { "cache-control": "no-store" } });
}
