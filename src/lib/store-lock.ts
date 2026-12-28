import "server-only";
import type { Prisma } from "@prisma/client";

// A store's slug says which shop its saved links and carts belong to, so it must
// not change while something is being attached to the store. Both sides lock the
// store's row, and must do so BEFORE reading it: a later read in the same
// transaction then sees what a concurrent change left behind. The trigger in
// the first migration enforces the rule itself, whatever the app does.

/** Before saving a link, run line or cart for these stores. Holders do not block each other. */
export async function lockStoresForUse(tx: Prisma.TransactionClient, storeIds: Iterable<number>): Promise<void> {
  // Always in the same order, so two transactions cannot wait for each other.
  for (const id of [...new Set(storeIds)].sort((a, b) => a - b)) {
    await tx.$queryRaw`SELECT id FROM public."Store" WHERE id = ${id} FOR KEY SHARE`;
  }
}

/** Before changing or deleting a store. Waits for everything attaching to it. */
export async function lockStoreForChange(tx: Prisma.TransactionClient, storeId: number): Promise<void> {
  await tx.$queryRaw`SELECT id FROM public."Store" WHERE id = ${storeId} FOR UPDATE`;
}
