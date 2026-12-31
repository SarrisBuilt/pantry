// Instacart cart filler. Drives a logged-in PERSISTENT Chromium profile (see
// scripts/instacart-login.mjs and scripts/instacart-import-cookies.mjs) to find
// each item in a store's Instacart storefront and add it to that store's cart.
//
// FILL-ONLY. Nothing here opens checkout, pays, places an order or removes
// anything from a cart. It leaves a filled cart for a person to review.
//
// Pure ESM (no Next or TypeScript) so it runs from the app and from scripts.
// Selectors have several fallbacks because Instacart's page structure shifts;
// set INSTACART_DIAG=1 to save a screenshot of each miss under DATA_DIR/diag.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import {
  BROWSER_ARGS,
  BROWSER_USER_AGENT,
  resolveDiagDir,
  resolveProfileDir,
  withBrowserProfileLock,
} from "./browser-lock.mjs";
import {
  isAllowedInstacartPageUrl,
  isValidStoreSlug,
  parseInstacartProductUrl,
  productUrlForStore,
} from "./instacart-url.mjs";
import { guardNavigation, guardRedirects, wasBlocked } from "./navigation-guard.mjs";

// Ways to find the "Add" button inside a product card, tried in order.
const ADD_SELECTORS = [
  'button[aria-label^="Add"]',
  'button[data-testid="addItemButton"]',
  'button[data-testid="addItemButtonExpanding"]',
  'button:has-text("Add")',
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

const storefrontUrl = (slug) => `https://www.instacart.com/store/${slug}/storefront`;

function assertSlug(slug) {
  if (!isValidStoreSlug(slug)) throw codedError("BAD_SLUG", `"${slug}" is not a valid Instacart store slug`);
}

// The only place a browser is launched: always under the cross-process profile
// lock, with the navigation guard on before anything is opened, and always closed
// before the lock is released.
async function withBrowser(owner, opts, fn) {
  const headless = opts.headless ?? process.env.INSTACART_HEADLESS !== "false";
  return withBrowserProfileLock(owner, async () => {
    const ctx = await chromium.launchPersistentContext(resolveProfileDir(), {
      headless,
      viewport: { width: 1280, height: 900 },
      userAgent: BROWSER_USER_AGENT,
      args: BROWSER_ARGS,
      serviceWorkers: "block",
    });
    try {
      await guardNavigation(ctx);
      return await fn(ctx);
    } finally {
      await ctx.close().catch(() => {});
    }
  });
}

const firstPage = async (ctx) => ctx.pages()[0] ?? (await ctx.newPage());

const leftInstacart = () =>
  codedError("UNEXPECTED_HOST", "The browser was sent to a page outside Instacart, so this step was stopped");

function assertOnInstacart(page) {
  if (!isAllowedInstacartPageUrl(page.url())) throw leftInstacart();
}

// The only place a page is navigated. The guard refuses any other site before it
// is contacted; the check afterwards is there in case something gets past it.
async function visit(page, url) {
  if (!isAllowedInstacartPageUrl(url)) throw codedError("BAD_URL", "Refusing to open a page outside Instacart");
  await guardRedirects(page);
  try {
    await page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (err) {
    throw wasBlocked(err) ? leftInstacart() : err;
  }
  assertOnInstacart(page);
}

// Call once a page has settled: script redirects happen after the first load.
async function assertReady(page) {
  assertOnInstacart(page);
  if (await isLoggedOut(page)) {
    throw codedError("NEEDS_AUTH", "Instacart session expired; log in again (npm run instacart:login or instacart:import)");
  }
}

async function isLoggedOut(page) {
  const url = page.url();
  if (/\/login|\/signup|accounts\.instacart/i.test(url)) return true;
  // A logged-out storefront shows a prominent "Log in" affordance.
  const loginBtn = page.locator('a:has-text("Log in"), button:has-text("Log in")').first();
  return (await loginBtn.count()) > 0 && (await loginBtn.isVisible().catch(() => false));
}

// Screenshot of a miss, only when asked for: pages show the account's address.
async function dumpDiag(page, tag) {
  if (process.env.INSTACART_DIAG !== "1") return;
  try {
    await mkdir(resolveDiagDir(), { recursive: true });
    await page.screenshot({ path: join(resolveDiagDir(), `${tag}.png`), fullPage: false });
  } catch {
    /* diagnostics never fail a run */
  }
}

// Read the live cart item count from the "View Cart. Items in cart: N" control.
// This is our source of truth that an Add actually persisted server-side.
async function getCartCount(page) {
  const btn = page.locator('[aria-label*="Items in cart"]').first();
  if ((await btn.count()) === 0) return null;
  const label = (await btn.getAttribute("aria-label")) || "";
  const m = label.match(/Items in cart:\s*(\d+)/i);
  return m ? Number(m[1]) : null;
}

// Significant words of an item name, for matching a product card to the query.
function nameTokens(name) {
  return (name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);
}

// The words that say what a product is, without its numbers and package units.
const UNIT_WORDS = new Set(["count", "pack", "packs", "gal", "lbs", "each"]);
const productWords = (text) => nameTokens(text).filter((t) => !/^\d+$/.test(t) && !UNIT_WORDS.has(t));

// Is the open page really the pinned product, at this store? Everything has to
// agree, and whatever cannot be read counts as a no: a redirect to a similar
// product, or to the same one at another store, must never be bought or priced
// in its place. `unavailable` marks an answer about the product, as opposed to a
// page that could not be read this time.
async function verifyPinnedProductPage(page, pinnedUrl, slug, itemName) {
  const no = (reason) => ({ ok: false, unavailable: true, reason });
  const unclear = (reason) => ({ ok: false, unavailable: false, reason });
  const want = parseInstacartProductUrl(pinnedUrl);
  const got = parseInstacartProductUrl(page.url());
  if (!want.ok || !got.ok) return no("the saved link does not open a product page at this store");
  if (got.productId !== want.productId) return no("the saved link opens a different product");
  if (got.retailerSlug !== slug) {
    return got.retailerSlug
      ? no(`the saved link opens another store (${got.retailerSlug})`)
      : unclear("the page does not say which store it is for");
  }

  const title = ((await page.locator("h1").first().textContent({ timeout: 5000 }).catch(() => "")) || "").trim();
  if (!title) return unclear("the product name on the page could not be read");

  const shown = title.toLowerCase();
  // The link's own words are the best evidence; one shared word such as "milk"
  // is not enough. A link without words leaves only the name on the list.
  const linkWords = productWords(pinnedUrl.match(/\/products\/\d+-([^/?#]+)/)?.[1]);
  const listWords = productWords(itemName);
  const matches = linkWords.length
    ? linkWords.filter((w) => shown.includes(w)).length / linkWords.length >= 0.6
    : listWords.length === 0 || listWords.some((w) => shown.includes(w));
  return matches ? { ok: true, title } : no(`the page shows "${title.slice(0, 60)}", not the saved product`);
}

// Search results lead with sponsored/"featured" cards that can be a totally
// different product (searching "tomato" surfaced a ground-beef promo as the
// first Add button). So never take the first Add blindly: require the button's
// aria-label (or its product card's text) to contain a word of the item name.
async function findMatchingAdd(page, name) {
  const toks = nameTokens(name);
  let firstVisible = null;
  for (const sel of ADD_SELECTORS) {
    const locs = page.locator(sel);
    const n = Math.min(await locs.count(), 24);
    for (let i = 0; i < n; i++) {
      const btn = locs.nth(i);
      if (!(await btn.isVisible().catch(() => false))) continue;
      if (!firstVisible) firstVisible = btn;
      if (toks.length === 0) return { btn, matched: true };
      const label = ((await btn.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
      if (toks.some((t) => label.includes(t))) return { btn, matched: true };
      // Bare "Add" buttons carry no product in the label; read the card around it.
      if (!label || label === "add") {
        const cardText = await btn
          .evaluate((el) => {
            const card = el.closest('li, article, [role="group"], [data-testid*="item"], [data-testid*="product"]');
            return card ? (card.textContent || "").slice(0, 400) : "";
          })
          .catch(() => "");
        if (toks.some((t) => cardText.toLowerCase().includes(t))) return { btn, matched: true };
      }
    }
  }
  return firstVisible ? { btn: firstVisible, matched: false } : null;
}

// A search result that's ALREADY in the cart renders a quantity stepper where
// its Add button would be: findMatchingAdd sees nothing and the item used to
// be reported as a failure. A token-matched stepper means it's staged already.
async function findMatchingStepper(page, name) {
  const toks = nameTokens(name);
  if (toks.length === 0) return null;
  const steppers = page.locator(
    'button[aria-label*="ncrement"], button[aria-label*="ncrease"], button[aria-label*="ecrement"], button[aria-label*="emove"]',
  );
  const n = Math.min(await steppers.count(), 24);
  for (let j = 0; j < n; j++) {
    const s = steppers.nth(j);
    if (!(await s.isVisible().catch(() => false))) continue;
    const label = ((await s.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
    if (toks.some((t) => label.includes(t))) return s;
  }
  return null;
}

// Instacart renders key controls twice (sticky header + detail panel) and the
// first DOM match is often the hidden one; .first() alone is a trap. Walk the
// matches and return the first VISIBLE element, or null.
async function firstVisible(locator, cap = 10) {
  const n = Math.min(await locator.count(), cap);
  for (let i = 0; i < n; i++) {
    const el = locator.nth(i);
    if (await el.isVisible().catch(() => false)) return el;
  }
  return null;
}

// On a pinned product page the in-cart control is a "N in cart" qty DROPDOWN
// (no +/- steppers), and the header cart badge counts DISTINCT items, so
// stepper-and-badge logic can never set a quantity here. Drive the dropdown:
// read current units, open it, pick the option matching the wanted qty, and
// verify the combobox text. Only ever RAISES the quantity: units someone already
// put in the cart are never taken out. Returns the resulting unit count, or null
// if the control isn't present.
async function setPinnedQty(page, qty) {
  const readUnits = async () => {
    const sel = await firstVisible(page.locator('[data-testid="select-button"]'));
    if (!sel) return { sel: null, units: null };
    const m = ((await sel.textContent().catch(() => "")) || "").match(/(\d+)\s*in cart/i);
    return { sel, units: m ? Number(m[1]) : null };
  };
  // The Add CTA morphs into the "N in cart" combobox ASYNCHRONOUSLY after the
  // add persists; asking immediately finds nothing and the qty silently stayed
  // 1 (the "cart shows 1 ct" bug). Poll for the control before giving up.
  let sel = null;
  let units = null;
  const appear = Date.now() + 8000;
  while (Date.now() < appear) {
    ({ sel, units } = await readUnits());
    if (sel && units != null) break;
    await sleep(500);
  }
  if (!sel || units == null) return null;
  if (units >= qty) return units;

  // Open the dropdown and pick the quantity; one full retry if the listbox
  // didn't render in time.
  let opt = null;
  for (let attempt = 0; attempt < 2 && !opt; attempt++) {
    await sel.click({ timeout: 6000 }).catch(() => {});
    await sleep(1000);
    // Options render as a listbox; labels are the bare number ("6").
    opt =
      (await firstVisible(page.getByRole("option", { name: new RegExp(`^\\s*${qty}\\b`) }), 30)) ??
      (await firstVisible(page.locator('[role="listbox"] >> text=/^\\s*' + qty + '\\s*$/'), 30));
    if (!opt) {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(600);
    }
  }
  if (!opt) return units;
  await opt.click({ timeout: 6000 }).catch(() => {});

  // Verify the combobox reflects the new quantity.
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const after = await readUnits();
    if (after.units === qty) return qty;
    await sleep(500);
  }
  return (await readUnits()).units;
}

// The cart badge updates asynchronously and 1.5s was often not enough; a
// successful add got reported as "cart count did not increase". Poll instead.
async function waitForCountIncrease(page, prev, timeoutMs = 9000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = await getCartCount(page);
    if (now != null && prev != null && now > prev) return now;
    if (now != null && prev == null) return now;
    await sleep(500);
  }
  return null;
}

async function addOneItem(page, slug, line, diagTag) {
  // A saved link that is not a clean Instacart product link is refused, never
  // quietly replaced by a name search that could add a different product.
  const pinnedUrl = line.externalRef ? productUrlForStore(line.externalRef, slug) : null;
  if (line.externalRef && !pinnedUrl) {
    return { name: line.name, added: false, reason: "the saved link is not a valid Instacart product link" };
  }
  await visit(
    page,
    pinnedUrl ?? `https://www.instacart.com/store/${slug}/search/${encodeURIComponent(line.name)}`,
  );
  // Wait for the element we actually read next instead of networkidle:
  // Instacart's analytics beacons keep the network busy forever, so the old
  // networkidle wait burned its full 20s on nearly every product page.
  if (pinnedUrl) {
    await page.waitForSelector("h1", { timeout: 15000 }).catch(() => {});
    // CTA / qty combobox / OOS badge hydrate just after the title.
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const ready =
        (await page.locator('[data-testid="submit-button"], [data-testid="select-button"]').count()) > 0 ||
        (await page.getByText(/^\s*out of stock\s*$/i).count()) > 0;
      if (ready) break;
      await sleep(250);
    }
  } else {
    await page.waitForSelector('button[aria-label*="Add" i]', { timeout: 15000 }).catch(() => {});
    await sleep(400);
  }

  await assertReady(page);

  let addBtn = null;
  if (pinnedUrl) {
    // Product detail page. Its own CTA is `data-testid="submit-button"`
    // ("Add to cart", NO aria-label), while the related-items carousel below
    // is full of `aria-label^="Add"` buttons for other products (first one
    // observed: ground beef, on a tomato page). Only the detail CTA is safe.
    // First confirm the page really is the pinned product.
    const check = await verifyPinnedProductPage(page, pinnedUrl, slug, line.name);
    if (!check.ok) {
      await dumpDiag(page, `pinmismatch-${diagTag}`);
      return { name: line.name, added: false, reason: check.reason };
    }
    // Already in the cart from a previous run: the CTA reads "N in cart"
    // instead of "Add to cart" (clicking it opens a qty dropdown, the cart
    // count never rises, and the item used to be reported as a failure).
    // (It's a combobox with data-testid "select-button", not a role=button.)
    const inCart = await firstVisible(
      page.locator('[data-testid="select-button"], button').filter({ hasText: /\d+\s*in cart/i }),
    );
    if (inCart) {
      // Already there: top the quantity up to what the list wants.
      const units = await setPinnedQty(page, Math.max(1, line.qty || 1));
      return { name: line.name, added: true, qty: units ?? line.qty, alreadyInCart: true };
    }
    // A pinned product can be out of stock at this store: no CTA exists and
    // that's a real availability gap, not a bot failure. Say so. Match the
    // standalone badge only: "If out of stock, replace with best match" (the
    // substitution preference row) contains the same words in a sentence.
    const oos = await firstVisible(page.getByText(/^\s*out of stock\s*$/i));
    if (oos) {
      await dumpDiag(page, `oos-${diagTag}`);
      return { name: line.name, added: false, reason: "out of stock at this store" };
    }
    addBtn = await firstVisible(
      page.locator('[data-testid="submit-button"], button:has-text("Add to cart")'),
    );
  } else {
    // Search page: demand a name match and refuse to guess (better a miss
    // than a wrong item).
    const found = await findMatchingAdd(page, line.name);
    if (!found?.btn || !found.matched) {
      // No matching Add, but a matching stepper means it's already in the
      // cart from a previous run. That's success, not a miss.
      const stepper = await findMatchingStepper(page, line.name);
      if (stepper) {
        return { name: line.name, added: true, qty: line.qty, alreadyInCart: true };
      }
      await dumpDiag(page, `nomatch-${diagTag}`);
      return { name: line.name, added: false, reason: "no result matching item name" };
    }
    addBtn = found.btn;
  }

  if (!addBtn) {
    await dumpDiag(page, `miss-${diagTag}`);
    return { name: line.name, added: false, reason: "no add button found" };
  }

  const qty = Math.max(1, line.qty || 1);
  // The badge can hydrate after the buttons. Reading it too early would count
  // items that were already in the cart as this one arriving.
  await page.waitForSelector('[aria-label*="Items in cart"]', { timeout: 5000 }).catch(() => {});
  const before = await getCartCount(page);

  // Click Add and VERIFY the cart count rose: clicking a button is not proof
  // the item persisted. Second attempt force-clicks: tooltips/promo bubbles
  // sit over buttons and make a normal (actionability-checked) click time out.
  let added = 0;
  for (let attempt = 0; attempt < 2 && added < 1; attempt++) {
    const prev = (await getCartCount(page)) ?? before ?? 0;
    // The first click may have landed after we stopped waiting for it.
    if (attempt > 0 && before != null && prev > before) {
      added = 1;
      break;
    }
    try {
      await addBtn.click({ timeout: 8000, force: attempt > 0 });
    } catch {
      continue;
    }
    const now = await waitForCountIncrease(page, prev);
    if (now != null && now > prev) added = now - prev;
  }

  if (added < 1) {
    await dumpDiag(page, `noadd-${diagTag}`);
    return { name: line.name, added: false, reason: "cart count did not increase" };
  }

  // Bump to the requested quantity.
  if (pinnedUrl) {
    // The Add turned into a "N in cart" qty dropdown: drive it directly.
    if (qty > 1) {
      const units = await setPinnedQty(page, qty);
      return { name: line.name, added: true, qty: units ?? 1, cartCount: await getCartCount(page) };
    }
  } else {
    // Search card: +/- steppers replace the Add button. The header badge only
    // counts distinct items, so increments can't be verified through it;
    // best-effort clicks with settle pauses. Prefer a stepper labeled with
    // the item's name; no `Add`-button fallback (wrong-product risk).
    const toks = nameTokens(line.name);
    let units = 1;
    for (; units < qty; units++) {
      const steppers = page.locator('button[aria-label*="ncrement"], button[aria-label*="ncrease"]');
      let inc = null;
      const n = Math.min(await steppers.count(), 24);
      for (let j = 0; j < n; j++) {
        const s = steppers.nth(j);
        const label = ((await s.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
        if (toks.some((t) => label.includes(t))) {
          inc = s;
          break;
        }
      }
      if (!inc) break;
      const clicked = await inc.click({ timeout: 6000 }).then(() => true, () => false);
      if (!clicked) break;
      await sleep(900);
    }
    return { name: line.name, added: true, qty: units, cartCount: await getCartCount(page) };
  }

  const finalCount = await getCartCount(page);
  return { name: line.name, added: true, qty, cartCount: finalCount };
}

// Progress callback plumbing: callers pass opts.onProgress to surface live
// status in the UI. Never let a reporting error kill the bot run.
function progressReporter(opts) {
  return (info) => {
    try {
      opts.onProgress?.(info);
    } catch {
      /* reporting only */
    }
  };
}

// Cooperative cancel: callers pass opts.isCancelled (polled between items so
// the bot is never interrupted mid-click). A throwing callback never cancels.
function wantsCancel(opts) {
  try {
    return opts.isCancelled?.() === true;
  } catch {
    return false;
  }
}

// Storefront warm-up. The cart badge appearing is the "page is interactive"
// signal; networkidle never fires reliably on Instacart because its analytics
// keep the network busy.
async function openStoreReady(page, slug) {
  await visit(page, storefrontUrl(slug));
  await page.waitForSelector('[aria-label*="Items in cart"]', { timeout: 15000 }).catch(() => {});
  await assertReady(page);
}

// One store's add loop + retry pass, on an already-open page. results[i] always
// belongs to lines[i]. On cancel it stops before the next item: results is then
// shorter than lines, and everything already in the cart is left there.
async function stageStoreLines(page, slug, lines, out, { onDetail, onItemDone, isCancelled }) {
  const { results } = out;
  for (let i = 0; i < lines.length; i++) {
    if (isCancelled()) {
      out.cancelled = true;
      break;
    }
    onDetail?.(`adding ${lines[i].name}`, i);
    try {
      results.push(await addOneItem(page, slug, lines[i], `${slug}-${i}`));
    } catch (e) {
      if (e.code === "NEEDS_AUTH") throw e;
      results.push({ name: lines[i].name, added: false, reason: e.message });
    }
    onItemDone?.();
  }
  // Second chance for misses: a fresh navigation clears most transient
  // failures (slow hydration, stray overlays). Out-of-stock stays failed.
  for (let i = 0; i < results.length && !out.cancelled; i++) {
    const r = results[i];
    if (r.added || /out of stock/i.test(r.reason || "")) continue;
    if (isCancelled()) {
      out.cancelled = true;
      break;
    }
    onDetail?.(`retrying ${r.name}`, i);
    try {
      const again = await addOneItem(page, slug, lines[i], `${slug}-retry-${i}`);
      if (again.added) results[i] = again;
    } catch (e) {
      if (e.code === "NEEDS_AUTH") throw e;
    }
  }
}

// Open the cart drawer from its own button. A control that mentions checkout is
// never clicked, whatever else its label says.
async function openCartDrawer(page) {
  const rx = /^cart$|view cart|your cart|cart \(/i;
  const tries = [
    page.getByRole("button", { name: rx }),
    page.getByRole("link", { name: rx }),
    page.locator('button, a[role="button"], [role="button"]').filter({ hasText: rx }),
  ];
  for (const loc of tries) {
    const el = await firstVisible(loc);
    if (!el) continue;
    const label = `${(await el.getAttribute("aria-label").catch(() => "")) || ""} ${(await el.textContent().catch(() => "")) || ""}`;
    if (/check\s?out|place (your )?order/i.test(label)) continue;
    if (await el.click({ timeout: 8000 }).then(() => true, () => false)) return true;
  }
  return false;
}

// Read-only: the open cart drawer's subtotal and text. Never clicks or
// navigates. Without a recognizable drawer the text is "", which callers treat
// as "could not read the cart", not as an empty cart.
async function readCartSummary(page, tag) {
  await dumpDiag(page, tag);
  return page.evaluate(() => {
    const rx = /subtotal[\s\S]{0,24}?\$\s?([0-9][0-9,]*\.[0-9]{2})/i;
    const texts = Array.from(
      document.querySelectorAll('[role="dialog"], [aria-label*="cart" i], [data-testid*="cart" i], aside'),
    )
      .filter((el) => !el.closest("button, a, nav, header"))
      .map((el) => el.innerText || "");
    const drawer =
      texts.filter((t) => rx.test(t)).sort((a, b) => b.length - a.length)[0] ??
      texts.sort((a, b) => b.length - a.length)[0] ??
      "";
    // "Subtotal" and its amount often sit on separate lines, sometimes in a
    // footer outside the element above, so the page is the fallback for it.
    const m = drawer.match(rx) ?? (document.body?.innerText || "").match(rx);
    return { subtotal: m ? Number(m[1].replace(/,/g, "")) : null, cartText: drawer.slice(0, 8000) };
  });
}

// Read the cart back on the same page right after filling it, so checking the
// result does not need a second browser launch.
async function captureCart(page, slug) {
  try {
    await openCartDrawer(page);
    await sleep(1500);
    return await readCartSummary(page, `${slug}-poststage`);
  } catch {
    return null;
  }
}

function stageSummary(slug, out, cart) {
  const addedCount = out.results.filter((r) => r.added).length;
  return {
    cartUrl: storefrontUrl(slug),
    addedCount,
    failedCount: out.results.length - addedCount,
    results: out.results,
    cancelled: out.cancelled,
    cart,
  };
}

// Fill one store's cart on one tab. Once something is in the cart it must not go
// unreported, so a store that breaks half way returns what it did add, with the
// reason on every line it never finished and the cause in `error`/`code`.
async function fillStore(getPage, { slug, lines }, { onDetail, onItemDone, onReading, isCancelled }) {
  const out = { results: [], cancelled: false };
  try {
    const page = await getPage();
    await openStoreReady(page, slug);
    await stageStoreLines(page, slug, lines, out, { onDetail, onItemDone, isCancelled });
    if (out.cancelled) return stageSummary(slug, out, null);
    onReading?.();
    return stageSummary(slug, out, await captureCart(page, slug));
  } catch (e) {
    for (const l of lines.slice(out.results.length)) {
      out.results.push({ name: l.name, added: false, reason: e.message });
    }
    return { ...stageSummary(slug, out, null), error: e.message, code: e.code };
  }
}

// Fill one store's cart. `lines` = [{ name, qty, externalRef }]. Never orders.
// Cancelling stops before the next item and leaves the cart exactly as it is;
// failedCount then counts items that were tried, not the ones never reached.
// Throws only when nothing was added; otherwise see fillStore.
export async function stageCart(slug, lines, opts = {}) {
  assertSlug(slug);
  const progress = progressReporter(opts);
  const total = lines.length;
  progress({ step: 0, total, detail: "opening storefront" });
  const out = await withBrowser(`filling the ${slug} cart`, opts, (ctx) => {
    let done = 0;
    return fillStore(() => firstPage(ctx), { slug, lines }, {
      onDetail: (msg, i) => progress({ step: Math.min(done, i), total, detail: msg }),
      onItemDone: () => progress({ step: ++done, total }),
      onReading: () => progress({ step: total, total, detail: "reading cart back" }),
      isCancelled: () => wantsCancel(opts),
    });
  });
  if (out.error && out.addedCount === 0) throw codedError(out.code, out.error);
  return out;
}

// Fill several stores' carts at once: one browser, one tab per store. Carts are
// separate per retailer on Instacart's side, so tabs cannot interfere. `stores`
// = [{ key, slug, label, lines }]. Returns one fillStore result per store, in
// order, with its key. Throws only when nothing was added anywhere.
export async function stageCartsParallel(stores, opts = {}) {
  for (const s of stores) assertSlug(s.slug);
  const progress = progressReporter(opts);
  const total = stores.reduce((a, s) => a + s.lines.length, 0);
  progress({ step: 0, total, detail: "opening storefronts" });
  const outs = await withBrowser("filling several carts", opts, (ctx) => {
    let done = 0;
    return Promise.all(
      stores.map(async (s, idx) => ({
        key: s.key,
        ...(await fillStore(() => (idx === 0 ? firstPage(ctx) : ctx.newPage()), s, {
          onDetail: (msg) => progress({ step: done, total, detail: `${s.label}: ${msg}` }),
          onItemDone: () => progress({ step: ++done, total }),
          isCancelled: () => wantsCancel(opts),
        })),
      })),
    );
  });
  const broken = outs.find((o) => o.code === "NEEDS_AUTH") ?? outs.find((o) => o.error);
  if (broken && outs.every((o) => o.addedCount === 0)) throw codedError(broken.code, broken.error);
  return outs;
}

// ---------------------------------------------------------------------------
// Price/stock scout ("shopper agent"). Visits each pinned product page in its
// store's context and reads price + availability WITHOUT touching the cart.
// Powers the cheapest-total optimizer. tasks = [{ id, slug, url, name }].

async function scoutOne(page, t) {
  assertSlug(t.slug);
  const pinned = productUrlForStore(t.url, t.slug);
  if (!pinned) return { id: t.id, ok: false, reason: "the saved link is not a valid Instacart product link" };
  await visit(page, pinned);
  // Title + JSON-LD ship in the server HTML; h1 visible is enough. networkidle
  // never fires here (analytics beacons) and used to eat its whole timeout.
  await page.waitForSelector("h1", { timeout: 12000 }).catch(() => {});
  await sleep(300);
  await assertReady(page);

  // Same guard as staging: the page must actually show the pinned product
  // (a product missing at this retailer renders something else entirely).
  const check = await verifyPinnedProductPage(page, pinned, t.slug, t.name);
  if (!check.ok) return { id: t.id, ok: false, unavailable: check.unavailable, reason: check.reason };
  const { title } = check;

  const oos = await firstVisible(page.getByText(/^\s*out of stock\s*$/i));

  // Prefer the schema.org Product JSON-LD (stable across DOM redesigns).
  // Instacart wraps it in an @graph array. Fallback: the first element whose
  // OWN text is exactly a money string AND that sits after the h1 in document
  // order (page banners like "Spend $10.00 for $0 delivery" precede it and
  // poison any naive innerText regex).
  const info = await page.evaluate(() => {
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(s.textContent || "");
        const roots = Array.isArray(data) ? data : [data];
        const nodes = roots.flatMap((n) => [n, ...(Array.isArray(n?.["@graph"]) ? n["@graph"] : [])]);
        for (const n of nodes) {
          if (n && n["@type"] === "Product" && n.offers) {
            const offer = Array.isArray(n.offers) ? n.offers[0] : n.offers;
            const price = Number(offer.price ?? offer.lowPrice);
            if (Number.isFinite(price) && price > 0) {
              return { price, avail: String(offer.availability || ""), via: "ld+json" };
            }
          }
        }
      } catch {
        /* malformed block: keep looking */
      }
    }
    const h1 = document.querySelector("h1");
    for (const el of document.querySelectorAll("span, div, p")) {
      const own = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent)
        .join("")
        .trim();
      const m = own.match(/^\$(\d+(?:\.\d{2})?)$/);
      if (!m) continue;
      if (h1 && !(h1.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      return { price: Number(m[1]), avail: "", via: "own-text" };
    }
    return null;
  });

  if (!info) {
    await dumpDiag(page, `scout-noprice-${t.id}`);
    return { id: t.id, ok: false, reason: "no price found on page", title };
  }
  const inStock = oos ? false : !/outofstock|discontinued/i.test(info.avail);
  return { id: t.id, ok: true, priceCents: Math.round(info.price * 100), inStock, via: info.via, title };
}

export async function scoutPrices(tasks, opts = {}) {
  const progress = progressReporter(opts);
  return withBrowser("checking prices", opts, async (ctx) => {
    const results = [];
    const page = await firstPage(ctx);
    for (let i = 0; i < tasks.length; i++) {
      // Cancel between pages: keep whatever was already priced and stop.
      if (wantsCancel(opts)) break;
      const t = tasks[i];
      progress({ step: i, total: tasks.length, detail: `pricing ${t.name} (${t.slug})` });
      try {
        results.push(await scoutOne(page, t));
      } catch (e) {
        if (e.code === "NEEDS_AUTH") throw e;
        results.push({ id: t.id, ok: false, reason: e.message });
      }
      // Polite pacing between product pages; slow on purpose.
      await sleep(250);
    }
    progress({ step: tasks.length, total: tasks.length, detail: "done" });
    return results;
  });
}

// ---------------------------------------------------------------------------
// Store finder. Given ONE pinned product link, look for it at other stores.
// Per target store: open the same product ID in that store's context first
// (Instacart product IDs are shared across retailers); it counts only when the
// store shows a price (a product the store does not carry renders "Out of
// stock" with no price, or a 404). Otherwise search the store and return the
// top result cards for the caller to choose from. Read-only: never touches a
// cart. source = { url, name, query }, targets = [{ storeId, slug }].

async function searchCards(page, slug, query) {
  assertSlug(slug);
  await visit(page, `https://www.instacart.com/store/${slug}/search/${encodeURIComponent(query)}`);
  await page.waitForSelector('a[href*="/products/"]', { timeout: 15000 }).catch(() => {});
  await sleep(1200);
  await assertReady(page);
  const cards = await page.evaluate(() => {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/products/"]')) {
      const href = (a.getAttribute("href") || "").split("?")[0];
      if (!/\/products\/\d+/.test(href) || seen.has(href)) continue;
      seen.add(href);
      const card = a.closest('li, [role="group"], [data-testid*="item"]') || a;
      out.push({ href, text: (card.innerText || "").replace(/\s+/g, " ").trim().slice(0, 220) });
      if (out.length >= 10) break;
    }
    return out;
  });
  return cards.flatMap((c) => {
    const path = c.href.replace(/^https:\/\/(www\.)?instacart\.com/, "").replace(/^\/store\/[^/]+/, "");
    const url = productUrlForStore(`https://www.instacart.com${path}`, slug);
    if (!url) return [];
    const m = c.text.match(/Current price:\s*\$(\d+(?:\.\d{2})?)/i);
    return {
      url,
      text: c.text,
      priceCents: m ? Math.round(Number(m[1]) * 100) : null,
      inStock: !/out of stock/i.test(c.text),
      // Instacart splits the word with a zero-width character ("Sp​onsored").
      sponsored: /sp\W{0,3}onsored/i.test(c.text),
    };
  });
}

// One store's search results for a query (up to 10 product cards). Read-only:
// nothing is added to a cart.
export async function searchStore(slug, query, opts = {}) {
  assertSlug(slug);
  return withBrowser(`searching ${slug}`, opts, async (ctx) => searchCards(await firstPage(ctx), slug, query));
}

// source: { url, name, slug?, query?, describe?(title) -> query }.
// With a slug, the source product is opened at its own store first: its price
// is returned (the pasted link gets priced too) and its page title is handed to
// describe(), which turns it into the search query. describe() may cost an AI
// call, so it runs at most once, when the first store turns out not to carry the
// same product ID. With opts.exactOnly, or once describe() has failed, such a
// store is reported as { noExact: true } instead of being searched. Returns
// { source: { priceCents?, inStock?, title, error? }, results, aiError? }.
export async function findAcrossStores(source, targets, opts = {}) {
  const progress = progressReporter(opts);
  const parsed = parseInstacartProductUrl(source.url);
  if (!parsed.ok) throw new Error(parsed.error);
  const pinned = parsed.normalizedUrl;
  return withBrowser("looking at other stores", opts, async (ctx) => {
    const results = [];
    let sourceInfo = { title: "" };
    const page = await firstPage(ctx);
    if (source.slug) {
      progress({ step: 0, total: targets.length, detail: "pricing the original" });
      try {
        // There is a title only when the page passed the identity check, so
        // another product can neither price nor name the source.
        const r = await scoutOne(page, { id: 0, slug: source.slug, url: pinned, name: source.name });
        sourceInfo = r.ok
          ? { priceCents: r.priceCents, inStock: r.inStock, title: r.title }
          : { title: r.title ?? "", error: r.reason };
      } catch (e) {
        if (e.code === "NEEDS_AUTH") throw e;
        sourceInfo = { title: "", error: e.message };
      }
    }
    let query = source.query ?? (source.describe ? null : source.name);
    let aiError = null;
    for (let i = 0; i < targets.length; i++) {
      if (wantsCancel(opts)) break;
      const t = targets[i];
      progress({ step: i, total: targets.length, detail: `looking at ${t.slug}` });
      try {
        const r = await scoutOne(page, { id: t.storeId, slug: t.slug, url: pinned, name: source.name });
        if (r.ok) {
          results.push({
            storeId: t.storeId,
            exact: { url: productUrlForStore(pinned, t.slug), priceCents: r.priceCents, inStock: r.inStock },
          });
          continue;
        }
        if (query === null && !opts.exactOnly && aiError === null && !wantsCancel(opts)) {
          try {
            query = await source.describe(sourceInfo.title);
          } catch (e) {
            if (e?.code === "NEEDS_AUTH") throw e;
            // The exact-ID checks need no AI, so the other stores still get theirs.
            aiError = e instanceof Error ? e.message : String(e);
          }
        }
        if (opts.exactOnly || aiError !== null) {
          results.push({ storeId: t.storeId, noExact: true });
          continue;
        }
        if (wantsCancel(opts)) break;
        results.push({ storeId: t.storeId, candidates: await searchCards(page, t.slug, query) });
      } catch (e) {
        if (e.code === "NEEDS_AUTH") throw e;
        results.push({ storeId: t.storeId, error: e.message });
      }
      await sleep(250);
    }
    progress({ step: targets.length, total: targets.length, detail: "done" });
    return { source: sourceInfo, results, ...(aiError ? { aiError } : {}) };
  });
}

// ---------------------------------------------------------------------------
// Open one store's cart drawer and return its subtotal and text, so the caller
// can match planned items against it. Read-only.
export async function inspectCart(slug, opts = {}) {
  assertSlug(slug);
  return withBrowser(`reading the ${slug} cart`, opts, async (ctx) => {
    const page = await firstPage(ctx);
    await openStoreReady(page, slug);
    await openCartDrawer(page);
    await sleep(2000);
    return { ...(await readCartSummary(page, `${slug}-verify-cart`)), itemsInCart: await getCartCount(page) };
  });
}
