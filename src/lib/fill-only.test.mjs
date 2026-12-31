// The cart filler may fill carts and read pages. It must have no way to check
// out, pay, or take anything out of a cart, and it must only ever touch the
// product that was asked for, on Instacart. Runs the real engine on a fake
// browser; navigation-guard.test.mjs tries the guard in a real one.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stubModules } from "./test-stubs.mjs";

stubModules({ playwright: "export const chromium = { launchPersistentContext: (...a) => globalThis.fakeLaunch(...a) }" });
const bot = await import("./instacart-bot.mjs");

let dir;
let launches;
/** Every address that was really requested, redirect hops included. */
let contacted;
/** Text of every control that was clicked. */
let clicked;
/** HTTP redirects: the addresses a visit is sent on to, in order. */
let redirects;
/** Where a script on the page moves it after loading. */
let landOn;
/** What the open page shows. */
let shop;

const nothing = {
  first: () => nothing, nth: () => nothing, filter: () => nothing, count: async () => 0,
  isVisible: async () => false, getAttribute: async () => null, textContent: async () => "",
};
const element = (text) => {
  const el = {
    ...nothing, first: () => el, nth: () => el, filter: () => el, count: async () => 1,
    isVisible: async () => true, textContent: async () => text,
    click: async () => { clicked.push(text); },
  };
  return el;
};

function makePage(ctx) {
  let at = "about:blank";
  const page = {
    paused: null, // Chromium's per-hop interception, once it is switched on
    context: () => ctx,
    opener: async () => null,
    url: () => at,
    goto: async (url) => {
      for (const [i, hop] of [url, ...redirects(url)].entries()) {
        // As in Playwright: the route handler sees the first request only.
        const refused = (i === 0 && (await ctx.ask(hop, true, () => page)) === "blockedbyclient") || page.paused?.(hop) === "BlockedByClient";
        if (refused) throw new Error(`page.goto: net::ERR_BLOCKED_BY_CLIENT at ${url}`);
        contacted.push(hop);
        at = hop;
      }
      at = landOn(at);
    },
    waitForSelector: async () => {},
    locator: (selector) => {
      if (selector === "h1") return shop.h1 ? element(shop.h1) : nothing;
      if (/select-button/.test(selector) && shop.inCart) return element(`${shop.inCart} in cart`);
      if (/submit-button/.test(selector) && !shop.inCart) return element("Add to cart");
      return nothing;
    },
    getByText: () => nothing, getByRole: () => nothing,
    evaluate: async () => shop.read ?? { subtotal: null, cartText: "" },
    screenshot: async () => assert.fail("screenshots are off by default"),
  };
  return page;
}

function makeContext() {
  let handler;
  const ctx = {
    routes: [],
    on: () => {},
    route: async (pattern, fn) => {
      ctx.routes.push(pattern);
      handler = fn;
    },
    /** What the route handler decides about one request. */
    ask: async (url, isNavigation, tab = () => first) => {
      let verdict;
      await handler({
        request: () => ({ url: () => url, isNavigationRequest: () => isNavigation, frame: () => ({ page: tab }) }),
        abort: async (reason) => { verdict = reason; },
        continue: async () => { verdict = "continue"; },
      });
      return verdict;
    },
    newCDPSession: async (page) => {
      let listener;
      let verdict;
      return {
        on: (event, fn) => { if (event === "Fetch.requestPaused") listener = fn; },
        send: async (method, params) => {
          if (method === "Fetch.enable") {
            page.paused = (url) => {
              listener({ requestId: "1", request: { url } });
              return verdict;
            };
          } else verdict = params.errorReason ?? method;
        },
      };
    },
    newPage: async () => makePage(ctx),
    close: async () => {},
  };
  const first = makePage(ctx);
  ctx.pages = () => [first];
  return ctx;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pantry-bot-"));
  process.env.DATA_DIR = dir;
  launches = [];
  contacted = [];
  clicked = [];
  redirects = () => [];
  landOn = (url) => url;
  shop = {};
  globalThis.fakeLaunch = async (profile, options) => {
    const ctx = makeContext();
    launches.push({ profile, options, ctx, locked: existsSync(path.join(dir, "browser.lock.info")) });
    return ctx;
  };
});
afterEach(() => {
  delete process.env.DATA_DIR;
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

const STOREFRONT = "https://www.instacart.com/store/aldi/storefront";
const MILK = "https://www.instacart.com/products/111-whole-milk-1-gal?retailerSlug=aldi";
/** Only product pages are redirected; the storefront opens normally. */
const sendProductTo = (...hops) => { redirects = (url) => (url.includes("/products/") ? hops : []); };
const stageMilk = async (qty = 1, externalRef = MILK) => (await bot.stageCart("aldi", [{ name: "Milk", qty, externalRef }])).results[0];
const scoutMilk = async (url = MILK) => (await bot.scoutPrices([{ id: 1, slug: "aldi", url, name: "Milk" }]))[0];
const PRICED = { price: 3.49, avail: "InStock", via: "ld+json" };

test("exports the fill-only functions and nothing else", () => {
  assert.deepEqual(Object.keys(bot).sort(), ["findAcrossStores", "inspectCart", "scoutPrices", "searchStore", "stageCart", "stageCartsParallel"]);
});

test("the source holds no ordering, payment or cart-emptying code", () => {
  const source = readFileSync(new URL("./instacart-bot.mjs", import.meta.url), "utf8");
  // Spelled in two halves so that searching the project for these names finds none.
  const names = [["inspect", "Checkout"], ["begin", "Checkout"], ["cancel", "Checkout"], ["gatherCheckout", "Diag"], ["submit", "Code"], ["buy", "Session"], ["clear", "Cart"], ["forceNo", "Replace"], ["function check", "out"]];
  for (const name of names) assert.equal(source.includes(name.join("")), false, name.join(""));
  // One place launches a browser and one place navigates, so both guards hold everywhere.
  assert.equal(source.match(/launchPersistentContext\(/g).length, 1);
  assert.equal(source.match(/\.goto\(/g).length, 1);
  assert.equal(/one-time-code|\/checkout/.test(source), false);
});

test("the browser starts under the profile lock, in the data folder, with the container flag", async () => {
  await bot.stageCart("aldi", [], {});
  const [{ profile, options, locked }] = launches;
  assert.equal(profile, path.join(dir, "instacart-profile"));
  assert.equal(locked, true);
  assert.ok(options.args.includes("--disable-dev-shm-usage"));
  assert.equal(options.serviceWorkers, "block");
  assert.equal(existsSync(path.join(dir, "browser.lock.info")), false);
});

test("every launch has the navigation guard on, and it refuses other sites and private addresses", async () => {
  shop.read = [];
  await bot.searchStore("aldi", "milk");
  await bot.findAcrossStores({ url: MILK, name: "Milk" }, []);
  await bot.scoutPrices([]);
  shop.read = undefined;
  await bot.inspectCart("aldi");
  await bot.stageCart("aldi", []);
  await bot.stageCartsParallel([{ key: 1, slug: "aldi", label: "Aldi", lines: [] }]);
  assert.equal(launches.length, 6);
  for (const { ctx } of launches) {
    assert.deepEqual(ctx.routes, ["**/*"]);
    assert.equal(typeof ctx.pages()[0].paused, "function", "redirect hops are watched as well");
    for (const url of ["https://evil.example/", "http://127.0.0.1/", "https://169.254.169.254/", "http://www.instacart.com/", "https://www.instacart.com.evil.example/"]) {
      assert.equal(await ctx.ask(url, true), "blockedbyclient", url);
    }
    assert.equal(await ctx.ask(STOREFRONT, true), "continue");
    // A tab we did not open gets nowhere, not even on Instacart.
    assert.equal(await ctx.ask(STOREFRONT, true, () => makePage(ctx)), "blockedbyclient");
    assert.equal(await ctx.ask(STOREFRONT, true, () => { throw new Error("Frame for this navigation request is not available"); }), "blockedbyclient");
    assert.equal(await ctx.ask("https://cdn.example/app.js", false), "continue", "parts of a page may come from anywhere");
  }
});

test("a redirect off Instacart is refused at whichever hop it happens, before it is contacted", async () => {
  for (const bad of ["https://evil.example/", "http://127.0.0.1/", "https://169.254.169.254/"]) {
    for (const hops of [[bad], ["https://www.instacart.com/moved", bad]]) {
      contacted = [];
      redirects = () => hops;
      await assert.rejects(bot.stageCart("aldi", [{ name: "Milk", qty: 1 }]), { code: "UNEXPECTED_HOST", message: /outside Instacart/ });
      assert.deepEqual(contacted, [STOREFRONT, ...hops.slice(0, -1)]);
      assert.match((await scoutMilk()).reason, /outside Instacart/);
      assert.equal(contacted.includes(bad), false);
    }
  }
});

test("a script that moves the page off Instacart stops the step", async () => {
  landOn = () => "https://evil.example/";
  await assert.rejects(bot.stageCart("aldi", [{ name: "Milk", qty: 1 }]), { code: "UNEXPECTED_HOST" });
  assert.match((await scoutMilk()).reason, /outside Instacart/);
  landOn = () => "https://accounts.instacart.com/login";
  await assert.rejects(bot.stageCart("aldi", [{ name: "Milk", qty: 1 }]), { code: "NEEDS_AUTH" });
});

test("a bad slug never starts a browser", async () => {
  for (const slug of ["../account", "checkout", "", "a/b"]) {
    for (const run of [() => bot.stageCart(slug, []), () => bot.stageCartsParallel([{ key: 1, slug, label: "x", lines: [] }]), () => bot.searchStore(slug, "milk"), () => bot.inspectCart(slug)]) {
      await assert.rejects(run, { code: "BAD_SLUG" });
    }
  }
  assert.equal(launches.length, 0);
});

test("a saved link that is not an Instacart product is never opened", async () => {
  const bad = "https://evil.example/products/1";
  assert.match((await stageMilk(1, bad)).reason, /not a valid Instacart product link/);
  assert.equal((await scoutMilk(bad)).ok, false);
  await assert.rejects(bot.findAcrossStores({ url: bad, name: "Milk" }, []));
  assert.deepEqual(contacted, [STOREFRONT]);
});

test("a quantity already in the cart is never lowered", async () => {
  shop = { h1: "Whole Milk, 1 gal", inCart: 5 };
  assert.deepEqual(await stageMilk(2), { name: "Milk", added: true, qty: 5, alreadyInCart: true });
  assert.deepEqual(await stageMilk(5), { name: "Milk", added: true, qty: 5, alreadyInCart: true });
  assert.deepEqual(clicked, [], "the quantity control must not even be opened");
});

test("the right product page is accepted and priced", async () => {
  shop = { h1: "Whole Milk, 1 gal", read: PRICED };
  assert.deepEqual(await scoutMilk(), { id: 1, ok: true, priceCents: 349, inStock: true, via: "ld+json", title: "Whole Milk, 1 gal" });
  // The words of the address may differ, and the store may be in its path.
  for (const same of ["https://www.instacart.com/products/111-farm-whole-milk?retailerSlug=aldi", "https://www.instacart.com/store/aldi/products/111-whole-milk"]) {
    sendProductTo(same);
    assert.equal((await scoutMilk()).ok, true, same);
  }
});

test("a page that is not the saved product at this store is neither bought nor priced", async () => {
  const cases = [
    ["another product, similar name", ["https://www.instacart.com/products/222-skim-milk?retailerSlug=aldi"], "Skim Milk, 1 gal", /opens a different product/],
    ["another product, same name", ["https://www.instacart.com/products/222-whole-milk-1-gal?retailerSlug=aldi"], "Whole Milk, 1 gal", /opens a different product/],
    ["another store in the path", ["https://www.instacart.com/store/other-store/products/111-whole-milk"], "Whole Milk, 1 gal", /opens another store \(other-store\)/],
    ["another store in the query", ["https://www.instacart.com/products/111-whole-milk?retailerSlug=other-store"], "Whole Milk, 1 gal", /opens another store/],
    ["no store in the address", ["https://www.instacart.com/products/111-whole-milk"], "Whole Milk, 1 gal", /does not say which store/, "unclear"],
    ["not a product page", [STOREFRONT], "Whole Milk, 1 gal", /does not open a product page/],
    ["same address, other product shown", [], "Chocolate Milk", /shows "Chocolate Milk", not the saved product/],
    ["no readable name", [], "", /could not be read/, "unclear"],
  ];
  for (const [what, hops, h1, reason, unclear] of cases) {
    sendProductTo(...hops);
    // Everything needed to buy and price it is on the page; only the check stands in the way.
    shop = { h1, read: PRICED };
    const scouted = await scoutMilk();
    assert.equal(scouted.ok, false, what);
    assert.match(scouted.reason, reason, what);
    // An unclear page says nothing about the product, so it must not be saved as out of stock.
    assert.equal(scouted.unavailable, !unclear, what);
    shop = { h1, inCart: 1 };
    const staged = await stageMilk(3);
    assert.equal(staged.added, false, what);
    assert.match(staged.reason, reason, what);
  }
  assert.deepEqual(clicked, []);
});

test("a link without words is checked against the name on the list", async () => {
  const bare = "https://www.instacart.com/products/111?retailerSlug=aldi";
  shop = { h1: "Whole Milk, 1 gal", read: PRICED };
  assert.equal((await scoutMilk(bare)).ok, true);
  shop.h1 = "Ground Beef";
  assert.equal((await scoutMilk(bare)).ok, false);
});

test("the store finder links only the same product, and never names the item after another one", async () => {
  shop = { h1: "Whole Milk, 1 gal", read: PRICED };
  const find = () => bot.findAcrossStores({ url: MILK, name: "Milk", slug: "aldi" }, [{ storeId: 9, slug: "costco" }], { exactOnly: true });
  const good = await find();
  assert.deepEqual(good.source, { priceCents: 349, inStock: true, title: "Whole Milk, 1 gal" });
  assert.equal(good.results[0].exact.url, "https://www.instacart.com/products/111-whole-milk-1-gal?retailerSlug=costco");
  sendProductTo("https://www.instacart.com/products/222-whole-milk-1-gal");
  const other = await find();
  assert.deepEqual(other.source, { title: "", error: "the saved link opens a different product" });
  assert.deepEqual(other.results, [{ storeId: 9, noExact: true }]);
});

const TARGETS = ["costco", "publix", "target", "kroger"].map((slug, i) => ({ storeId: i + 2, slug }));
/** The product is priced at every store but these, whose searches find nothing. */
const missingAt = (...slugs) => {
  redirects = (url) => (slugs.some((s) => url.includes(`retailerSlug=${s}`)) ? ["https://www.instacart.com/products/222-other"] : []);
  shop = { h1: "Whole Milk, 1 gal", get read() { return contacted.at(-1).includes("/search/") ? [] : PRICED; } };
};
const visited = () => contacted.filter((url) => !url.includes("/222-")).map((url) => url.match(/retailerSlug=(\w+)|store\/(\w+\/search\/.*)/).slice(1).find(Boolean));
const describing = (describe) => bot.findAcrossStores({ url: MILK, name: "Milk", slug: "aldi", describe }, TARGETS);
const outcome = (results) => results.map((r) => [r.storeId, r.exact ? "exact" : r.noExact ? "noExact" : r.candidates ? "searched" : r.error]);

test("a failed AI description still leaves every store its exact-ID check", async () => {
  for (const [thrown, aiError] of [[new Error("model overloaded"), "model overloaded"], ["just text", "just text"]]) {
    contacted = [];
    missingAt("costco", "target");
    let calls = 0;
    const out = await describing(async () => { calls++; throw thrown; });
    assert.equal(calls, 1, "a failed description is not tried again");
    assert.equal(out.aiError, aiError);
    assert.deepEqual(out.source, { priceCents: 349, inStock: true, title: "Whole Milk, 1 gal" });
    assert.deepEqual(outcome(out.results), [[2, "noExact"], [3, "exact"], [4, "noExact"], [5, "exact"]]);
    assert.deepEqual(out.results[1].exact, { url: "https://www.instacart.com/products/111-whole-milk-1-gal?retailerSlug=publix", priceCents: 349, inStock: true });
    assert.deepEqual(visited(), ["aldi", "costco", "publix", "target", "kroger"], "every store is checked and none is searched");
  }
});

test("the AI describes the product only once a store lacks it, and at most once", async () => {
  const seen = [];
  const describe = async (title) => { seen.push([title, visited().at(-1)]); return "whole milk"; };
  missingAt();
  const all = await describing(describe);
  assert.deepEqual(outcome(all.results).map(([, what]) => what), ["exact", "exact", "exact", "exact"]);
  assert.equal("aiError" in all, false);
  assert.deepEqual(seen, []);

  contacted = [];
  missingAt("publix", "kroger");
  const some = await describing(describe);
  assert.deepEqual(outcome(some.results), [[2, "exact"], [3, "searched"], [4, "exact"], [5, "searched"]]);
  assert.deepEqual(seen, [["Whole Milk, 1 gal", "publix"]]);
  assert.deepEqual(visited(), ["aldi", "costco", "publix", "publix/search/whole%20milk", "target", "kroger", "kroger/search/whole%20milk"]);
});

test("an expired session during the description still ends the run", async () => {
  missingAt("costco");
  await assert.rejects(describing(async () => { throw Object.assign(new Error("log in"), { code: "NEEDS_AUTH" }); }), { code: "NEEDS_AUTH" });
});

test("cancelling stops before the next item and reports what was tried", async () => {
  const lines = ["Milk", "Eggs", "Rice"].map((name) => ({ name, qty: 1, externalRef: "https://evil.example/" }));
  let asked = 0;
  const out = await bot.stageCart("aldi", lines, { isCancelled: () => ++asked > 1 });
  assert.equal(out.cancelled, true);
  assert.deepEqual(out.results.map((r) => r.name), ["Milk"]);
  assert.deepEqual([out.addedCount, out.failedCount, out.cart], [0, 1, null]);
  assert.equal(out.cartUrl, STOREFRONT);
  const [a, b] = await bot.stageCartsParallel([{ key: 1, slug: "aldi", label: "Aldi", lines }, { key: 2, slug: "costco", label: "Costco", lines }], { isCancelled: () => true });
  assert.deepEqual([a.key, a.cancelled, a.results.length, b.key, b.cancelled], [1, true, 0, 2, true]);
});
