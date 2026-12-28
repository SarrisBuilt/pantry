import "server-only";
import { withHouseholdScope } from "@/lib/tenant";

// Scouted prices older than this are re-checked; fresher ones are trusted.
// With a nightly call to /api/cron/scout, daytime plans always find fresh prices
// and skip the slow part.
export const PRICE_MAX_AGE_MS = 24 * 3600_000;

export type ScoutSummary = {
  checked: number;
  updated: number;
  skippedFresh: number;
  failed: { name: string; store: string; reason: string }[];
  // User cancelled mid-scout: prices already fetched are still written back
  // (read-only work, nothing to undo), the rest were never visited.
  cancelled: boolean;
};

type ScoutTask = { id: number; slug: string; url: string; name: string; store: string };

type ScoutResult = {
  id: number;
  ok: boolean;
  priceCents?: number;
  inStock?: boolean;
  unavailable?: boolean;
  reason?: string;
};

// Shopper agent: re-price every (pinned, Instacart) store link for the
// household's items at its enabled stores. onlyNeeded limits to items marked "need" (a build run);
// force ignores the freshness window. The slow bot runs OUTSIDE any DB
// transaction; results are written back in a second scoped pass.
export async function scoutPricesForHousehold(
  householdId: number,
  opts: {
    onlyNeeded?: boolean;
    maxAgeMs?: number;
    force?: boolean;
    onProgress?: (info: { step?: number; total?: number; detail?: string }) => void;
    isCancelled?: () => boolean;
  } = {},
): Promise<ScoutSummary> {
  const cutoff = new Date(Date.now() - (opts.maxAgeMs ?? PRICE_MAX_AGE_MS));

  let skippedFresh = 0;
  const tasks: ScoutTask[] = await withHouseholdScope(householdId, async (tx) => {
    const items = await tx.item.findMany({
      where: { householdId, ...(opts.onlyNeeded ? { lowStock: true } : {}) },
      include: { mappings: { where: { store: { enabled: true } }, include: { store: true } } },
    });
    const out: ScoutTask[] = [];
    for (const it of items) {
      for (const m of it.mappings) {
        if (!m.externalRef) continue;
        if (!opts.force && m.checkedAt && m.checkedAt > cutoff) {
          skippedFresh++;
          continue;
        }
        out.push({ id: m.id, slug: m.store.slug, url: m.externalRef, name: it.name, store: m.store.label });
      }
    }
    return out;
  });

  if (tasks.length === 0) return { checked: 0, updated: 0, skippedFresh, failed: [], cancelled: false };

  const { scoutPrices } = await import("@/lib/instacart-bot.mjs");
  const results = (await scoutPrices(tasks, {
    onProgress: opts.onProgress,
    isCancelled: opts.isCancelled,
  })) as ScoutResult[];
  const byId = new Map(results.map((r) => [r.id, r]));

  let updated = 0;
  const failed: ScoutSummary["failed"] = [];
  // A link edited or removed while the browser ran matches nothing below: the
  // price read belongs to the old product.
  await withHouseholdScope(householdId, async (tx) => {
    for (const t of tasks) {
      const r = byId.get(t.id);
      if (!r) continue;
      if (r.ok) {
        await tx.itemMapping.updateMany({
          where: { id: t.id, externalRef: t.url },
          data: { priceCents: r.priceCents, inStock: r.inStock ?? true, checkedAt: new Date() },
        });
        updated++;
      } else if (r.unavailable) {
        // The page confirmed the product isn't sold there: cache that fact so
        // the optimizer routes around it. Keep any old price for reference.
        await tx.itemMapping.updateMany({
          where: { id: t.id, externalRef: t.url },
          data: { inStock: false, checkedAt: new Date() },
        });
        failed.push({ name: t.name, store: t.store, reason: r.reason ?? "unavailable" });
      } else {
        // Transient failure (timeout, DOM hiccup): leave the cache untouched.
        failed.push({ name: t.name, store: t.store, reason: r.reason ?? "unknown" });
      }
    }
  });

  return {
    checked: tasks.length,
    updated,
    skippedFresh,
    failed,
    cancelled: opts.isCancelled?.() === true,
  };
}
