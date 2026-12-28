#!/usr/bin/env node
// Import an Instacart session from a cookie export. No display needed, so this
// is the way to log in on a server or in Docker.
//
//   1. In a browser where you are logged into instacart.com, install a cookie
//      export extension such as Cookie-Editor and export the site's cookies as
//      JSON.
//   2. Save the file as data/instacart-cookies.json (or pass a path).
//   3. Run: npm run instacart:import [-- path/to/cookies.json]
//   4. Delete the file. It is as good as your password.
//
// Run it again whenever the session expires.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import {
  BROWSER_ARGS,
  BROWSER_USER_AGENT,
  resolveDataDir,
  resolveProfileDir,
  withBrowserProfileLock,
} from "../src/lib/browser-lock.mjs";
import { isAllowedInstacartPageUrl } from "../src/lib/instacart-url.mjs";
import { guardNavigation } from "../src/lib/navigation-guard.mjs";
import { loadEnv, ROOT } from "./load-env.mjs";

loadEnv(".env");

const FILE_NAME = "instacart-cookies.json";
const SAME_SITE = { no_restriction: "None", none: "None", strict: "Strict" };

// Cookie-Editor (or similar) entry to Playwright's shape. Host-only cookies,
// which include the __Host- ones, must be set by url: Chromium rejects them
// with a domain.
function toPlaywrightCookie(c) {
  const out = {
    name: c.name,
    value: c.value,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: SAME_SITE[String(c.sameSite || "").toLowerCase()] ?? "Lax",
  };
  if (!c.session && (c.expirationDate || c.expires)) out.expires = Math.round(c.expirationDate || c.expires);
  const cookiePath = c.path?.startsWith("/") ? c.path : "/";
  if (c.hostOnly || /^__Host-/.test(c.name)) out.url = `https://${c.domain.replace(/^\./, "")}${cookiePath}`;
  else Object.assign(out, { domain: c.domain, path: cookiePath });
  return out;
}

async function readCookies() {
  const file = process.argv[2]
    ? path.resolve(process.argv[2])
    : [path.join(resolveDataDir(), FILE_NAME), path.join(ROOT, FILE_NAME)].find(existsSync);
  if (!file || !existsSync(file)) {
    throw new Error(`No cookie file. Export your instacart.com cookies as JSON and save them as ${path.join(resolveDataDir(), FILE_NAME)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error("The cookie file is not valid JSON. Export the cookies again, as JSON.");
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.cookies;
  const cookies = (Array.isArray(list) ? list : [])
    .filter((c) => c?.name && typeof c.domain === "string" && /(^|\.)instacart\.com$/i.test(c.domain))
    .map(toPlaywrightCookie);
  if (cookies.length === 0) throw new Error("The file holds no instacart.com cookies.");
  return cookies;
}

try {
  const cookies = await readCookies();
  console.log(`  Importing ${cookies.length} instacart.com cookies...`);
  await withBrowserProfileLock("instacart:import", async () => {
    const ctx = await chromium.launchPersistentContext(resolveProfileDir(), {
      headless: true,
      userAgent: BROWSER_USER_AGENT,
      args: BROWSER_ARGS,
      serviceWorkers: "block",
    });
    try {
      await guardNavigation(ctx);
      await ctx.addCookies(cookies);
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto("https://www.instacart.com/", { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
      const loggedOut =
        !isAllowedInstacartPageUrl(page.url()) ||
        /\/login|\/signup|accounts\./i.test(page.url()) ||
        // Visible, not just present: the page keeps a hidden one for small screens.
        (await page.locator('a:has-text("Log in"), button:has-text("Log in")').first().isVisible().catch(() => false));
      if (loggedOut) {
        throw new Error("The cookies were imported, but Instacart still looks logged out. Export them while logged in, including the httpOnly ones.");
      }
    } finally {
      await ctx.close();
    }
  });
  console.log("\n  Logged in. The cart filler is ready. Delete the cookie file now.\n");
} catch (err) {
  console.error(`\n  ${err.message}\n`);
  process.exitCode = 1;
}
