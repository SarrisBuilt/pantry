"use server";
import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireSession } from "@/lib/auth";
import { isValidStoreSlug } from "@/lib/instacart-url";
import { fetchFitTargets, fitPeer, fitPeerStatus, peerErrorText, pingMcpServer } from "@/lib/mcp-client";
import { MAX_OPTIMIZER_STORES } from "@/lib/optimizer";
import { lockStoreForChange } from "@/lib/store-lock";
import { withHouseholdScope } from "@/lib/tenant";

export type StoreActionResult = { ok: boolean; message: string };

// Shares the lock space used in lib/pantry.ts, with its own first key: counting
// enabled stores and then adding one must not race with itself.
const STORE_LOCK = 3009;

const cents = z.coerce.number({ error: "Enter an amount in dollars" }).min(0).max(1000).transform((d) => Math.round(d * 100));

const storeInput = z.object({
  label: z.string().trim().min(1, "Give the store a name").max(60),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .refine(isValidStoreSlug, 'That is not a valid store slug. It is the part after /store/ in the address, such as "aldi".'),
  deliveryFee: cents,
  serviceFeePct: z.coerce.number({ error: "Enter a percentage" }).min(0).max(100),
  serviceFeeMin: cents,
  // Blank means delivery is never free.
  freeOver: z.union([z.literal("").transform(() => null), cents]),
  minOrder: cents,
});

function readStore(formData: FormData): { error: string } | { data: Omit<Prisma.StoreUncheckedCreateInput, "householdId"> } {
  const parsed = storeInput.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const v = parsed.data;
  return {
    data: {
      label: v.label,
      slug: v.slug,
      deliveryFeeCents: v.deliveryFee,
      serviceFeePct: v.serviceFeePct / 100,
      serviceFeeMinCents: v.serviceFeeMin,
      freeOverCents: v.freeOver,
      minOrderCents: v.minOrder,
    },
  };
}

/** Nothing points at the store, so its slug can change and it can be deleted. */
const UNUSED = { mappings: { none: {} }, runItems: { none: {} }, cartLinks: { none: {} } } satisfies Prisma.StoreWhereInput;

async function withStoreLock(fn: (tx: Prisma.TransactionClient, householdId: number) => Promise<StoreActionResult>) {
  const { householdId } = await requireSession();
  const result = await withHouseholdScope(householdId, async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${STORE_LOCK}, ${householdId})`);
    return fn(tx, householdId);
  });
  if (result.ok) {
    revalidatePath("/");
    revalidatePath("/settings");
  }
  return result;
}

const fail = (message: string): StoreActionResult => ({ ok: false, message });
const TOO_MANY = `You can have up to ${MAX_OPTIMIZER_STORES} enabled stores. Disable one first.`;
const isFull = async (tx: Prisma.TransactionClient) => (await tx.store.count({ where: { enabled: true } })) >= MAX_OPTIMIZER_STORES;

export async function addStoreAction(_prev: StoreActionResult | null, formData: FormData): Promise<StoreActionResult> {
  const input = readStore(formData);
  if ("error" in input) return fail(input.error);
  return withStoreLock(async (tx, householdId) => {
    const same = await tx.store.findFirst({ where: { slug: input.data.slug } });
    if (same) return fail(`"${same.slug}" is already set up as ${same.label}${same.enabled ? "" : " (disabled; enable it below)"}.`);
    if (await isFull(tx)) return fail(TOO_MANY);
    const store = await tx.store.create({ data: { ...input.data, householdId } });
    return { ok: true, message: `Added ${store.label}.` };
  });
}

export async function updateStoreAction(_prev: StoreActionResult | null, formData: FormData): Promise<StoreActionResult> {
  const id = z.coerce.number().int().positive().parse(formData.get("storeId"));
  const input = readStore(formData);
  if ("error" in input) return fail(input.error);
  return withStoreLock(async (tx) => {
    await lockStoreForChange(tx, id);
    const store = await tx.store.findUniqueOrThrow({ where: { id } });
    if (input.data.slug !== store.slug) {
      if (!(await tx.store.findFirst({ where: { id, ...UNUSED } }))) {
        return fail(
          `The slug of ${store.label} cannot change: saved products or past carts already use it. Disable this store and add the new one instead.`,
        );
      }
      if (await tx.store.findFirst({ where: { slug: input.data.slug } })) return fail(`"${input.data.slug}" is already set up.`);
    }
    await tx.store.update({ where: { id }, data: input.data });
    return { ok: true, message: "Saved." };
  });
}

export async function setStoreEnabledAction(_prev: StoreActionResult | null, formData: FormData): Promise<StoreActionResult> {
  const id = z.coerce.number().int().positive().parse(formData.get("storeId"));
  const enabled = formData.get("enabled") === "1";
  return withStoreLock(async (tx) => {
    const store = await tx.store.findUniqueOrThrow({ where: { id } });
    if (store.enabled === enabled) return { ok: true, message: "Saved." };
    if (enabled && (await isFull(tx))) return fail(TOO_MANY);
    await tx.store.update({ where: { id }, data: { enabled } });
    return { ok: true, message: enabled ? `${store.label} is on.` : `${store.label} is off. Its links and history are kept.` };
  });
}

export async function deleteStoreAction(_prev: StoreActionResult | null, formData: FormData): Promise<StoreActionResult> {
  const id = z.coerce.number().int().positive().parse(formData.get("storeId"));
  return withStoreLock(async (tx) => {
    await lockStoreForChange(tx, id);
    // The guard is part of the delete itself, whatever the page showed.
    const gone = await tx.store.deleteMany({ where: { id, ...UNUSED } });
    return gone.count > 0
      ? { ok: true, message: "Store deleted." }
      : fail("This store has saved products or past carts, so it cannot be deleted. Disable it instead.");
  });
}

/** Asks Fit for real: does it answer, and with which targets. Changes nothing there. */
export async function testFitMcpAction(): Promise<StoreActionResult> {
  await requireSession();
  const peer = fitPeer();
  if (!peer) return fail(fitPeerStatus().hint);
  try {
    await pingMcpServer(peer);
    const { dailyCalories, dailyProtein } = await fetchFitTargets(peer);
    const targets = [
      dailyCalories != null && `${Math.round(dailyCalories).toLocaleString("en-US")} kcal`,
      dailyProtein != null && `${Math.round(dailyProtein).toLocaleString("en-US")} g protein`,
    ].filter(Boolean);
    return { ok: true, message: `Connected · ${targets.join(" / ") || "Fit has no daily targets yet"}` };
  } catch (err) {
    return fail(`Failed: ${peerErrorText(err)}`);
  }
}
