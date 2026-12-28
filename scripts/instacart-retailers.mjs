#!/usr/bin/env node
// Lists every store Instacart offers at your account's address, with the exact
// slug to enter in Stores & Settings. Read-only.
//
//   npm run instacart:retailers [-- filter]
import { chromium } from "playwright";
import { BROWSER_ARGS, BROWSER_USER_AGENT, resolveProfileDir, withBrowserProfileLock } from "../src/lib/browser-lock.mjs";
import { isAllowedInstacartPageUrl, isValidStoreSlug } from "../src/lib/instacart-url.mjs";
import { guardNavigation } from "../src/lib/navigation-guard.mjs";
import { loadEnv } from "./load-env.mjs";

loadEnv(".env");

const filter = (process.argv[2] || "").toLowerCase();
/** slug -> name */
const found = new Map();

async function harvest(page) {
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="/store/"]'), (a) => ({
      slug: a.getAttribute("href")?.match(/\/store\/([^/?#]+)/)?.[1] ?? "",
      label: (a.getAttribute("aria-label") || a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80),
    })),
  );
  for (const { slug, label } of links) if (isValidStoreSlug(slug) && !found.get(slug)) found.set(slug, label);
}

try {
  await withBrowserProfileLock("instacart:retailers", async () => {
    const ctx = await chromium.launchPersistentContext(resolveProfileDir(), {
      headless: true,
      userAgent: BROWSER_USER_AGENT,
      viewport: { width: 1440, height: 900 },
      args: BROWSER_ARGS,
      serviceWorkers: "block",
    });
    try {
      await guardNavigation(ctx);
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      for (const url of ["https://www.instacart.com/store/retailers", "https://www.instacart.com/store"]) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForTimeout(4000);
          if (!isAllowedInstacartPageUrl(page.url())) throw new Error("left instacart.com");
          // The list renders as it is scrolled.
          for (let i = 0; i < 6; i++) {
            await page.mouse.wheel(0, 1500);
            await page.waitForTimeout(700);
          }
          await harvest(page);
        } catch (err) {
          console.error(`  (${url}: ${err.message.split("\n")[0]})`);
        }
      }
    } finally {
      await ctx.close();
    }
  });
  const rows = [...found].filter(([slug, label]) => !filter || slug.includes(filter) || label.toLowerCase().includes(filter)).sort();
  console.log(`${rows.length} store(s)${filter ? ` matching "${filter}"` : ""}:`);
  for (const [slug, label] of rows) console.log(`  ${slug.padEnd(32)} ${label}`);
  if (found.size === 0) console.log("  None found. Log in first: npm run instacart:login or npm run instacart:import");
} catch (err) {
  console.error(`\n  ${err.message}\n`);
  process.exitCode = 1;
}
