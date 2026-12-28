import { jwtVerify } from "jose";

/** Secure cookies need https. COOKIE_SECURE=1 or 0 overrides what APP_URL says. */
export const USE_SECURE_COOKIE =
  process.env.COOKIE_SECURE === "1"
    ? true
    : process.env.COOKIE_SECURE === "0"
      ? false
      : (process.env.APP_URL ?? "").startsWith("https://");

// Browsers accept the __Host- prefix only on a Secure, Path=/ cookie with no
// Domain, which stops another subdomain from planting one. Over plain http
// (localhost) the prefix would make the browser drop the cookie.
export const SESSION_COOKIE_NAME = USE_SECURE_COOKIE ? "__Host-pantry_session" : "pantry_session";

export const MIN_AUTH_SECRET_BYTES = 32;

/** The signing key, or null when AUTH_SECRET is missing or too short to trust. */
export function authSecretKey(): Uint8Array | null {
  const key = new TextEncoder().encode(process.env.AUTH_SECRET ?? "");
  return key.byteLength >= MIN_AUTH_SECRET_BYTES ? key : null;
}

export type EdgeSession = {
  sub: string;
  householdId: number;
};

// Verify the session without a database, so middleware can gate every route.
export async function readSession(token: string | undefined): Promise<EdgeSession | null> {
  const key = authSecretKey();
  if (!token || !key) return null;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    const householdId = Number(payload.householdId);
    if (!Number.isSafeInteger(householdId) || householdId <= 0) return null;
    return { sub: String(payload.sub ?? ""), householdId };
  } catch {
    return null;
  }
}
