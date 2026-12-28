// The real pantry code against in-memory tables: no database, browser or network.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { FAKE_BOT, FAKE_TENANT, stubModules } from "./test-stubs.mjs";

stubModules({ "@/lib/tenant": FAKE_TENANT, "@/lib/instacart-bot.mjs": FAKE_BOT });
const { addPantryItem, changeOnHand, lowStockTransition, stageStore } = await import("./pantry.ts");
const { acquireBotLock, getProgress, releaseBotLock } = await import("./progress.ts");

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
const g = globalThis as Record<string, any>;
let db: { items: Row[]; stores: Row[]; links: Row[]; runs: Row[]; runItems: Row[]; cartLinks: Row[] };
let locked: number[];
let whileWaiting: () => void;

beforeEach(() => {
  locked = [];
  whileWaiting = () => {};
  db = {
    items: [],
    stores: [{ id: 3, slug: "aldi", label: "Aldi", enabled: true }, { id: 4, slug: "costco", label: "Costco", enabled: false }],
    links: [], runs: [], runItems: [], cartLinks: [],
  };
  const insert = (table: Row[]) => async ({ data }: { data: Row }) => {
    const made = { ...data, id: table.length + 1 };
    table.push(made);
    return made;
  };
  g.fakeBot = {};
  g.fakeTx = {
    $executeRawUnsafe: async () => 0,
    // The row lock on a store; `whileWaiting` is what another request did meanwhile.
    $queryRaw: async (sql: string[], id: number) => {
      assert.match(sql.join("?"), /"Store" WHERE id = \? FOR KEY SHARE$/);
      locked.push(id);
      whileWaiting();
      return [];
    },
    store: {
      findFirst: async ({ where }: any) =>
        db.stores.find((s) => (where.slug === undefined || s.slug === where.slug) && (where.id === undefined || s.id === where.id)) ?? null,
      findUniqueOrThrow: async ({ where }: any) => db.stores.find((s) => s.id === where.id),
      findMany: async () => db.stores.filter((s) => s.enabled),
    },
    item: {
      findFirst: async ({ where }: any) => db.items.find((i) => i.name.toLowerCase() === where.name.equals.toLowerCase()) ?? null,
      findUniqueOrThrow: async ({ where }: any) => db.items.find((i) => i.id === where.id),
      findMany: async ({ where }: any) =>
        db.items
          .filter((i) => (where.id ? where.id.in.includes(i.id) : i.lowStock))
          .map((i) => ({ ...i, mappings: db.links.filter((l) => l.itemId === i.id) })),
      create: insert(db.items),
      update: async ({ where, data }: any) => Object.assign(db.items.find((i) => i.id === where.id)!, data),
    },
    itemMapping: {
      findMany: async ({ where }: any) =>
        db.links.filter((l) => l.externalRef.includes(where.externalRef.contains)).map((l) => ({ ...l, item: db.items.find((i) => i.id === l.itemId) })),
      create: insert(db.links),
    },
    listRun: { create: insert(db.runs) },
    listRunItem: { createMany: async ({ data }: any) => db.runItems.push(...data) },
    cartLink: { create: insert(db.cartLinks) },
  };
});

const add = (name: string, productUrl = "", storeId: number | null = 3) =>
  addPantryItem(1, { name, productUrl, storeId, defaultQty: 2, cadenceDays: null, category: null });
const link = (id: string, slug = "aldi") => `https://www.instacart.com/products/${id}?retailerSlug=${slug}`;

test("on-hand count and the need flag", async () => {
  assert.deepEqual(lowStockTransition(1, 0), { lowStock: true });
  assert.deepEqual(lowStockTransition(0, 2), { lowStock: false });
  assert.deepEqual(lowStockTransition(3, 2), {});
  assert.deepEqual(lowStockTransition(0, 0), {});
  db.items.push({ id: 1, onHand: 1, lowStock: false });
  await changeOnHand(1, 1, (n) => n - 5);
  assert.deepEqual([db.items[0].onHand, db.items[0].lowStock], [0, true]);
  await changeOnHand(1, 1, () => 500);
  assert.deepEqual([db.items[0].onHand, db.items[0].lowStock], [99, false]);
});

test("the store comes from the link, and the saved link is the normalized one", async () => {
  const out = await add("", "https://instacart.com/products/2692623-daisy-sour-cream-16-oz?retailerSlug=aldi&utm=x", null);
  assert.deepEqual(out, { ok: true, item: { id: 1, name: "Daisy Sour Cream 16 oz" }, linked: true });
  assert.deepEqual([db.links[0].storeId, db.links[0].externalRef], [3, link("2692623-daisy-sour-cream-16-oz")]);
  assert.equal(db.items[0].onHand, 2);
});

test("links that cannot be used say why, and add nothing", async () => {
  const message = async (url: string) => {
    const r = await add("Milk", url);
    return r.ok ? "added" : r.message;
  };
  assert.equal(await message(link("1", "kroger")), 'Store "kroger" is not configured yet. Add it in Stores & Settings first.');
  assert.match(await message(link("1", "costco")), /Costco is switched off/);
  assert.match(await message("https://www.instacart.com/products/1"), /does not say which store/);
  assert.match(await message("https://evil.example/products/1?retailerSlug=aldi"), /not on instacart\.com/);
  assert.equal((await add("Milk", "", null)).ok, false);
  assert.equal((await add(" ")).ok, false);
  assert.equal(db.items.length, 0);
});

test("the store is locked before the link is saved, and read again under the lock", async () => {
  assert.equal((await add("", link("1"))).ok, true);
  assert.deepEqual(locked, [3]);
  whileWaiting = () => { db.stores[0].slug = "aldi-express"; };
  const r = await add("", link("2"));
  assert.match(r.ok ? "" : r.message, /Store "aldi" is not configured yet/);
  assert.equal(db.links.length, 1);
});

test("two different links without words are both added; the same product twice is not", async () => {
  assert.equal((await add("", link("24621248"))).ok, true);
  assert.equal((await add("", link("2462124"))).ok, true);
  assert.deepEqual(db.items.map((i) => i.name), ["New item", "New item"]);
  const again = await add("", "https://www.instacart.com/store/aldi/products/24621248");
  assert.equal(!again.ok && again.reason, "duplicate");
  assert.equal(db.items.length, 2);
});

test("a name already on the list is refused, typed or read from the link", async () => {
  assert.equal((await add("Daisy Sour Cream 16 oz")).ok, true);
  for (const r of [await add("daisy sour cream 16 OZ"), await add("", link("2692623-daisy-sour-cream-16-oz"))]) {
    assert.equal(!r.ok && r.reason, "duplicate");
  }
});

/** Items needed at Aldi. Two share a name, which must not confuse their results. */
function needThree() {
  for (const [i, name] of ["Milk", "Eggs", "Eggs"].entries()) {
    db.items.push({ id: i + 1, name, lowStock: true, onHand: i, defaultQty: 3, favoriteStoreId: null });
    db.links.push({ itemId: i + 1, storeId: 3, externalRef: "", priceCents: null, inStock: null });
  }
}
const fill = (results: Row[], over: Row = {}) => ({
  cartUrl: "https://www.instacart.com/store/aldi/storefront",
  results,
  addedCount: results.filter((r) => r.added).length,
  failedCount: results.filter((r) => !r.added).length,
  cancelled: false,
  cart: null,
  ...over,
});

test("a finished fill restocks what went in and leaves the rest needed", async () => {
  needThree();
  g.fakeBot.stageCart = async () => fill([{ name: "Milk", added: true, qty: 3 }, { name: "Eggs", added: false, reason: "out of stock at this store" }, { name: "Eggs", added: true, qty: 1 }]);
  const r = await stageStore(1, 3);
  assert.equal(r.ok, true);
  assert.match(r.message, /^Added 2 item\(s\) to your Aldi cart\. Not added \(still marked need\): Eggs \(out of stock at this store\)\.$/);
  assert.deepEqual(db.items.map((i) => [i.lowStock, i.onHand]), [[false, 3], [true, 1], [false, 3]]);
  assert.equal(db.runs[0].status, "BUILT");
  assert.deepEqual(db.runItems.map((i) => [i.added, i.note]), [[true, null], [false, "out of stock at this store"], [true, "only 1 of 3 in the cart"]]);
  assert.equal(db.cartLinks.length, 1);
});

test("units that were in the cart already are not counted as restocked", async () => {
  needThree();
  g.fakeBot.stageCart = async () => fill([{ name: "Milk", added: true, qty: 5, alreadyInCart: true }]);
  await stageStore(1, 3);
  assert.equal(db.items[0].onHand, 3, "three were wanted, five are in the cart");
  assert.equal(db.runItems[0].note, "already in cart");
  assert.deepEqual(locked, [3]);
});

test("cancelling keeps the cart and records exactly what was added", async () => {
  needThree();
  // The engine has nothing that empties a cart; touching any other function fails.
  g.fakeBot = new Proxy({ stageCart: async () => fill([{ name: "Milk", added: true, qty: 3 }], { cancelled: true }) }, {
    get: (t: Row, k: string) => t[k] ?? assert.fail(`unexpected call to ${k}`),
  });
  const r = await stageStore(1, 3);
  assert.equal(r.ok, false);
  assert.equal(r.message, "Cancelled after adding 1 item(s) to Aldi. Existing cart items were left untouched.");
  assert.equal(r.cartUrl, "https://www.instacart.com/store/aldi/storefront");
  assert.equal(db.runs[0].status, "CANCELLED");
  assert.deepEqual(db.runItems.map((i) => [i.itemId, i.added, i.note]), [[1, true, null], [2, false, "cancelled before this item"], [3, false, "cancelled before this item"]]);
  assert.deepEqual(db.items.map((i) => [i.lowStock, i.onHand]), [[false, 3], [true, 1], [true, 2]]);
  assert.ok(db.items[0].lastOrderedAt instanceof Date);
  assert.equal(db.items[1].lastOrderedAt, undefined);
});

test("cancelling before the first item records the run and offers no cart", async () => {
  needThree();
  g.fakeBot.stageCart = async () => fill([], { cancelled: true });
  const r = await stageStore(1, 3);
  assert.equal(r.message, "Cancelled after adding 0 item(s) to Aldi. Existing cart items were left untouched.");
  assert.equal(r.cartUrl, undefined);
  assert.equal(db.runs[0].status, "CANCELLED");
  assert.equal(db.cartLinks.length, 0);
  assert.ok(db.items.every((i) => i.lowStock));
});

test("one run at a time, and the lock is released after an error", async () => {
  needThree();
  assert.equal(acquireBotLock(), true);
  assert.match((await stageStore(1, 3)).message, /Another run is using the browser/);
  releaseBotLock();
  for (const [code, expected] of [["NEEDS_AUTH", /session has expired/], ["PROFILE_LOCKED", /^in use by the import$/], [undefined, /^Filling the cart failed: in use/]] as const) {
    g.fakeBot.stageCart = async () => { throw Object.assign(new Error("in use by the import"), { code }); };
    assert.match((await stageStore(1, 3)).message, expected);
  }
  assert.equal(getProgress().active, false);
  assert.equal(acquireBotLock(), true);
  releaseBotLock();
  assert.equal(db.runs.length, 0);
});
