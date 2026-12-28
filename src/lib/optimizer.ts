// Lowest-total cart planner. Pure math, no I/O: given each item's last-read
// price per store and each store's fee model, split the list across stores so
// that items + delivery fees + service fees come out low.
//
// This is a SUBSET-ENUMERATION HEURISTIC, not an exact solver. It tries every
// subset of the usable stores (12 stores = 4,095 subsets). Inside a subset each
// item independently takes its cheapest in-stock store by effective price (unit
// price x quantity, scaled by that store's % service fee). For a fixed subset
// that greedy choice is exact while fees are a linear percentage (up to
// rounding to whole cents).
// The nonlinear parts (flat delivery fee, free-delivery threshold, service-fee
// minimum, order minimum) are applied AFTER the items are assigned, so the
// planner never pays slightly more for one item in order to lift a store over
// its minimum or its free-delivery line. It can therefore miss a better split,
// or report a minimum as unmet when a different assignment would meet it; see
// "known limit" in optimizer.test.ts. The plan is shown for review for that
// reason. Ties go to fewer stores, then to store order.

/** Subsets double with every store, so the search is capped. */
export const MAX_OPTIMIZER_STORES = 12;

export type PlanItemOption = { storeId: number; priceCents: number; inStock: boolean };

export type PlanItemInput = {
  itemId: number;
  name: string;
  qty: number;
  options: PlanItemOption[];
};

export type PlanStoreInput = {
  id: number;
  label: string;
  deliveryFeeCents: number;
  serviceFeePct: number; // fraction: 0.07 = 7%
  serviceFeeMinCents: number;
  freeOverCents: number | null; // subtotal at/above which delivery is free
  minOrderCents: number; // store refuses orders under this subtotal
};

export type StorePlan = {
  storeId: number;
  label: string;
  lines: { itemId: number; name: string; qty: number; unitPriceCents: number; lineCents: number }[];
  subtotalCents: number;
  deliveryFeeCents: number;
  serviceFeeCents: number;
  totalCents: number;
  belowMinimum: boolean;
};

export type Plan = {
  feasible: boolean; // false when an order minimum had to be relaxed, or on error
  relaxedMinimums: boolean;
  stores: StorePlan[];
  unassigned: { itemId: number; name: string; reason: string }[];
  itemsCents: number;
  feesCents: number;
  totalCents: number;
  error?: string; // the planner refused to run; there is no plan
};

function feesFor(store: PlanStoreInput, subtotalCents: number): { delivery: number; service: number } {
  if (subtotalCents <= 0) return { delivery: 0, service: 0 };
  const delivery =
    store.freeOverCents != null && subtotalCents >= store.freeOverCents ? 0 : store.deliveryFeeCents;
  const service = Math.max(Math.round(subtotalCents * store.serviceFeePct), store.serviceFeeMinCents);
  return { delivery, service };
}

function buildStorePlans(
  subset: PlanStoreInput[],
  items: PlanItemInput[],
): { plans: Map<number, StorePlan>; covered: boolean } {
  const byStore = new Map(subset.map((s) => [s.id, s]));
  const plans = new Map<number, StorePlan>();
  for (const item of items) {
    // Cheapest in-stock option within the subset by effective (fee-scaled) price.
    let best: { opt: PlanItemOption; effective: number } | null = null;
    for (const opt of item.options) {
      const store = byStore.get(opt.storeId);
      if (!store || !opt.inStock) continue;
      const effective = opt.priceCents * item.qty * (1 + store.serviceFeePct);
      if (!best || effective < best.effective) best = { opt, effective };
    }
    if (!best) return { plans, covered: false };
    const store = byStore.get(best.opt.storeId)!;
    let plan = plans.get(store.id);
    if (!plan) {
      plan = {
        storeId: store.id,
        label: store.label,
        lines: [],
        subtotalCents: 0,
        deliveryFeeCents: 0,
        serviceFeeCents: 0,
        totalCents: 0,
        belowMinimum: false,
      };
      plans.set(store.id, plan);
    }
    const lineCents = best.opt.priceCents * item.qty;
    plan.lines.push({
      itemId: item.itemId,
      name: item.name,
      qty: item.qty,
      unitPriceCents: best.opt.priceCents,
      lineCents,
    });
    plan.subtotalCents += lineCents;
  }
  return { plans, covered: true };
}

function finalizePlans(plans: Map<number, StorePlan>, byStore: Map<number, PlanStoreInput>) {
  let items = 0;
  let fees = 0;
  let minimumsOk = true;
  for (const plan of plans.values()) {
    const store = byStore.get(plan.storeId)!;
    const f = feesFor(store, plan.subtotalCents);
    plan.deliveryFeeCents = f.delivery;
    plan.serviceFeeCents = f.service;
    plan.totalCents = plan.subtotalCents + f.delivery + f.service;
    plan.belowMinimum = plan.subtotalCents > 0 && plan.subtotalCents < store.minOrderCents;
    if (plan.belowMinimum) minimumsOk = false;
    items += plan.subtotalCents;
    fees += f.delivery + f.service;
  }
  return { items, fees, total: items + fees, minimumsOk };
}

export function optimize(itemsInput: PlanItemInput[], storesInput: PlanStoreInput[]): Plan {
  const byStore = new Map(storesInput.map((s) => [s.id, s]));

  // Items with no usable option anywhere are reported, not planned.
  const unassigned: Plan["unassigned"] = [];
  const items: PlanItemInput[] = [];
  for (const it of itemsInput) {
    const usable = it.options.filter((o) => byStore.has(o.storeId));
    if (usable.length === 0) {
      unassigned.push({ itemId: it.itemId, name: it.name, reason: "no priced store link" });
      continue;
    }
    if (!usable.some((o) => o.inStock)) {
      unassigned.push({ itemId: it.itemId, name: it.name, reason: "out of stock at every linked store" });
      continue;
    }
    items.push({ ...it, options: usable });
  }

  if (items.length === 0) {
    return {
      feasible: unassigned.length === 0,
      relaxedMinimums: false,
      stores: [],
      unassigned,
      itemsCents: 0,
      feesCents: 0,
      totalCents: 0,
    };
  }

  // Only stores that can actually serve something.
  const candidateStores = storesInput.filter((s) =>
    items.some((it) => it.options.some((o) => o.storeId === s.id && o.inStock)),
  );

  if (candidateStores.length > MAX_OPTIMIZER_STORES) {
    return {
      feasible: false,
      relaxedMinimums: false,
      stores: [],
      unassigned,
      itemsCents: 0,
      feesCents: 0,
      totalCents: 0,
      error: `Too many enabled stores for the optimizer (max ${MAX_OPTIMIZER_STORES}). Disable extra stores in Settings and try again.`,
    };
  }

  type Candidate = {
    plans: Map<number, StorePlan>;
    total: number;
    storeCount: number;
    minimumsOk: boolean;
  };
  let best: Candidate | null = null; // best with minimums satisfied
  let bestRelaxed: Candidate | null = null; // best ignoring minimums (fallback)

  const n = candidateStores.length;
  for (let mask = 1; mask < 1 << n; mask++) {
    const subset = candidateStores.filter((_, i) => mask & (1 << i));
    const { plans, covered } = buildStorePlans(subset, items);
    if (!covered) continue;
    const fin = finalizePlans(plans, byStore);
    const cand: Candidate = {
      plans,
      total: fin.total,
      storeCount: plans.size,
      minimumsOk: fin.minimumsOk,
    };
    const better = (a: Candidate, b: Candidate | null) =>
      !b || a.total < b.total || (a.total === b.total && a.storeCount < b.storeCount);
    if (fin.minimumsOk && better(cand, best)) best = cand;
    if (better(cand, bestRelaxed)) bestRelaxed = cand;
  }

  const chosen = best ?? bestRelaxed;
  if (!chosen) {
    return {
      feasible: false,
      relaxedMinimums: false,
      stores: [],
      unassigned: [
        ...unassigned,
        ...items.map((it) => ({ itemId: it.itemId, name: it.name, reason: "no feasible store combination" })),
      ],
      itemsCents: 0,
      feesCents: 0,
      totalCents: 0,
    };
  }

  const stores = [...chosen.plans.values()].sort((a, b) => b.subtotalCents - a.subtotalCents);
  const itemsCents = stores.reduce((a, s) => a + s.subtotalCents, 0);
  const totalCents = stores.reduce((a, s) => a + s.totalCents, 0);
  return {
    feasible: chosen.minimumsOk,
    relaxedMinimums: !chosen.minimumsOk,
    stores,
    unassigned,
    itemsCents,
    feesCents: totalCents - itemsCents,
    totalCents,
  };
}
