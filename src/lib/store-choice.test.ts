// Run: node --test src/lib/store-choice.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignStores, rankStores, type ChoiceItem } from "./store-choice.ts";

const STORES = [1, 2, 4, 6];
const item = (id: number, prices: Record<number, number | null>, fav: number | null = null, out: number[] = []): ChoiceItem => ({
  id,
  favoriteStoreId: fav,
  mappings: Object.entries(prices).map(([s, p]) => ({ storeId: Number(s), priceCents: p, inStock: out.includes(Number(s)) ? false : true })),
});

test("ranks cheapest in stock first, unpriced after, favorite alone", () => {
  assert.deepEqual(rankStores(item(1, { 2: 500, 4: 300, 6: null }), STORES), [4, 2, 6]);
  assert.deepEqual(rankStores(item(1, { 2: 500, 4: 300 }, null, [4]), STORES), [2]);
  assert.deepEqual(rankStores(item(1, { 2: 500, 4: 300 }, 2), STORES), [2]);
  assert.deepEqual(rankStores(item(1, {}), STORES), []);
});

test("a favorite that is switched off is ignored, not a dead end", () => {
  assert.deepEqual(rankStores(item(1, { 2: 500, 4: 300 }, 3), STORES), [4, 2]);
  assert.equal(assignStores([item(1, { 2: 500 }, 3)], STORES).get(1), 2);
});

test("a store with under five items is dropped, its items move to their next store", () => {
  const big = [1, 2, 3, 4, 5].map((id) => item(id, { 2: 100 }));
  const out = assignStores([...big, item(9, { 6: 349, 2: 639 })], STORES);
  assert.equal(out.get(9), 2);
});

test("a favorite keeps its store, and so does an item linked only there", () => {
  const big = [1, 2, 3, 4, 5].map((id) => item(id, { 2: 100 }));
  assert.equal(assignStores([...big, item(9, { 6: 349, 2: 639 }, 6)], STORES).get(9), 6);
  const out = assignStores([...big, item(8, { 1: 365 }), item(9, { 1: 199, 2: 599 })], STORES);
  assert.equal(out.get(8), 1);
  assert.equal(out.get(9), 1); // that trip happens anyway, so the cheaper price stays
});

test("smallest store goes first, and the last store is never emptied", () => {
  const a = [1, 2, 3].map((id) => item(id, { 2: 100, 4: 200 }));
  const b = [4, 5].map((id) => item(id, { 2: 300, 4: 100 }));
  const out = assignStores([...a, ...b], STORES);
  assert.deepEqual([...out.values()], [2, 2, 2, 2, 2]);
});

test("an item that can't move stays, nothing is lost", () => {
  const out = assignStores([item(1, { 4: 100 }), item(2, { 6: 100, 4: 200 }), item(3, {})], STORES);
  assert.equal(out.get(1), 4);
  assert.equal(out.get(2), 4);
  assert.equal(out.get(3), null);
});
