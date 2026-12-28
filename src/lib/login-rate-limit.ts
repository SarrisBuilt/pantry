import "server-only";
import { headers } from "next/headers";

// In-process login throttle and lockout, keyed by client address.
// SHORTCUT: an in-memory map; back it with Postgres if the app ever runs as
// more than one process.

type Bucket = { fails: number; first: number; lockedUntil: number };
const buckets = new Map<string, Bucket>();

const MAX_FAILS = 8; // attempts allowed inside the window before lockout
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;

/**
 * The visitor's address, from the ONE header that TRUST_PROXY names, or
 * "direct". A proxy vouches only for the header it writes itself and passes any
 * other through as the client sent it, so trusting two would let a client pick
 * a new address with every guess and never be locked out.
 */
export function extractClientIp(trustProxy: string | undefined, getHeader: (name: string) => string | null): string {
  switch (trustProxy?.trim().toLowerCase()) {
    case "cloudflare":
    case "cf":
      return getHeader("cf-connecting-ip")?.trim() || "direct";
    case "xff":
      // The right-most hop was written by our own proxy; the rest by the client.
      return getHeader("x-forwarded-for")?.split(",").pop()?.trim() || "direct";
    default:
      return "direct";
  }
}

export async function clientIp(): Promise<string> {
  const h = await headers();
  return extractClientIp(process.env.TRUST_PROXY, (name) => h.get(name));
}

/** Seconds left on a lockout, or 0 when an attempt is allowed. */
export function loginLockRemaining(key: string): number {
  const b = buckets.get(key);
  return b && b.lockedUntil > Date.now() ? Math.ceil((b.lockedUntil - Date.now()) / 1000) : 0;
}

/**
 * Count an attempt BEFORE checking the password, so a burst of parallel
 * guesses cannot all slip in ahead of the first failure being recorded.
 */
export function recordLoginAttempt(key: string): void {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.lockedUntil <= now && now - b.first > WINDOW_MS) buckets.delete(k);
  const b = buckets.get(key) ?? { fails: 0, first: now, lockedUntil: 0 };
  b.fails += 1;
  if (b.fails >= MAX_FAILS) b.lockedUntil = now + LOCK_MS;
  buckets.set(key, b);
}

export function recordLoginSuccess(key: string): void {
  buckets.delete(key);
}
