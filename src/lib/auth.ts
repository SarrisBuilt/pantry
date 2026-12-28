import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  authSecretKey,
  MIN_AUTH_SECRET_BYTES,
  readSession,
  SESSION_COOKIE_NAME,
  USE_SECURE_COOKIE,
  type EdgeSession,
} from "@/lib/auth-edge";
import { decodePasswordHash } from "@/lib/password-hash";

const SESSION_SECONDS = 60 * 60 * 24 * 30;

// Compared against when there is nothing real to compare, so that every failed
// login costs one bcrypt round. It is the hash of a discarded random string.
const DUMMY_HASH = "$2b$12$eHd6.gts2k8Ck2t2pKIMDOtj1x9SSuzHs266AgIdZn/noMEcS2jD2";

/** What is wrong with the login settings, or null when they are usable. */
export function authConfigError(): string | null {
  if (!process.env.AUTH_USERNAME) return "AUTH_USERNAME is not set";
  if (!decodePasswordHash(process.env.AUTH_PASSWORD_HASH)) return "AUTH_PASSWORD_HASH is missing or not a valid hash";
  if (!authSecretKey()) return `AUTH_SECRET must be at least ${MIN_AUTH_SECRET_BYTES} bytes`;
  return null;
}

/** Equal strings, in time that does not depend on where they differ. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

export async function verifyCredentials(username: string, plain: string): Promise<boolean> {
  const expectedUser = process.env.AUTH_USERNAME;
  const hash = decodePasswordHash(process.env.AUTH_PASSWORD_HASH);
  const userOk = Boolean(expectedUser) && safeEqual(username, expectedUser!);
  // Always run bcrypt, so a wrong username takes as long as a wrong password.
  const passwordOk = await bcrypt.compare(plain, hash ?? DUMMY_HASH);
  return userOk && hash !== null && passwordOk;
}

function sessionCookie(value: string, maxAge: number) {
  return [
    SESSION_COOKIE_NAME,
    value,
    { httpOnly: true, secure: USE_SECURE_COOKIE, sameSite: "lax", path: "/", maxAge },
  ] as const;
}

/** Sign a session bound to a household and set the cookie. */
export async function createSession(sub: string, householdId: number): Promise<void> {
  const key = authSecretKey();
  if (!key) throw new Error(`AUTH_SECRET must be at least ${MIN_AUTH_SECRET_BYTES} bytes`);
  const token = await new SignJWT({ householdId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_SECONDS}s`)
    .sign(key);
  (await cookies()).set(...sessionCookie(token, SESSION_SECONDS));
}

export async function destroySession(): Promise<void> {
  // Expire through set() with the full attributes: cookies().delete() sends no
  // Secure attribute, and browsers ignore that for a __Host- cookie.
  (await cookies()).set(...sessionCookie("", 0));
}

export async function getSession(): Promise<EdgeSession | null> {
  return readSession((await cookies()).get(SESSION_COOKIE_NAME)?.value);
}

/** Guard for server components and actions: redirects to /login without a session. */
export async function requireSession(): Promise<EdgeSession> {
  const session = await getSession();
  if (!session) redirect("/login");
  return session;
}
