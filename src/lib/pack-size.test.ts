// Run: node --test src/lib/pack-size.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { sizeFromProductUrl, sizeFromText, sizesClose, titleFromProductUrl } from "./pack-size.ts";

const u = (slug: string) => `https://www.instacart.com/products/123-${slug}?retailerSlug=costco`;

test("reads sizes from product URLs", () => {
  assert.deepEqual(sizeFromProductUrl(u("farmer-s-pick-organic-baby-spinach-5-oz")), { qty: 5, unit: "oz" });
  assert.deepEqual(sizeFromProductUrl(u("cheerios-whole-grain-oats-gluten-free-breakfast-cereal-8-900-oz")), { qty: 8.9, unit: "oz" });
  assert.deepEqual(sizeFromProductUrl(u("friendly-farms-whole-omega-3-milk-64-fl-oz")), { qty: 64, unit: "oz" });
  assert.equal(sizeFromProductUrl(u("simply-nature-organic-baby-arugula")), null);
  assert.equal(sizeFromProductUrl(u("cucumber-each"))?.unit, undefined);
});

test("reads sizes from card text", () => {
  assert.deepEqual(sizeFromText("Current price: $3.09 $309 Simply Nature Organic Baby Spinach 5 oz Many in stock Add"), { qty: 5, unit: "oz" });
  assert.equal(sizeFromText("Current price: $3.09 Buy 2 Save $1 Cereal")?.qty, undefined);
  assert.equal(Math.round(sizeFromText("Milk 0.5 gal")!.qty), 64);
});

test("close sizes", () => {
  assert.ok(sizesClose({ qty: 5, unit: "oz" }, { qty: 5, unit: "oz" }));
  assert.ok(sizesClose({ qty: 16, unit: "oz" }, { qty: 15, unit: "oz" }));
  assert.ok(!sizesClose({ qty: 12, unit: "oz" }, { qty: 8.9, unit: "oz" }));
  assert.ok(!sizesClose({ qty: 12, unit: "oz" }, { qty: 12, unit: "ct" }));
  assert.ok(!sizesClose(null, { qty: 12, unit: "oz" }));
});

test("titles from links", () => {
  assert.equal(titleFromProductUrl(u("daisy-sour-cream-16-oz")), "Daisy Sour Cream 16 oz");
  assert.equal(titleFromProductUrl(u("farmer-s-pick-organic-baby-spinach-5-oz")), "Farmer's Pick Organic Baby Spinach 5 oz");
  assert.equal(titleFromProductUrl(u("cheerios-cereal-12-000-oz")), "Cheerios Cereal 12 oz");
  assert.equal(titleFromProductUrl(u("cheerios-cereal-8-900-oz")), "Cheerios Cereal 8.9 oz");
});

test("multipacks and fractions are unknown, never equal to a single pack", () => {
  assert.equal(sizeFromProductUrl(u("yogurt-6-pack-5-3-oz")), null);
  assert.equal(sizeFromProductUrl(u("seltzer-12-x-12-fl-oz")), null);
  assert.deepEqual(sizeFromProductUrl(u("yogurt-5-3-oz")), { qty: 5.3, unit: "oz" });
  assert.equal(sizeFromText("Milk 1/2 gal"), null);
  assert.equal(sizeFromText("Yogurt 6 pack 5.3 oz"), null);
  assert.equal(sizeFromText("Polar Seltzer 12 x 12 fl oz"), null);
  assert.deepEqual(sizeFromText("Eggs 12 ct"), { qty: 12, unit: "ct" });
});

test("plural packs are multipacks too, through the URL-then-title fallback", () => {
  for (const slug of ["yogurt-6-packs-5-3-oz", "yogurt-6-pks-5-3-oz"]) {
    const url = u(slug);
    assert.equal(sizeFromProductUrl(url) ?? sizeFromText(titleFromProductUrl(url)!), null, slug);
  }
  assert.equal(sizeFromText("Yogurt 6 packs 5.3 oz"), null);
});
