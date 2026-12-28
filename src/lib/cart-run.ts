import "server-only";
import { Prisma } from "@prisma/client";
import { optimize, type Plan, type PlanItemInput } from "@/lib/optimizer";
import { scoutPricesForHousehold } from "@/lib/scout";
import { lineOutcome, restockItems, type StoreFill } from "@/lib/stage-outcome";
import { lockStoresForUse } from "@/lib/store-lock";
import { withHouseholdScope } from "@/lib/tenant";

// Smart cart run across stores.
//
//   planCartRun   re-reads stale prices for needed items, splits the list
//                 across stores, and parks the run at PLANNED for review.
//   stageCartRun  fills every planned cart, records what happened to each line,
//                 then compares each cart with the plan. Ends CONFIRMED, or
//                 FAILED with the differences listed, or CANCELLED.
//
// Carts are only ever added to. Cancelling stops the run where it is and keeps
// a record of what went in. The slow browser work runs outside any database
// transaction; every state change is saved on the ListRun row.

type Progress = (info: {
  phase?: string;
  phaseNum?: number;
  step?: number;
  total?: number;
  subStep?: number;
  subTotal?: number;
  detail?: string;
}) => void;

const toJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

export type PlannedRun = {
  runId: number;
  plan: Plan;
  scout: { checked: number; updated: number; failed: { name: string; store: string; reason: string }[] };
};

export async function planCartRun(
  householdId: number,
  onProgress?: Progress,
  isCancelled?: () => boolean,
): Promise<PlannedRun | { error: string } | { cancelled: true }> {
  onProgress?.({ phase: "Checking prices", phaseNum: 1, detail: "finding prices that need a refresh" });
  const scout = await scoutPricesForHousehold(householdId, { onlyNeeded: true, onProgress, isCancelled });

  // Cancelling here is free: prices already read are kept, and there is no run
  // row and no cart yet.
  if (scout.cancelled || isCancelled?.()) return { cancelled: true };

  const { items, stores } = await withHouseholdScope(householdId, async (tx) => {
    const needed = await tx.item.findMany({ where: { lowStock: true }, include: { mappings: true }, orderBy: { id: "asc" } });
    const items: PlanItemInput[] = needed.map((it) => ({
      itemId: it.id,
      name: it.name,
      qty: it.defaultQty,
      options: it.mappings
        .filter((m) => m.priceCents != null)
        .map((m) => ({ storeId: m.storeId, priceCents: m.priceCents!, inStock: m.inStock !== false })),
    }));
    return { items, stores: await tx.store.findMany({ where: { enabled: true }, orderBy: { id: "asc" } }) };
  });
  if (items.length === 0) return { error: "No items marked need." };

  onProgress?.({ phase: "Splitting across stores", phaseNum: 2, detail: "looking for the lowest total" });
  const plan = optimize(items, stores);
  if (plan.error) return { error: plan.error };

  const runId = await withHouseholdScope(householdId, async (tx) => {
    await lockStoresForUse(tx, plan.stores.map((s) => s.storeId));
    const run = await tx.listRun.create({ data: { householdId, status: "PLANNED", planJson: toJson(plan) } });
    const mappings = await tx.itemMapping.findMany({ where: { itemId: { in: items.map((i) => i.itemId) } } });
    await tx.listRunItem.createMany({
      data: plan.stores.flatMap((sp) =>
        sp.lines.map((line) => ({
          runId: run.id,
          itemId: line.itemId,
          storeId: sp.storeId,
          qty: line.qty,
          externalRef: mappings.find((m) => m.itemId === line.itemId && m.storeId === sp.storeId)?.externalRef ?? null,
          priceCents: line.unitPriceCents,
          added: false,
        })),
      ),
    });
    return run.id;
  });

  return { runId, plan, scout };
}

export type VerifyStoreReport = {
  storeId: number;
  label: string;
  planned: number;
  staged: number;
  found: number;
  missing: string[];
  planSubtotalCents: number;
  cartSubtotalCents: number | null;
  ok: boolean;
};

export type StageRunResult =
  | { status: "CONFIRMED" | "FAILED"; reports: VerifyStoreReport[] }
  | { status: "CANCELLED"; added: { label: string; count: number }[]; notAdded: number }
  | { error: string };

function nameTokens(name: string): string[] {
  return name.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);
}

export async function stageCartRun(
  householdId: number,
  runId: number,
  onProgress?: Progress,
  isCancelled?: () => boolean,
): Promise<StageRunResult> {
  const groups = await withHouseholdScope(householdId, async (tx) => {
    // Claim the run in one statement, so a second tap cannot fill twice.
    const claimed = await tx.listRun.updateMany({ where: { id: runId, status: "PLANNED" }, data: { status: "STAGING" } });
    if (claimed.count === 0) return null;
    const lines = await tx.listRunItem.findMany({ where: { runId }, include: { item: true, store: true }, orderBy: { id: "asc" } });
    const byStore = new Map<number, { storeId: number; label: string; slug: string; lines: typeof lines }>();
    for (const l of lines) {
      if (!byStore.has(l.storeId)) byStore.set(l.storeId, { storeId: l.storeId, label: l.store.label, slug: l.store.slug, lines: [] });
      byStore.get(l.storeId)!.lines.push(l);
    }
    return [...byStore.values()];
  });
  if (!groups) return { error: "That plan was already used or discarded." };

  const finish = (data: Prisma.ListRunUpdateInput) =>
    withHouseholdScope(householdId, (tx) => tx.listRun.update({ where: { id: runId }, data }));

  const bot = await import("@/lib/instacart-bot.mjs");
  let fills: (StoreFill & { key: number })[];
  try {
    onProgress?.({ phase: "Filling carts", phaseNum: 1, detail: `filling ${groups.length} cart(s)` });
    fills = await bot.stageCartsParallel(
      groups.map((g) => ({
        key: g.storeId,
        slug: g.slug,
        label: g.label,
        lines: g.lines.map((l) => ({ name: l.item.name, qty: l.qty, externalRef: l.externalRef })),
      })),
      { onProgress, isCancelled },
    );
  } catch (err) {
    // The engine throws only when nothing reached any cart.
    await finish({ status: "FAILED", error: `filling: ${err instanceof Error ? err.message : String(err)}` });
    throw err;
  }

  // One result per store, in the order given; results[i] belongs to lines[i].
  const stores = groups.map((g, gi) => ({
    ...g,
    fill: fills[gi],
    outcomes: g.lines.map((l, i) => ({ line: l, ...lineOutcome(fills[gi].results[i], l.qty) })),
  }));
  const addedAt = stores.map((s) => ({ label: s.label, count: s.outcomes.filter((o) => o.added).length }));
  const notAdded = stores.reduce((n, s) => n + s.outcomes.filter((o) => !o.added).length, 0);
  const cancelled = (): StageRunResult => ({ status: "CANCELLED", added: addedAt.filter((a) => a.count > 0), notAdded });

  // Save what really happened before anything else can go wrong: the carts
  // already hold these items, whether the run was cancelled or not.
  let stopped = fills.some((f) => f.cancelled) || isCancelled?.() === true;
  await withHouseholdScope(householdId, async (tx) => {
    await lockStoresForUse(tx, stores.map((s) => s.storeId));
    const units = new Map<number, number>();
    for (const s of stores) {
      for (const o of s.outcomes) {
        await tx.listRunItem.update({ where: { id: o.line.id }, data: { added: o.added, note: o.note } });
        if (o.added) units.set(o.line.itemId, o.units);
      }
      if (s.outcomes.some((o) => o.added)) {
        await tx.cartLink.create({ data: { runId, storeId: s.storeId, url: s.fill.cartUrl, kind: "DEEPLINK" } });
      }
    }
    await restockItems(tx, units);
    await tx.listRun.update({ where: { id: runId }, data: { status: stopped ? "CANCELLED" : "VERIFYING" } });
  });
  if (stopped) return cancelled();

  const reports: VerifyStoreReport[] = [];
  try {
    for (const [i, s] of stores.entries()) {
      if (isCancelled?.()) {
        stopped = true;
        break;
      }
      onProgress?.({ phase: "Checking carts", phaseNum: 2, step: i, total: stores.length, detail: `checking the ${s.label} cart` });
      // The cart was read on the filling tab; reopen it only when that failed.
      const cart = s.fill.cart ?? (await bot.inspectCart(s.slug));
      reports.push(checkCart(s, cart));
    }
  } catch (err) {
    await finish({ status: "FAILED", error: `checking: ${err instanceof Error ? err.message : String(err)}`, verifyJson: toJson(reports) });
    throw err;
  }
  if (stopped) {
    await finish({ status: "CANCELLED", verifyJson: toJson(reports) });
    return cancelled();
  }

  const status = reports.every((r) => r.ok) ? "CONFIRMED" : "FAILED";
  await finish({ status, verifyJson: toJson(reports) });
  return { status, reports };
}

// Compare a cart with its plan. The cart may already have held other things, so
// the test is that every planned item was added and is there, and that the
// subtotal covers the plan (with $3 of slack for prices that moved).
function checkCart(
  s: { storeId: number; label: string; outcomes: { line: { item: { name: string }; qty: number; priceCents: number | null }; added: boolean }[] },
  cart: { subtotal: number | null; cartText: string },
): VerifyStoreReport {
  const text = cart.cartText.toLowerCase();
  const isListed = (name: string) => {
    const toks = nameTokens(name);
    return toks.length === 0 || toks.some((t) => text.includes(t));
  };
  // No planned name at all in the text means the drawer could not be read, not
  // that the cart is empty; go by the per-item confirmations alone then.
  const readable = s.outcomes.some((o) => o.added && isListed(o.line.item.name));
  const missing = s.outcomes.filter((o) => !o.added || (readable && !isListed(o.line.item.name))).map((o) => o.line.item.name);
  const planSubtotalCents = s.outcomes.reduce((a, o) => a + (o.line.priceCents ?? 0) * o.line.qty, 0);
  const cartSubtotalCents = cart.subtotal != null ? Math.round(cart.subtotal * 100) : null;
  return {
    storeId: s.storeId,
    label: s.label,
    planned: s.outcomes.length,
    staged: s.outcomes.filter((o) => o.added).length,
    found: s.outcomes.length - missing.length,
    missing,
    planSubtotalCents,
    cartSubtotalCents,
    ok: missing.length === 0 && (cartSubtotalCents == null || cartSubtotalCents >= planSubtotalCents - 300),
  };
}

export async function discardRun(householdId: number, runId: number): Promise<void> {
  // Lines go with the run (cascade). A run already filling carts is kept.
  await withHouseholdScope(householdId, (tx) => tx.listRun.deleteMany({ where: { id: runId, status: "PLANNED" } }));
}
