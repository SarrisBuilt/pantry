// Instacart URL and store-slug validation. Pure ESM with no dependencies so the
// app (through instacart-url.ts), the browser engine and the command-line
// scripts all apply exactly the same rules. Everything the browser is told to
// open, and every page it lands on, goes through here.

/** Path segments after /store/ that are Instacart pages, not retailers. */
const RESERVED_SLUGS = new Set([
  "retailers",
  "checkout",
  "account",
  "orders",
  "login",
  "signup",
  "cart",
  "store",
]);
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRODUCT_PATH = /^\/products\/(\d+)(?:-[^/?#]+)?$/;
const STORE_PRODUCT_PATH = /^\/store\/([a-z0-9][a-z0-9-]{0,63})\/products\/(\d+)(?:-[^/?#]+)?$/;

const PRODUCT_HOSTS = new Set(["instacart.com", "www.instacart.com"]);
const PAGE_HOSTS = new Set([...PRODUCT_HOSTS, "accounts.instacart.com"]);

/**
 * @typedef {{ ok: true, normalizedUrl: string, productId: string, retailerSlug: string | null }} ParsedProductUrl
 * @typedef {{ ok: false, error: string }} ProductUrlError
 */

/**
 * @param {unknown} raw
 * @returns {URL | null} The URL when it is plain https with no credentials or port.
 */
function plainHttpsUrl(raw) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
}

/**
 * @param {unknown} slug
 * @returns {boolean}
 */
export function isValidStoreSlug(slug) {
  return typeof slug === "string" && SLUG.test(slug) && !RESERVED_SLUGS.has(slug);
}

/**
 * Accepts the two shapes Instacart hands out: /products/<id>-<words> and
 * /store/<slug>/products/<id>-<words>. The normalized URL keeps only the path
 * and the retailer; tracking parameters and fragments are dropped.
 *
 * @param {unknown} raw
 * @returns {ParsedProductUrl | ProductUrlError}
 */
export function parseInstacartProductUrl(raw) {
  const url = plainHttpsUrl(raw);
  if (!url) return { ok: false, error: "Use a full https:// Instacart product link." };
  if (!PRODUCT_HOSTS.has(url.hostname)) return { ok: false, error: "That link is not on instacart.com." };

  const inStore = url.pathname.match(STORE_PRODUCT_PATH);
  const plain = url.pathname.match(PRODUCT_PATH);
  if (!inStore && !plain) {
    return { ok: false, error: "That is not an Instacart product page. Open the product and copy its address." };
  }

  const pathSlug = inStore ? inStore[1] : null;
  const querySlugs = [...new Set(url.searchParams.getAll("retailerSlug"))];
  if (querySlugs.length > 1) return { ok: false, error: "That link names more than one store." };
  const querySlug = querySlugs.length ? querySlugs[0] : null;
  if ((pathSlug !== null && !isValidStoreSlug(pathSlug)) || (querySlug !== null && !isValidStoreSlug(querySlug))) {
    return { ok: false, error: "That link does not name a valid Instacart store." };
  }
  if (pathSlug && querySlug && pathSlug !== querySlug) {
    return { ok: false, error: `That link names two different stores (${pathSlug} and ${querySlug}).` };
  }

  const query = !pathSlug && querySlug ? `?retailerSlug=${querySlug}` : "";
  return {
    ok: true,
    normalizedUrl: `https://www.instacart.com${url.pathname}${query}`,
    productId: inStore ? inStore[2] : /** @type {RegExpMatchArray} */ (plain)[1],
    retailerSlug: pathSlug ?? querySlug,
  };
}

/**
 * The same product, opened in one store's context. A link that names no store
 * opens in whichever store Instacart last used, and its Add button then fills
 * THAT store's cart, so the store is always forced.
 *
 * @param {unknown} raw
 * @param {string} slug
 * @returns {string | null} null when the link or the slug is not valid.
 */
export function productUrlForStore(raw, slug) {
  const parsed = parseInstacartProductUrl(raw);
  if (!parsed.ok || !isValidStoreSlug(slug)) return null;
  const url = new URL(parsed.normalizedUrl);
  if (url.pathname.startsWith("/store/")) url.pathname = url.pathname.replace(/^\/store\/[^/]+/, `/store/${slug}`);
  else url.searchParams.set("retailerSlug", slug);
  return url.toString();
}

/**
 * True for a page the browser is allowed to be on. Checked after every
 * navigation, because a redirect can leave Instacart.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isAllowedInstacartPageUrl(raw) {
  const url = plainHttpsUrl(raw);
  return url !== null && PAGE_HOSTS.has(url.hostname);
}
