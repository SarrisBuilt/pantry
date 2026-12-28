import type { Prisma } from "@prisma/client";

// What a cart fill did to each line, and the inventory change that follows.
// Shared by the one-store and the smart runs so both record the same truth.

export type BotLineResult = { name: string; added: boolean; qty?: number; alreadyInCart?: boolean; reason?: string };

export type StoreFill = {
  cartUrl: string;
  addedCount: number;
  failedCount: number;
  results: BotLineResult[];
  cancelled: boolean;
  cart: { subtotal: number | null; cartText: string } | null;
  error?: string;
};

export type LineOutcome = { added: boolean; units: number; note: string | null };

/**
 * `result` is the bot's result at the same position as the line, or undefined
 * when a cancelled run never reached it. `units` is how many of the planned ones
 * are in the cart: extra units that were already there are not this run's.
 */
export function lineOutcome(result: BotLineResult | undefined, plannedQty: number): LineOutcome {
  if (!result) return { added: false, units: 0, note: "cancelled before this item" };
  if (!result.added) return { added: false, units: 0, note: result.reason ?? "unknown" };
  const units = Math.min(result.qty ?? plannedQty, plannedQty);
  const notes = [
    result.alreadyInCart ? "already in cart" : null,
    units < plannedQty ? `only ${units} of ${plannedQty} in the cart` : null,
  ].filter(Boolean);
  return { added: true, units, note: notes.join("; ") || null };
}

/**
 * Items that made it into a cart count as restocked: no longer needed, cadence
 * restarted, units added on top of what is left at home. Everything else is
 * not touched and stays marked as needed.
 */
export async function restockItems(tx: Prisma.TransactionClient, unitsByItem: Map<number, number>): Promise<void> {
  if (unitsByItem.size === 0) return;
  const items = await tx.item.findMany({ where: { id: { in: [...unitsByItem.keys()] } } });
  for (const it of items) {
    await tx.item.update({
      where: { id: it.id },
      data: {
        lastOrderedAt: new Date(),
        lowStock: false,
        onHand: Math.min(99, it.onHand + (unitsByItem.get(it.id) ?? 0)),
      },
    });
  }
}
