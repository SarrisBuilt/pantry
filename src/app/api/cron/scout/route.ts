import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { scoutPricesForHousehold, PRICE_MAX_AGE_MS } from "@/lib/scout";
import { DEFAULT_HOUSEHOLD_ID } from "@/lib/tenant";
import { startProgress, updateProgress, endProgress, acquireBotLock, releaseBotLock, isCancelRequested } from "@/lib/progress";

export const dynamic = "force-dynamic";
// Reading every price can take a while when all of them are stale.
export const maxDuration = 3600;

function authorized(req: Request): boolean {
  const expected = Buffer.from(process.env.CRON_SECRET ?? "", "utf8");
  const given = Buffer.from(req.headers.get("x-cron-secret") ?? "", "utf8");
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

// Nightly price refresh, called by any scheduler:
//   curl -X POST -H "x-cron-secret: $CRON_SECRET" http://localhost:3008/api/cron/scout
// Off until CRON_SECRET is set. It gives way when a run is already using the
// browser. Every query runs inside the household's scope.
export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!acquireBotLock()) return NextResponse.json({ error: "busy; skipped" }, { status: 409 });
  try {
    startProgress("scout", "nightly price refresh", { phase: "Checking prices", phaseCount: 1 });
    const summary = await scoutPricesForHousehold(DEFAULT_HOUSEHOLD_ID, {
      maxAgeMs: PRICE_MAX_AGE_MS,
      onProgress: updateProgress,
      isCancelled: isCancelRequested,
    });
    return NextResponse.json({ ok: true, summary });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: code === "PROFILE_LOCKED" ? 409 : 500 },
    );
  } finally {
    releaseBotLock();
    endProgress();
  }
}
