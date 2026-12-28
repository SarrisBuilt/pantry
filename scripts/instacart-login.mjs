#!/usr/bin/env node
// Log into Instacart by hand, once, and again whenever the session expires.
//
// Opens a visible browser on the profile the cart filler uses. You log in
// yourself (email, text code, captcha), then press Enter here. Needs a display;
// on a server use scripts/instacart-import-cookies.mjs instead.
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { BROWSER_ARGS, BROWSER_USER_AGENT, resolveProfileDir, withBrowserProfileLock } from "../src/lib/browser-lock.mjs";
import { loadEnv } from "./load-env.mjs";

loadEnv(".env");

try {
  await withBrowserProfileLock("instacart:login", async () => {
    const ctx = await chromium.launchPersistentContext(resolveProfileDir(), {
      headless: false,
      viewport: { width: 1280, height: 900 },
      userAgent: BROWSER_USER_AGENT,
      // Forwarded displays (ssh -X) have no GPU and render blank without this.
      args: [...BROWSER_ARGS, "--ozone-platform-hint=auto", "--disable-gpu"],
    });
    try {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto("https://www.instacart.com/", { waitUntil: "domcontentloaded" });
      console.log("\n  A browser window opened.");
      console.log("  1. Log into Instacart and choose your delivery address, so your stores show up.");
      console.log("  2. Open one of your stores once to confirm it loads.");
      console.log("  3. Come back here and press Enter to save the session.\n");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      await rl.question("Press Enter once you are logged in... ");
      rl.close();
    } finally {
      await ctx.close();
    }
  });
  console.log(`\n  Session saved to ${resolveProfileDir()}\n`);
} catch (err) {
  console.error(`\n  ${err.message}\n`);
  process.exitCode = 1;
}
