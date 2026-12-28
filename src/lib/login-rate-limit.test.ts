import { test } from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-stubs.mjs";

stubModules({ "next/headers": "export const headers = null" });
const { extractClientIp, loginLockRemaining, recordLoginAttempt, recordLoginSuccess } = await import("./login-rate-limit.ts");

const from = (trustProxy: string | undefined, sent: Record<string, string>) =>
  extractClientIp(trustProxy, (name) => new Headers(sent).get(name));
const both = { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "6.6.6.6, 2.2.2.2" };

test("without a named proxy both headers are ignored", () => {
  for (const off of [undefined, "", "0", "off", "false", "1", "true", "cloudflare,xff"]) assert.equal(from(off, both), "direct", String(off));
});

test("xff uses only the right-most hop, and ignores a forged cf-connecting-ip", () => {
  assert.equal(from("xff", both), "2.2.2.2");
  assert.equal(from(" XFF ", { "x-forwarded-for": "2.2.2.2" }), "2.2.2.2");
  assert.equal(from("xff", { "cf-connecting-ip": "1.1.1.1" }), "direct");
  assert.equal(from("xff", { "x-forwarded-for": "6.6.6.6, " }), "direct");
});

test("cloudflare uses only cf-connecting-ip, and ignores x-forwarded-for", () => {
  for (const name of ["cloudflare", "cf", "Cloudflare"]) {
    assert.equal(from(name, both), "1.1.1.1");
    assert.equal(from(name, { "x-forwarded-for": "2.2.2.2" }), "direct");
  }
});

test("eight attempts lock the key; success clears it", () => {
  for (let i = 0; i < 7; i++) recordLoginAttempt("a");
  assert.equal(loginLockRemaining("a"), 0);
  recordLoginAttempt("a");
  assert.ok(loginLockRemaining("a") > 890);
  assert.equal(loginLockRemaining("b"), 0);
  recordLoginAttempt("b");
  recordLoginSuccess("b");
  for (let i = 0; i < 7; i++) recordLoginAttempt("b");
  assert.equal(loginLockRemaining("b"), 0);
});
