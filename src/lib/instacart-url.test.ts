import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedInstacartPageUrl, isValidStoreSlug, parseInstacartProductUrl, productUrlForStore } from "./instacart-url.mjs";

test("store slugs", () => {
  for (const s of ["aldi", "costco", "target-corp", "7-eleven", "a", "a".repeat(64)]) assert.equal(isValidStoreSlug(s), true, s);
  for (const s of ["", "-aldi", "Aldi", "al di", "aldi/", "../x", "aldi?x", "aldi%2f", "a".repeat(65), "aldi\n", null, undefined, 7, ["aldi"]]) {
    assert.equal(isValidStoreSlug(s), false, JSON.stringify(s));
  }
  for (const s of ["retailers", "checkout", "account", "orders", "login", "signup", "cart", "store"]) assert.equal(isValidStoreSlug(s), false, s);
});

test("both product link shapes, normalized", () => {
  assert.deepEqual(parseInstacartProductUrl("https://instacart.com/products/123-whole-milk-1-gal?retailerSlug=aldi&utm_source=x#top"), {
    ok: true, normalizedUrl: "https://www.instacart.com/products/123-whole-milk-1-gal?retailerSlug=aldi", productId: "123", retailerSlug: "aldi",
  });
  assert.deepEqual(parseInstacartProductUrl("https://www.instacart.com/store/costco/products/99"), {
    ok: true, normalizedUrl: "https://www.instacart.com/store/costco/products/99", productId: "99", retailerSlug: "costco",
  });
  assert.deepEqual(parseInstacartProductUrl("https://www.instacart.com/products/5"), {
    ok: true, normalizedUrl: "https://www.instacart.com/products/5", productId: "5", retailerSlug: null,
  });
  assert.equal(parseInstacartProductUrl("https://www.instacart.com/store/aldi/products/5?retailerSlug=aldi").ok, true);
});

test("anything that is not a plain Instacart product link is refused", () => {
  for (const url of [
    "", "not a url", null, 42, "/products/123",
    "http://www.instacart.com/products/123",
    "javascript:alert(1)//www.instacart.com/products/123",
    "file:///products/123",
    "https://user@www.instacart.com/products/123",
    "https://user:pw@www.instacart.com/products/123",
    "https://www.instacart.com@evil.example/products/123",
    "https://www.instacart.com:8443/products/123",
    "https://evil.example/products/123",
    "https://instacart.com.evil.example/products/123",
    "https://evil-instacart.com/products/123",
    "https://accounts.instacart.com/products/123",
    "https://www.instacart.com./products/123",
    "https://www.instacart.com/products/abc",
    "https://www.instacart.com/products/123/reviews",
    "https://www.instacart.com/store/aldi/storefront",
    "https://www.instacart.com/store/checkout/products/123",
    "https://www.instacart.com/store/Aldi/products/123",
    "https://www.instacart.com/store/aldi/products/123/../../../checkout",
    "https://www.instacart.com/products/123?retailerSlug=checkout",
    "https://www.instacart.com/products/123?retailerSlug=",
    "https://www.instacart.com/products/123?retailerSlug=../aldi",
    `https://www.instacart.com/products/123-${"a".repeat(2100)}`,
  ]) {
    const r = parseInstacartProductUrl(url);
    assert.equal(r.ok, false, String(url));
    assert.ok(!r.ok && r.error.length > 0);
  }
});

test("a link that names two stores is refused", () => {
  const twice = parseInstacartProductUrl("https://www.instacart.com/store/aldi/products/1?retailerSlug=costco");
  assert.match(twice.ok ? "" : twice.error, /two different stores/);
  assert.equal(parseInstacartProductUrl("https://www.instacart.com/products/1?retailerSlug=aldi&retailerSlug=costco").ok, false);
});

test("a product link is forced into one store", () => {
  assert.equal(productUrlForStore("https://www.instacart.com/products/1-milk", "aldi"), "https://www.instacart.com/products/1-milk?retailerSlug=aldi");
  assert.equal(productUrlForStore("https://www.instacart.com/products/1-milk?retailerSlug=costco", "aldi"), "https://www.instacart.com/products/1-milk?retailerSlug=aldi");
  assert.equal(productUrlForStore("https://www.instacart.com/store/costco/products/1", "aldi"), "https://www.instacart.com/store/aldi/products/1");
  assert.equal(productUrlForStore("https://www.instacart.com/products/1", "checkout"), null);
  assert.equal(productUrlForStore("https://evil.example/products/1", "aldi"), null);
});

test("pages the browser may land on after a redirect", () => {
  for (const url of ["https://www.instacart.com/store/aldi/storefront", "https://instacart.com/", "https://accounts.instacart.com/login"]) {
    assert.equal(isAllowedInstacartPageUrl(url), true, url);
  }
  for (const url of [
    "about:blank", "chrome-error://chromewebdata/", "http://www.instacart.com/", "https://evil.example/", "https://www.instacart.com.evil.example/",
    "https://x.instacart.com/", "https://www.instacart.com:444/", "https://a:b@www.instacart.com/", "", undefined,
  ]) assert.equal(isAllowedInstacartPageUrl(url), false, String(url));
});
