// Which store is each needed item bought from?
//   favorite set    → that store, always (prices ignored). A favorite that is
//                     switched off in Settings is ignored until it is back on.
//   otherwise       → the cheapest linked store by cached scouted price
//                     (in-stock first; ties break to the lower store id);
//                     linked stores with no price rank after the priced ones.
// Then the small-store rule: a store left with fewer than
// MIN_ITEMS_PER_STORE needed items is dropped and its items move to their next
// linked store, smallest store first, so the order comes from fewer stores.
// A store is never dropped while an item can only come from it (its favorite,
// or its only link, e.g. the store it was added at). That trip happens anyway,
// so items cheapest there stay with it.
// Pure + shared so the dashboard and the staging action can't drift.

export const MIN_ITEMS_PER_STORE = 5;

export type ChoiceMapping = { storeId: number; priceCents: number | null; inStock: boolean | null };
export type ChoiceItem = { id: number; favoriteStoreId: number | null; mappings: ChoiceMapping[] };

/** The item's stores among `storeIds`, best first ([] = none it can be bought from). */
export function rankStores(item: ChoiceItem, storeIds: number[]): number[] {
  if (item.favoriteStoreId != null && storeIds.includes(item.favoriteStoreId)) return [item.favoriteStoreId];
  const linked = item.mappings.filter((m) => storeIds.includes(m.storeId));
  const inStock = linked.filter((m) => m.inStock !== false);
  return (inStock.length ? inStock : linked)
    .sort((a, b) => (a.priceCents ?? Infinity) - (b.priceCents ?? Infinity) || a.storeId - b.storeId)
    .map((m) => m.storeId);
}

/** The store per needed item (null = none), after the small-store rule. Pass only the needed items. */
export function assignStores(items: ChoiceItem[], storeIds: number[]): Map<number, number | null> {
  const ranked = new Map(items.map((it) => [it.id, rankStores(it, storeIds)]));
  const mustUse = new Set([...ranked.values()].filter((r) => r.length === 1).map((r) => r[0]));
  const open = new Set(storeIds);
  for (;;) {
    const pick = new Map([...ranked].map(([id, r]) => [id, r.find((s) => open.has(s)) ?? null]));
    const count = new Map<number, number>();
    for (const s of pick.values()) if (s != null) count.set(s, (count.get(s) ?? 0) + 1);
    const canEmpty = (s: number) =>
      [...pick].every(([id, p]) => p !== s || ranked.get(id)!.some((o) => o !== s && open.has(o)));
    const drop = [...count]
      .filter(([s, n]) => n < MIN_ITEMS_PER_STORE && !mustUse.has(s) && canEmpty(s))
      .sort((a, b) => a[1] - b[1] || a[0] - b[0])[0];
    if (!drop) return pick;
    open.delete(drop[0]);
  }
}
