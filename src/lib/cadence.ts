// Restock-cadence math. Pure + dependency-free so both server actions and the
// dashboard can share it. An item with a cadenceDays is "due" once that many
// days have passed since it was last ordered (or immediately, if never ordered).

const DAY_MS = 1000 * 60 * 60 * 24;

export type CadenceItem = {
  cadenceDays: number | null;
  lastOrderedAt: Date | null;
};

// When the item next becomes due, or null if it has no cadence.
export function nextDueAt(item: CadenceItem): Date | null {
  if (item.cadenceDays == null) return null;
  if (!item.lastOrderedAt) return new Date(0); // never ordered → due now
  return new Date(item.lastOrderedAt.getTime() + item.cadenceDays * DAY_MS);
}

// True when the item is due for a restock as of `now`.
export function isDue(item: CadenceItem, now: Date = new Date()): boolean {
  const due = nextDueAt(item);
  return due != null && due.getTime() <= now.getTime();
}

// Whole days until due (negative = overdue). null when no cadence.
export function daysUntilDue(item: CadenceItem, now: Date = new Date()): number | null {
  const due = nextDueAt(item);
  if (due == null) return null;
  return Math.round((due.getTime() - now.getTime()) / DAY_MS);
}
