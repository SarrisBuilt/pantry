// The guard in a real Chromium, against two servers on this machine: one stands
// for Instacart, the other for anywhere else. Skipped where the browser is not
// installed; fill-only.test.mjs covers the rest on a fake one.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { guardNavigation, guardRedirects, wasBlocked } from "./navigation-guard.mjs";

let home, away, homeUrl, awayUrl, browser, ctx, page;
/** Paths that reached the server the browser must stay away from. */
let leaked;
/** Paths that reached the allowed server. */
let served;

const listen = async (handler) => {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return [server, `http://127.0.0.1:${server.address().port}`];
};
const isAllowed = (url) => url.startsWith(`${homeUrl}/`);

before(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    if (/Executable doesn't exist/.test(err.message)) return;
    throw err;
  }
  [away, awayUrl] = await listen((req, res) => {
    leaked.push(req.url);
    res.setHeader("content-type", "text/html").end("<h1>away</h1>");
  });
  [home, homeUrl] = await listen((req, res) => {
    served.push(req.url);
    const to = { "/hop": "/final", "/leave": `${awayUrl}/leave`, "/twice": "/leave" }[req.url];
    if (to) return res.writeHead(302, { location: to }).end();
    const body = {
      "/script": `<script>location.href = "${awayUrl}/script"</script>`,
      "/popup": `<script>
        window.open("${awayUrl}/popup");
        window.open("/leave");
        window.open("/leave", "_blank", "noopener");
        window.open("/twice");
        window.open("/final");
      </script>`,
      "/parts": `<img src="${awayUrl}/image.png"><iframe src="${awayUrl}/frame"></iframe>`,
    }[req.url];
    res.setHeader("content-type", "text/html").end(`<h1>home</h1>${body ?? ""}`);
  });
});
after(async () => {
  await browser?.close();
  home?.close();
  away?.close();
});
beforeEach(async () => {
  if (!browser) return;
  leaked = [];
  served = [];
  await ctx?.close();
  ctx = await browser.newContext({ serviceWorkers: "block" });
  await guardNavigation(ctx, isAllowed);
  page = await ctx.newPage();
  await guardRedirects(page, isAllowed);
});
const inBrowser = (name, fn) => test(name, async (t) => (browser ? fn(t) : t.skip("Chromium is not installed")));

inBrowser("allowed pages and redirects between them work", async () => {
  await page.goto(`${homeUrl}/hop`);
  assert.equal(page.url(), `${homeUrl}/final`);
  assert.equal(await page.locator("h1").textContent(), "home");
});

inBrowser("a forbidden address is refused before it is contacted: direct, redirected, or after two hops", async () => {
  for (const url of [`${awayUrl}/direct`, `${homeUrl}/leave`, `${homeUrl}/twice`]) {
    await assert.rejects(page.goto(url), wasBlocked, url);
  }
  assert.deepEqual(leaked, []);
});

inBrowser("a script cannot take the page away", async () => {
  await page.goto(`${homeUrl}/script`).catch(() => {});
  await page.waitForTimeout(500);
  assert.deepEqual(leaked, []);
  assert.equal(page.url().startsWith(awayUrl), false);
});

inBrowser("popups reach nothing forbidden and are closed", async () => {
  await page.goto(`${homeUrl}/popup`);
  await page.waitForTimeout(1000);
  assert.deepEqual(leaked, [], "neither directly, nor through an allowed address that redirects");
  assert.deepEqual(served, ["/popup"], "a popup does not even get to ask the allowed server");
  // A noopener popup cannot be told from a tab of ours, so it is left, blank.
  for (const other of ctx.pages().filter((p) => p !== page)) {
    assert.equal(await other.opener(), null);
    assert.equal(/^http/.test(other.url()), false, other.url());
  }
  // Our own tab still works, and so does another one we open.
  await page.goto(`${homeUrl}/final`);
  const second = await ctx.newPage();
  await guardRedirects(second, isAllowed);
  await second.goto(`${homeUrl}/hop`);
  assert.equal(second.url(), `${homeUrl}/final`);
});

inBrowser("frames are held to the same rule, other parts of a page are not", async () => {
  await page.goto(`${homeUrl}/parts`);
  await page.waitForTimeout(300);
  assert.deepEqual(leaked, ["/image.png"]);
  assert.equal(await page.locator("h1").textContent(), "home");
});
