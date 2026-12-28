// Foldable grocery sections: canonical order first, unknown categories after.
// Shared by the dashboard and inventory pages so grouping never drifts.
export const CATEGORY_ORDER = ["Produce", "Meat", "Dairy", "Bakery", "Frozen", "Grains", "Pantry", "Snacks", "Beverages", "Drinks", "Household", "Pet", "Other"];

export function groupByCategory<T extends { category: string | null }>(
  items: T[],
): { grouped: Map<string, T[]>; orderedCats: string[] } {
  const grouped = new Map<string, T[]>();
  for (const it of items) {
    const cat = it.category ?? "Other";
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat)!.push(it);
  }
  const orderedCats = [...grouped.keys()].sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a);
    const ib = CATEGORY_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  return { grouped, orderedCats };
}
