import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { decodePasswordHash } from "./password-hash.ts";
import { stubModules } from "./test-stubs.mjs";

stubModules({
  "next/headers": "export const cookies = null",
  "next/navigation": "export const redirect = null",
  "next/server": "export const NextResponse = { next: () => 'through', json: (_body, { status }) => status, redirect: (url) => url.pathname }",
});
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

const hash = bcrypt.hashSync("correct horse", 4);

test("the password hash is read encoded, raw or escaped, and refused when mangled", () => {
  assert.equal(decodePasswordHash(Buffer.from(hash).toString("base64url")), hash);
  assert.equal(decodePasswordHash(hash), hash);
  assert.equal(decodePasswordHash(hash.replaceAll("$", "\\$")), hash);
  // What ".env" expansion leaves of a raw hash.
  for (const bad of [undefined, "", "CHANGE_ME", hash.replace(/\$[^$]*/, ""), "correct horse"]) assert.equal(decodePasswordHash(bad), null);
});

test("credentials: both have to match, and nothing works unconfigured", async () => {
  const { verifyCredentials, authConfigError } = await import("./auth.ts");
  Object.assign(process.env, { AUTH_USERNAME: "", AUTH_PASSWORD_HASH: "", AUTH_SECRET: "short" });
  assert.equal(await verifyCredentials("", ""), false);
  assert.match(authConfigError()!, /AUTH_USERNAME/);
  Object.assign(process.env, { AUTH_USERNAME: "household", AUTH_PASSWORD_HASH: hash });
  assert.match(authConfigError()!, /at least 32 bytes/);
  process.env.AUTH_SECRET = "x".repeat(32);
  assert.equal(authConfigError(), null);
  assert.equal(await verifyCredentials("household", "correct horse"), true);
  assert.equal(await verifyCredentials("household", "wrong"), false);
  assert.equal(await verifyCredentials("someone", "correct horse"), false);
});

test("sessions need a long secret, a valid signature and a household", async () => {
  const { SignJWT } = await import("jose");
  const { readSession } = await import("./auth-edge.ts");
  const sign = (secret: string, claims: Record<string, unknown>) =>
    new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setSubject("owner").setExpirationTime("1h").sign(new TextEncoder().encode(secret));
  const good = "s".repeat(32);
  process.env.AUTH_SECRET = good;
  assert.deepEqual(await readSession(await sign(good, { householdId: 1 })), { sub: "owner", householdId: 1 });
  assert.equal(await readSession(await sign("t".repeat(32), { householdId: 1 })), null);
  assert.equal(await readSession(await sign(good, { householdId: 0 })), null);
  assert.equal(await readSession("junk"), null);
  process.env.AUTH_SECRET = "s".repeat(31);
  assert.equal(await readSession(await sign("s".repeat(31), { householdId: 1 })), null);
});

test("cookie security follows APP_URL unless overridden", async () => {
  const load = async (env: Record<string, string>) => {
    delete process.env.COOKIE_SECURE;
    delete process.env.APP_URL;
    Object.assign(process.env, env);
    const url = `./auth-edge.ts?${new URLSearchParams(env)}`;
    const m = (await import(url)) as typeof import("./auth-edge.ts");
    return [m.USE_SECURE_COOKIE, m.SESSION_COOKIE_NAME];
  };
  assert.deepEqual(await load({}), [false, "pantry_session"]);
  assert.deepEqual(await load({ APP_URL: "http://localhost:3008" }), [false, "pantry_session"]);
  assert.deepEqual(await load({ APP_URL: "https://pantry.example" }), [true, "__Host-pantry_session"]);
  assert.deepEqual(await load({ APP_URL: "https://pantry.example", COOKIE_SECURE: "0" }), [false, "pantry_session"]);
  assert.deepEqual(await load({ COOKIE_SECURE: "1" }), [true, "__Host-pantry_session"]);
});

test("only the public addresses get past the middleware without a login", async () => {
  const { middleware } = await import("../middleware.ts");
  const visit = (pathname: string) => middleware({ nextUrl: { pathname, clone: () => ({}) }, cookies: { get: () => undefined } } as never);
  for (const open of ["/login", "/api/health", "/api/cron/scout", "/api/mcp"]) assert.equal(await visit(open), "through", open);
  for (const closed of ["/api/mcp/", "/api/mcp/x", "/api/mcpx", "/api/MCP", "/api/progress"]) assert.equal(await visit(closed), 401, closed);
  for (const page of ["/", "/settings", "/recipes"]) assert.equal(await visit(page), "/login", page);
});
