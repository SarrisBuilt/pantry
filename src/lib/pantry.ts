import "server-only";
import { botErrorMessage } from "@/lib/bot-errors";
import { parseInstacartProductUrl } from "@/lib/instacart-url";
import { titleFromProductUrl } from "@/lib/pack-size";
import { acquireBotLock, endProgress, isCancelRequested, releaseBotLock, startProgress, updateProgress } from "@/lib/progress";
import { lineOutcome, restockItems, type StoreFill } from "@/lib/stage-outcome";
import { assignStores } from "@/lib/store-choice";
import { lockStoresForUse } from "@/lib/store-lock";
import { withHouseholdScope } from "@/lib/tenant";

// Inventory changes and one-store cart filling. Every call takes the household
// and runs inside withHouseholdScope, so the database keeps it to that
// household's rows.

/** First key of the advisory locks that make "check, then insert" hold. */
const LOCK_SPACE = 3008;

// Reaching 0 on hand marks the item needed, so it flows into every cart path;
// leaving 0 clears it. Any other change leaves a hand-set flag alone.
export function lowStockTransition(prevOnHand: number, nextOnHand: number): { lowStock?: boolean } {
  if (nextOnHand === 0 && prevOnHand > 0) return { lowStock: true };
  if (nextOnHand > 0 && prevOnHand === 0) return { lowStock: false };
  return {};
}

/** Change an item's on-hand count to whatever `next` returns, kept within 0..99. */
export async function changeOnHand(householdId: number, itemId: number, next: (onHand: number) => number): Promise<void> {
  await withHouseholdScope(householdId, async (tx) => {
    const item = await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    const onHand = Math.min(99, Math.max(0, next(item.onHand)));
    if (onHand === item.onHand) return;
    await tx.item.update({ where: { id: itemId }, data: { onHand, ...lowStockTransition(item.onHand, onHand) } });
  });
}

export type NewItem = {
  name: string;
  productUrl: string;
  storeId: number | null;
  defaultQty: number;
  cadenceDays: number | null;
  category: string | null;
};

export type AddItemOutcome =
  | { ok: true; item: { id: number; name: string }; linked: boolean }
  | { ok: false; reason: "link" | "name" | "store" | "duplicate"; message: string };

/**
 * Add an item. With an Instacart product link the store comes from the link,
 * the name defaults to the product's, and the item is pinned to that product.
 * Without one it is found by name search at the chosen store. A name or product
 * already in the household is refused; the advisory lock makes that check hold
 * when two adds race.
 */
export async function addPantryItem(householdId: number, input: NewItem): Promise<AddItemOutcome> {
  const rawUrl = input.productUrl.trim();
  let link: { url: string; slug: string; productId: string } | null = null;
  if (rawUrl) {
    const parsed = parseInstacartProductUrl(rawUrl);
    if (!parsed.ok) return { ok: false, reason: "link", message: parsed.error };
    if (!parsed.retailerSlug) {
      return {
        ok: false,
        reason: "link",
        message: "That link does not say which store it is from. Open the product inside a store on instacart.com and copy its address again.",
      };
    }
    link = { url: parsed.normalizedUrl, slug: parsed.retailerSlug, productId: parsed.productId };
  }

  // A link with no words in it gets a placeholder; the store finder then names
  // the item from the product page.
  const given = input.name.trim() || (link ? titleFromProductUrl(link.url) : null);
  const name = (given || (link ? PLACEHOLDER_NAME : "")).replace(/\s+/g, " ").slice(0, 120);
  if (!name) return { ok: false, reason: "name", message: "Paste a product link, or type a name." };
  if (!link && input.storeId === null) return { ok: false, reason: "store", message: "Pick a store." };

  return withHouseholdScope(householdId, async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${LOCK_SPACE}, ${householdId})`);
    const wanted = link ? { slug: link.slug } : { id: input.storeId! };
    const found = await tx.store.findFirst({ where: wanted });
    if (found) await lockStoresForUse(tx, [found.id]);
    // Read again under the lock: its slug may have just changed.
    const store = found && (await tx.store.findFirst({ where: { ...wanted, id: found.id } }));
    if (!store) {
      const which = link ? `Store "${link.slug}"` : "That store";
      return { ok: false, reason: "store", message: `${which} is not configured yet. Add it in Stores & Settings first.` };
    }
    if (!store.enabled) {
      return { ok: false, reason: "store", message: `${store.label} is switched off. Enable it in Stores & Settings first.` };
    }

    // Two products still waiting for their names share the placeholder; the
    // product number below catches a real repeat.
    const same = given ? await tx.item.findFirst({ where: { name: { equals: name, mode: "insensitive" } } }) : null;
    if (same) return { ok: false, reason: "duplicate", message: `${same.name} is already on the list.` };
    if (link) {
      const near = await tx.itemMapping.findMany({
        where: { externalRef: { contains: `/products/${link.productId}` } },
        include: { item: true },
      });
      const pinned = near.find((m) => {
        const p = parseInstacartProductUrl(m.externalRef);
        return p.ok && p.productId === link.productId;
      });
      if (pinned) {
        return { ok: false, reason: "duplicate", message: `That product is already on the list as ${pinned.item.name}.` };
      }
    }

    const item = await tx.item.create({
      data: {
        householdId,
        name,
        defaultQty: input.defaultQty,
        // New items start stocked at their order quantity.
        onHand: input.defaultQty,
        cadenceDays: input.cadenceDays,
        category: input.category,
      },
    });
    await tx.itemMapping.create({
      data: { itemId: item.id, storeId: store.id, externalRef: link?.url ?? "", matchedVia: link ? "PINNED" : "SEARCH" },
    });
    return { ok: true, item: { id: item.id, name: item.name }, linked: link !== null };
  });
}

/** Name of an item added from a link that has no words in it. */
export const PLACEHOLDER_NAME = "New item";

export type StageResult = {
  ok: boolean;
  message: string;
  cartUrl?: string;
  added?: number;
  failed?: number;
};

// Fill one store's real Instacart cart with every needed item assigned to it.
// Never checks out and never empties a cart. Takes the bot lock for the run.
export async function stageStore(householdId: number, storeId: number): Promise<StageResult> {
  if (!acquireBotLock()) return { ok: false, message: "Another run is using the browser. Try again in a moment." };
  try {
    const ctx = await withHouseholdScope(householdId, async (tx) => {
      const store = await tx.store.findUniqueOrThrow({ where: { id: storeId } });
      if (!store.enabled) return null;
      // Every mapping is needed here so the chooser can compare stores.
      const items = await tx.item.findMany({ where: { lowStock: true }, include: { mappings: true }, orderBy: { id: "asc" } });
      const enabled = await tx.store.findMany({ where: { enabled: true } });
      const at = assignStores(items, enabled.map((s) => s.id));
      return {
        label: store.label,
        slug: store.slug,
        lines: items
          .filter((i) => at.get(i.id) === storeId)
          .map((i) => ({
            itemId: i.id,
            name: i.name,
            qty: i.defaultQty,
            externalRef: i.mappings.find((m) => m.storeId === storeId)?.externalRef || null,
          })),
      };
    });
    if (!ctx) return { ok: false, message: "That store is switched off. Enable it in Stores & Settings first." };
    if (ctx.lines.length === 0) return { ok: false, message: "No items marked need for this store." };

    // Loaded on use so Playwright is not part of every page.
    const { stageCart } = await import("@/lib/instacart-bot.mjs");
    startProgress("stage", "starting up", { phase: "Filling cart", phaseCount: 1, total: ctx.lines.length });
    const out: StoreFill = await stageCart(
      ctx.slug,
      ctx.lines.map(({ name, qty, externalRef }) => ({ name, qty, externalRef })),
      { onProgress: updateProgress, isCancelled: isCancelRequested },
    );

    // results[i] belongs to lines[i]; a cancelled run stops short.
    const outcomes = ctx.lines.map((l, i) => ({ ...l, ...lineOutcome(out.results[i], l.qty) }));
    const added = outcomes.filter((o) => o.added);

    await withHouseholdScope(householdId, async (tx) => {
      await lockStoresForUse(tx, [storeId]);
      const run = await tx.listRun.create({
        data: { householdId, status: out.cancelled ? "CANCELLED" : "BUILT", error: out.error ?? null },
      });
      await tx.listRunItem.createMany({
        data: outcomes.map((o) => ({
          runId: run.id,
          itemId: o.itemId,
          storeId,
          qty: o.qty,
          externalRef: o.externalRef,
          matchedVia: o.externalRef ? "PINNED" : "SEARCH",
          added: o.added,
          note: o.note,
        })),
      });
      if (added.length > 0) {
        await tx.cartLink.create({ data: { runId: run.id, storeId, url: out.cartUrl, kind: "DEEPLINK" } });
      }
      await restockItems(tx, new Map(added.map((o) => [o.itemId, o.units])));
    });

    const counts = { added: added.length, failed: out.failedCount, ...(added.length > 0 ? { cartUrl: out.cartUrl } : {}) };
    if (out.cancelled) {
      return {
        ok: false,
        message: `Cancelled after adding ${added.length} item(s) to ${ctx.label}. Existing cart items were left untouched.`,
        ...counts,
      };
    }
    const misses = outcomes.filter((o) => !o.added);
    const missNote = misses.length > 0 ? ` Not added (still marked need): ${misses.map((m) => `${m.name} (${m.note})`).join("; ")}.` : "";
    return {
      ok: added.length > 0,
      message: `Added ${added.length} item(s) to your ${ctx.label} cart.${missNote}`,
      ...counts,
    };
  } catch (err) {
    return { ok: false, message: botErrorMessage(err, "Filling the cart") };
  } finally {
    releaseBotLock();
    endProgress();
  }
}
