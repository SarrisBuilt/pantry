import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_OPTIMIZER_STORES, optimize, type PlanItemInput, type PlanStoreInput } from "./optimizer.ts";

const store = (id: number, over: Partial<PlanStoreInput> = {}): PlanStoreInput => ({
  id, label: `S${id}`, deliveryFeeCents: 0, serviceFeePct: 0, serviceFeeMinCents: 0, freeOverCents: null, minOrderCents: 0, ...over,
});
/** prices: storeId -> cents; negative = that price, but out of stock. */
const item = (itemId: number, prices: Record<number, number>, qty = 1): PlanItemInput => ({
  itemId, name: `item ${itemId}`, qty,
  options: Object.entries(prices).map(([s, p]) => ({ storeId: Number(s), priceCents: Math.abs(p), inStock: p > 0 })),
});
const where = (plan: ReturnType<typeof optimize>) =>
  Object.fromEntries(plan.stores.flatMap((s) => s.lines.map((l) => [l.itemId, s.storeId])));

test("each item goes to its cheapest store when fees do not matter", () => {
  const plan = optimize([item(1, { 1: 100, 2: 200 }), item(2, { 1: 300, 2: 150 }, 2)], [store(1), store(2)]);
  assert.deepEqual(where(plan), { 1: 1, 2: 2 });
  assert.equal(plan.totalCents, 400);
  assert.equal(plan.feasible, true);
});

test("a second delivery fee is paid only when it saves more than it costs", () => {
  const items = [item(1, { 1: 1000, 2: 1100 }), item(2, { 1: 1300, 2: 1000 })];
  const fee = (cents: number) => [store(1, { deliveryFeeCents: cents }), store(2, { deliveryFeeCents: cents })];
  assert.deepEqual(where(optimize(items, fee(399))), { 1: 2, 2: 2 }); // 2100 + 399 beats 2000 + 798
  assert.deepEqual(where(optimize(items, fee(50))), { 1: 1, 2: 2 }); // 2000 + 100 beats 2100 + 50
});

test("percentage fee, its minimum, and quantity are all charged", () => {
  const [s] = optimize([item(1, { 1: 250 }, 4)], [store(1, { serviceFeePct: 0.05, deliveryFeeCents: 399 })]).stores;
  assert.deepEqual([s.subtotalCents, s.serviceFeeCents, s.deliveryFeeCents, s.totalCents], [1000, 50, 399, 1449]);
  const [min] = optimize([item(1, { 1: 1000 })], [store(1, { serviceFeePct: 0.05, serviceFeeMinCents: 200 })]).stores;
  assert.equal(min.serviceFeeCents, 200);
});

test("the percentage fee can make a cheaper shelf price the dearer choice", () => {
  const plan = optimize([item(1, { 1: 1000, 2: 1040 })], [store(1, { serviceFeePct: 0.1 }), store(2, { serviceFeePct: 0.02 })]);
  assert.deepEqual(where(plan), { 1: 2 });
});

test("delivery is free at the threshold, not a cent below it", () => {
  const s = store(1, { deliveryFeeCents: 399, freeOverCents: 3500 });
  assert.equal(optimize([item(1, { 1: 3500 })], [s]).feesCents, 0);
  assert.equal(optimize([item(1, { 1: 3499 })], [s]).feesCents, 399);
});

test("equal totals go to fewer stores, then to the first store", () => {
  assert.deepEqual(where(optimize([item(1, { 1: 100, 2: 100 }), item(2, { 1: 300, 2: 300 })], [store(1), store(2)])), { 1: 1, 2: 1 });
  assert.deepEqual(where(optimize([item(1, { 1: 100, 2: 100 })], [store(2), store(1)])), { 1: 2 });
});

test("out of stock is routed around, and reported when nowhere has it", () => {
  const plan = optimize([item(1, { 1: -100, 2: 500 }), item(2, { 1: -100 }), item(3, {})], [store(1), store(2)]);
  assert.deepEqual(where(plan), { 1: 2 });
  assert.deepEqual(plan.unassigned.map((u) => [u.itemId, u.reason]), [[2, "out of stock at every linked store"], [3, "no priced store link"]]);
});

test("a minimum is met by another split when there is one, else relaxed and flagged", () => {
  const stores = [store(1, { minOrderCents: 1000 }), store(2)];
  assert.deepEqual(where(optimize([item(1, { 1: 500, 2: 600 })], stores)), { 1: 2 });
  const plan = optimize([item(1, { 1: 500 })], stores);
  assert.equal(plan.feasible, false);
  assert.equal(plan.relaxedMinimums, true);
  assert.equal(plan.stores[0].belowMinimum, true);
});

// The documented trade-off of a heuristic. Item 1 is only at A ($6), item 2 only
// at B ($6), item 3 is $3 at A and $4 at B, and B has a $10 minimum. Buying item
// 3 at B costs $1 more and meets the minimum (total $16). The planner assigns
// each item on its own first, sends item 3 to A, and reports B as short.
test("known limit: it does not move an item to lift a store over its minimum", () => {
  const A = 1, B = 2;
  const plan = optimize([item(1, { [A]: 600 }), item(2, { [B]: 600 }), item(3, { [A]: 300, [B]: 400 })], [store(A), store(B, { minOrderCents: 1000 })]);
  assert.deepEqual(where(plan), { 1: A, 2: B, 3: A });
  assert.equal(plan.totalCents, 1500);
  assert.equal(plan.feasible, false);
  assert.equal(plan.relaxedMinimums, true);
  assert.equal(plan.stores.find((s) => s.storeId === B)!.belowMinimum, true);
});

test("too many stores is refused out loud, never cut short", () => {
  const stores = (n: number) => Array.from({ length: n }, (_, i) => store(i + 1));
  const prices = (n: number) => Object.fromEntries(stores(n).map((s) => [s.id, 100 + s.id]));
  assert.equal(MAX_OPTIMIZER_STORES, 12);
  const at = optimize([item(1, prices(12))], stores(12));
  assert.equal(at.error, undefined);
  assert.deepEqual(where(at), { 1: 1 });
  for (const n of [13, 40]) {
    const over = optimize([item(1, prices(n))], stores(n));
    assert.equal(over.error, "Too many enabled stores for the optimizer (max 12). Disable extra stores in Settings and try again.");
    assert.equal(over.feasible, false);
    assert.deepEqual(over.stores, []);
    assert.equal(over.totalCents, 0);
  }
  // Stores that sell nothing on the list do not count.
  assert.equal(optimize([item(1, { 1: 100 })], stores(40)).error, undefined);
});

test("an empty list is an empty plan", () => {
  const plan = optimize([], [store(1)]);
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.stores, []);
});
