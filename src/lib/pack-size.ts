// Package sizes for the store finder. A close match is linked on its own only
// when its package is about the same size as the product it stands in for: the
// optimizer compares prices per item, so a smaller pack at another store would
// look "cheaper" and win for the wrong reason.

export type PackSize = { qty: number; unit: "oz" | "ct" };

// Weight and volume share one scale: groceries mix "oz" and "fl oz" freely
// (milk is sold as both), and the check only needs to be roughly right.
const TO_OZ: Record<string, number> = {
  oz: 1,
  "fl oz": 1,
  lb: 16,
  lbs: 16,
  g: 1 / 28.35,
  kg: 35.27,
  ml: 1 / 29.57,
  l: 33.81,
  gal: 128,
};
const COUNT = new Set(["ct", "count", "pk", "pack", "each"]);

function toSize(qty: number, rawUnit: string): PackSize | null {
  const unit = rawUnit.toLowerCase().replace("-", " ");
  if (!Number.isFinite(qty) || qty <= 0) return null;
  if (unit in TO_OZ) return { qty: qty * TO_OZ[unit], unit: "oz" };
  if (COUNT.has(unit)) return { qty, unit: "ct" };
  return null;
}

// "/products/3131823-nature-s-promise-organic-baby-spinach-5-oz" -> 5 oz.
// Instacart writes decimals with a dash: "-8-900-oz" is 8.9 oz.
export function sizeFromProductUrl(url: string): PackSize | null {
  const m = url.match(/\/products\/\d+-([^/?#]+)/);
  if (!m) return null;
  const re = /(?:^|-)(\d+)(?:-(\d{1,3}))?-(fl-oz|oz|lbs|lb|ct|count|kg|g|ml|l|gal|pk|pack|each)(?=-|$)/g;
  let last: RegExpExecArray | null = null;
  for (let r = re.exec(m[1]); r; r = re.exec(m[1])) last = r;
  if (!last) return null;
  const size = toSize(Number(last[2] ? `${last[1]}.${last[2]}` : last[1]), last[3]);
  // A multipack ("6-pack-5-3-oz", "12-x-12-fl-oz") states the size of ONE
  // unit: reading it as the whole pack would make unequal packs look equal.
  if (size?.unit === "oz" && MULTIPACK_SLUG.test(m[1])) return null;
  return size;
}

const MULTIPACK_SLUG = /(^|-)(\d+-)?(pack|pk|ct|count|packs|pks|cans|bottles|cups)(-|$)|(^|-)\d+-x-\d/;
const MULTIPACK_TEXT = /\b\d+\s*(-\s*)?(pack|pk|ct|count|packs|pks|cans|bottles|cups)\b|\b\d+\s*x\s*\d/i;

// "Simply Nature Organic Baby Spinach 5 oz Many in stock" -> 5 oz.
export function sizeFromText(text: string): PackSize | null {
  const m = text.match(/(\d+(?:\.\d+)?)\s*(fl oz|oz|lbs|lb|ct|count|kg|g|ml|l|gal|pk|pack)\b/i);
  if (!m) return null;
  // "1/2 gal": a fraction, not 2 gal. Unsupported, so unknown.
  if (m.index! > 0 && text[m.index! - 1] === "/") return null;
  // A count AND a weight ("6 pack 5.3 oz"): which one is the whole pack is
  // unclear, so unknown.
  if (MULTIPACK_TEXT.test(text) && /\d\s*(fl oz|oz|lbs?|kg|g|ml|l|gal)\b/i.test(text)) return null;
  return toSize(Number(m[1]), m[2]);
}

// Same kind of unit and within 15% of each other.
export function sizesClose(a: PackSize | null, b: PackSize | null, tolerance = 0.15): boolean {
  if (!a || !b || a.unit !== b.unit) return false;
  return Math.abs(a.qty - b.qty) / Math.max(a.qty, b.qty) <= tolerance;
}

export function describeSize(s: PackSize | null): string {
  if (!s) return "size unknown";
  const q = Math.round(s.qty * 10) / 10;
  return s.unit === "ct" ? `${q} ct` : `${q} oz`;
}

// Product name from a product URL's slug, for a new item added by link:
// "/products/2692623-daisy-sour-cream-16-oz" -> "Daisy Sour Cream 16 oz".
export function titleFromProductUrl(url: string): string | null {
  const m = url.match(/\/products\/\d+-([^/?#]+)/);
  if (!m) return null;
  const words = m[1]
    .replace(/(\d+)-(\d{1,3})-(?=(fl-oz|oz|lb|lbs|ct|count|g|kg|ml|l|gal)(-|$))/g, "$1.$2-")
    .replace(/-s-/g, "'s-")
    .split("-")
    .filter(Boolean)
    .map((w) => (/^(oz|fl|lb|lbs|ct|g|kg|ml|l|gal)$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)));
  const title = words.join(" ").replace(/\.0+\b/g, "").replace(/(\.\d*?)0+\b/g, "$1").trim();
  return title.slice(0, 120) || null;
}
