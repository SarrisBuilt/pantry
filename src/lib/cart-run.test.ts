// The real smart-run code against in-memory tables: no database or browser.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { FAKE_BOT, FAKE_TENANT, stubModules } from "./test-stubs.mjs";

stubModules({
  "@/lib/tenant": FAKE_TENANT,
  "@/lib/instacart-bot.mjs": FAKE_BOT,
  "@prisma/client": "export const Prisma = {}",
  "@/lib/scout": "export const scoutPricesForHousehold = async () => ({ checked: 0, updated: 0, failed: [], cancelled: false })",
});
const { planCartRun, stageCartRun } = await import("./cart-run.ts");

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
const g = globalThis as Record<string, any>;
let items: Row[], lines: Row[], cartLinks: Row[], run: Row;
const stores: Row[] = [{ id: 1, slug: "aldi", label: "Aldi" }, { id: 2, slug: "costco", label: "Costco" }];

beforeEach(() => {
  items = ["Milk", "Eggs", "Rice", "Beans"].map((name, i) => ({ id: i + 1, name, lowStock: true, onHand: 0, defaultQty: 2 }));
  // Milk and eggs at Aldi, rice and beans at Costco.
  lines = items.map((it, i) => ({ id: 10 + i, itemId: it.id, storeId: i < 2 ? 1 : 2, qty: 2, priceCents: 500, externalRef: null, added: false, note: null }));
  cartLinks = [];
  run = { id: 7, status: "PLANNED" };
  g.fakeTx = {
    $queryRaw: async () => [],
    listRun: {
      updateMany: async ({ where, data }: any) => (run.status === where.status ? (Object.assign(run, data), { count: 1 }) : { count: 0 }),
      update: async ({ data }: any) => Object.assign(run, data),
    },
    listRunItem: {
      findMany: async () => lines.map((l) => ({ ...l, item: items[l.itemId - 1], store: stores[l.storeId - 1] })),
      update: async ({ where, data }: any) => Object.assign(lines.find((l) => l.id === where.id)!, data),
    },
    cartLink: { create: async ({ data }: any) => cartLinks.push(data) },
    item: {
      findMany: async ({ where }: any) => items.filter((i) => where.id.in.includes(i.id)),
      update: async ({ where, data }: any) => Object.assign(items[where.id - 1], data),
    },
  };
});
const yes = (name: string) => ({ name, added: true, qty: 2 });
const fill = (key: number, results: Row[], over: Row = {}) => ({
  key, results, cancelled: false, cart: { subtotal: 20, cartText: "Milk Eggs Rice Beans" },
  cartUrl: `https://www.instacart.com/store/${stores[key - 1].slug}/storefront`, addedCount: 0, failedCount: 0, ...over,
});
/** Any engine function that is not listed fails the test. */
const bot = (fns: Row) => {
  g.fakeBot = new Proxy(fns, { get: (t, k: string) => t[k] ?? assert.fail(`unexpected call to ${k}`) });
};
const needed = () => items.filter((i) => i.lowStock).map((i) => i.name);

test("a clean run ends CONFIRMED and restocks everything", async () => {
  bot({ stageCartsParallel: async () => [fill(1, [yes("Milk"), yes("Eggs")]), fill(2, [yes("Rice"), yes("Beans")])] });
  const out = await stageCartRun(1, 7);
  assert.equal("status" in out && out.status, "CONFIRMED");
  assert.equal(run.status, "CONFIRMED");
  assert.deepEqual(needed(), []);
  assert.deepEqual(items.map((i) => i.onHand), [2, 2, 2, 2]);
  assert.equal(cartLinks.length, 2);
});

test("a plan can be used once", async () => {
  run.status = "STAGING";
  bot({});
  assert.deepEqual(await stageCartRun(1, 7), { error: "That plan was already used or discarded." });
});

test("a miss ends FAILED with the item named, even when the cart text cannot be read", async () => {
  for (const cart of [{ subtotal: 20, cartText: "Milk" }, { subtotal: null, cartText: "" }]) {
    run.status = "PLANNED";
    bot({ stageCartsParallel: async () => [fill(1, [yes("Milk"), { name: "Eggs", added: false, reason: "no add button found" }], { cart }), fill(2, [yes("Rice"), yes("Beans")])] });
    const out = await stageCartRun(1, 7);
    assert.equal(run.status, "FAILED");
    assert.deepEqual("reports" in out && out.reports.map((r) => [r.label, r.ok, r.missing]), [["Aldi", false, ["Eggs"]], ["Costco", true, []]]);
    assert.deepEqual(needed(), ["Eggs"]);
  }
});

test("cancelling while filling keeps every cart, and records only what went in", async () => {
  bot({ stageCartsParallel: async () => [fill(1, [yes("Milk")], { cancelled: true, cart: null }), fill(2, [], { cancelled: true, cart: null })] });
  const out = await stageCartRun(1, 7, undefined, () => true);
  assert.deepEqual(out, { status: "CANCELLED", added: [{ label: "Aldi", count: 1 }], notAdded: 3 });
  assert.equal(run.status, "CANCELLED");
  assert.deepEqual(lines.map((l) => [l.added, l.note]), [[true, null], [false, "cancelled before this item"], [false, "cancelled before this item"], [false, "cancelled before this item"]]);
  assert.deepEqual(cartLinks.map((c) => c.storeId), [1], "a link only where something was added");
  assert.deepEqual(needed(), ["Eggs", "Rice", "Beans"]);
  assert.equal(items[0].onHand, 2);
});

test("cancelling while checking keeps the carts and the restock", async () => {
  let cancel = false;
  bot({
    stageCartsParallel: async () => [fill(1, [yes("Milk"), yes("Eggs")], { cart: null }), fill(2, [yes("Rice"), yes("Beans")])],
    inspectCart: async () => ((cancel = true), { subtotal: 20, cartText: "milk eggs" }),
  });
  const out = await stageCartRun(1, 7, undefined, () => cancel);
  assert.equal("status" in out && out.status, "CANCELLED");
  assert.equal(run.status, "CANCELLED");
  assert.equal(run.verifyJson.length, 1);
  assert.deepEqual(needed(), []);
  assert.equal(cartLinks.length, 2);
});

test("an engine error marks the run FAILED and restocks nothing", async () => {
  bot({ stageCartsParallel: async () => { throw new Error("no browser"); } });
  await assert.rejects(stageCartRun(1, 7), /no browser/);
  assert.equal(run.status, "FAILED");
  assert.equal(needed().length, 4);
});

test("too many stores is reported before a run is saved", async () => {
  const many = Array.from({ length: 13 }, (_, i) => ({ id: i + 1, label: `S${i}`, deliveryFeeCents: 0, serviceFeePct: 0, serviceFeeMinCents: 0, freeOverCents: null, minOrderCents: 0 }));
  g.fakeTx = {
    item: { findMany: async () => [{ id: 1, name: "Milk", defaultQty: 1, mappings: many.map((s) => ({ storeId: s.id, priceCents: 100, inStock: true })) }] },
    store: { findMany: async () => many },
  };
  const out = await planCartRun(1);
  assert.match("error" in out ? out.error : "", /Too many enabled stores/);
});
