"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { checkSubscriptions, providerLabel } from "@/lib/ai";
import { addCustomApiModel, changeAiPrefs, changeSubscription, removeCustomApiModel, updateAiPrefs } from "@/lib/ai-prefs";
import { requireSession } from "@/lib/auth";
import { withHouseholdScope } from "@/lib/tenant";
import { isDue } from "@/lib/cadence";
import { cleanText } from "@/lib/clean-text";
import { startProgress, updateProgress, endProgress, isCancelRequested, acquireBotLock, releaseBotLock } from "@/lib/progress";
import { scoutPricesForHousehold, PRICE_MAX_AGE_MS } from "@/lib/scout";
import { botErrorMessage } from "@/lib/bot-errors";
import { planCartRun, stageCartRun, discardRun } from "@/lib/cart-run";
import { addPantryItem, changeOnHand, stageStore, type StageResult } from "@/lib/pantry";
import { startFindMatches, insertLink, clearFindResult, type Suggestions } from "@/lib/find-matches";
import { parseInstacartProductUrl, productUrlForStore } from "@/lib/instacart-url";
import { MEAL_PROFILE_DEFAULTS, VERDICTS } from "@/lib/meal-profile";
import { callMcpTool, fitPeer, fitPeerStatus, peerErrorText, WRITE_TIMEOUT_MS } from "@/lib/mcp-client";
import { numberOrNull, storedRecipe } from "@/lib/recipe-json";
import { lockStoresForUse } from "@/lib/store-lock";
import { Prisma } from "@prisma/client";

const BUSY = "Another run is using the browser. Try again in a moment.";
const id = z.coerce.number().int().positive();
const CLI_PROVIDER = z.enum(["agy", "claude", "codex"]);

// Empty string → null; otherwise an int in range. HTML number inputs always
// post "" when blank, so optional-number fields need this shape.
const optionalDays = z
  .union([z.literal(""), z.coerce.number().int().min(1).max(365)])
  .transform((v) => (v === "" ? null : v))
  .nullable();

const optionalCategory = z
  .string()
  .trim()
  .max(40)
  .transform((v) => (v === "" ? null : v))
  .nullable();

const addItem = z.object({
  name: z.string().trim().max(120).default(""),
  productUrl: z.string().trim().max(2048).default(""),
  defaultQty: z.coerce.number().int().min(1).max(99).default(1),
  storeId: z.union([z.literal(""), id]).default(""),
  cadenceDays: optionalDays,
  category: optionalCategory,
});

export type AddItemResult = { ok: boolean; message: string };

// What to say about a form box that cannot be used, by field name.
const FIELD_RULES: Record<string, string> = {
  name: "The name can be up to 120 characters.",
  productUrl: "That product link is too long.",
  externalRef: "That product link is too long.",
  defaultQty: "The quantity must be a whole number from 1 to 99.",
  storeId: "Pick a store.",
  cadenceDays: "Restock days must be a whole number from 1 to 365, or blank.",
  category: "The section can be up to 40 characters.",
};
const refuse = (error: z.ZodError): AddItemResult => ({
  ok: false,
  message: FIELD_RULES[String(error.issues[0]?.path[0])] ?? "Something in the form is not valid. Reload the page and try again.",
});

// Add an item (rules in addPantryItem). When it came from a product link, the
// store finder then looks for it at the other stores in the background.
export async function addItemAction(_prev: AddItemResult | null, formData: FormData): Promise<AddItemResult> {
  const { householdId } = await requireSession();
  const form = addItem.safeParse({
    name: formData.get("name") ?? "",
    productUrl: formData.get("productUrl") ?? "",
    defaultQty: formData.get("defaultQty") ?? 1,
    storeId: formData.get("storeId") ?? "",
    cadenceDays: formData.get("cadenceDays") ?? "",
    category: formData.get("category") ?? "",
  });
  if (!form.success) return refuse(form.error);
  const input = form.data;

  const out = await addPantryItem(householdId, { ...input, storeId: input.storeId === "" ? null : input.storeId });
  if (!out.ok) return { ok: false, message: out.message };

  revalidatePath("/");
  revalidatePath("/inventory");
  if (!out.linked) return { ok: true, message: `Added ${out.item.name}.` };
  const started = startFindMatches(householdId, out.item.id, { autoName: !input.name });
  return {
    ok: true,
    message: started
      ? `Added ${out.item.name}. Looking for it at the other stores now.`
      : `Added ${out.item.name}. The browser is busy, so press "Find at other stores" on it in a minute.`,
  };
}

// Run the store finder for one item from its hand link.
export async function findMatchesAction(_prev: AddItemResult | null, formData: FormData): Promise<AddItemResult> {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  await withHouseholdScope(householdId, (tx) => tx.item.findUniqueOrThrow({ where: { id: itemId } }));
  const started = startFindMatches(householdId, itemId);
  revalidatePath("/");
  return started
    ? { ok: true, message: "Looking at the other stores now." }
    : { ok: false, message: BUSY };
}

// Turn a suggestion (a close match of a different size) into a real link.
export async function acceptSuggestionAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const storeId = id.parse(formData.get("storeId"));
  await withHouseholdScope(householdId, async (tx) => {
    const item = await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    const all = { ...((item.matchSuggestions as Suggestions | null) ?? {}) };
    const sug = all[String(storeId)];
    if (!sug) return;
    // Locks the store, and saves nothing when it is gone, now has another slug,
    // or already has a link: the suggestion is stale then and is simply dropped.
    await insertLink(tx, {
      itemId, storeId, externalRef: sug.url, matchedVia: "PINNED",
      priceCents: sug.priceCents, checkedAt: sug.priceCents != null ? new Date() : null,
      matchKind: "SIMILAR", matchName: sug.name,
    });
    delete all[String(storeId)];
    await tx.item.update({
      where: { id: itemId },
      data: { matchSuggestions: Object.keys(all).length ? all : Prisma.DbNull },
    });
  });
  clearFindResult(itemId);
  revalidatePath("/");
}

// Drop a suggestion without linking it.
export async function dismissSuggestionAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const storeId = id.parse(formData.get("storeId"));
  await withHouseholdScope(householdId, async (tx) => {
    const item = await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    const all = { ...((item.matchSuggestions as Suggestions | null) ?? {}) };
    delete all[String(storeId)];
    await tx.item.update({
      where: { id: itemId },
      data: { matchSuggestions: Object.keys(all).length ? all : Prisma.DbNull },
    });
  });
  clearFindResult(itemId);
  revalidatePath("/");
}

const updateItem = z.object({
  itemId: id,
  name: z.string().trim().min(1).max(120),
  defaultQty: z.coerce.number().int().min(1).max(99).default(1),
  cadenceDays: optionalDays,
  category: optionalCategory,
  // "" = no favorite: one-click staging uses any linked store.
  favoriteStoreId: z
    .union([z.literal(""), id])
    .transform((v) => (v === "" ? null : v))
    .nullable(),
});

// Edit an item's name, quantity and restock cadence. Store links live in their
// own per-store rows (saveMappingAction): an item can be buyable at several
// stores at once and the optimizer picks the cheapest at build time.
export async function updateItemAction(formData: FormData) {
  const { householdId } = await requireSession();
  const input = updateItem.parse({
    itemId: formData.get("itemId"),
    name: formData.get("name"),
    defaultQty: formData.get("defaultQty") ?? 1,
    cadenceDays: formData.get("cadenceDays"),
    category: formData.get("category") ?? "",
    favoriteStoreId: formData.get("favoriteStoreId"),
  });
  await withHouseholdScope(householdId, async (tx) => {
    // RLS enforces ownership; this also 404s a foreign/missing item.
    await tx.item.findUniqueOrThrow({ where: { id: input.itemId } });
    if (input.favoriteStoreId != null) {
      await tx.store.findUniqueOrThrow({ where: { id: input.favoriteStoreId } });
    }
    await tx.item.update({
      where: { id: input.itemId },
      data: {
        name: input.name,
        defaultQty: input.defaultQty,
        cadenceDays: input.cadenceDays,
        category: input.category,
        favoriteStoreId: input.favoriteStoreId,
      },
    });
  });
  revalidatePath("/");
  revalidatePath("/inventory");
  revalidatePath("/settings");
}

// Restock cadence on its own, from the saved-products list.
export async function saveCadenceAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const cadenceDays = optionalDays.parse(formData.get("cadenceDays") ?? "");
  await withHouseholdScope(householdId, (tx) => tx.item.update({ where: { id: itemId }, data: { cadenceDays } }));
  revalidatePath("/");
  revalidatePath("/settings");
}

const saveMapping = z.object({
  itemId: id,
  storeId: id,
  // Pasted Instacart product link. Empty removes this store's link.
  externalRef: z.string().trim().max(2048).default(""),
});

// Set, replace or remove one store's product link for an item. Clearing the
// ref deletes the mapping entirely so the optimizer never routes there.
export async function saveMappingAction(_prev: AddItemResult | null, formData: FormData): Promise<AddItemResult> {
  const { householdId } = await requireSession();
  const form = saveMapping.safeParse({
    itemId: formData.get("itemId"),
    storeId: formData.get("storeId"),
    externalRef: formData.get("externalRef") ?? "",
  });
  if (!form.success) return refuse(form.error);
  const input = form.data;
  const result = await withHouseholdScope<AddItemResult>(householdId, async (tx) => {
    await lockStoresForUse(tx, [input.storeId]);
    const item = await tx.item.findUniqueOrThrow({ where: { id: input.itemId }, include: { mappings: true } });
    const store = await tx.store.findUniqueOrThrow({ where: { id: input.storeId } });
    if (!input.externalRef) {
      await tx.itemMapping.deleteMany({
        where: { itemId: input.itemId, storeId: input.storeId },
      });
      return { ok: true, message: "Link removed." };
    }
    const parsed = parseInstacartProductUrl(input.externalRef);
    if (!parsed.ok) return { ok: false, message: parsed.error };
    if (parsed.retailerSlug && parsed.retailerSlug !== store.slug) {
      return { ok: false, message: `That link is for "${parsed.retailerSlug}", not ${store.label}. Open the product inside ${store.label} and copy it again.` };
    }
    const externalRef = productUrlForStore(parsed.normalizedUrl, store.slug)!;
    // Saving an unchanged link keeps its price and how it was found.
    if (item.mappings.some((m) => m.storeId === store.id && m.externalRef === externalRef)) {
      return { ok: true, message: "Saved." };
    }
    await tx.itemMapping.upsert({
      where: { itemId_storeId: { itemId: input.itemId, storeId: input.storeId } },
      // New ref invalidates the old price cache for this store.
      update: { externalRef, matchedVia: "PINNED", priceCents: null, inStock: null, checkedAt: null, matchKind: null, matchName: null },
      create: {
        itemId: input.itemId,
        storeId: input.storeId,
        externalRef,
        matchedVia: "PINNED",
      },
    });
    // A hand link replaces any suggestion the store finder left for this store.
    const sug = { ...((item.matchSuggestions as Suggestions | null) ?? {}) };
    if (String(input.storeId) in sug) {
      delete sug[String(input.storeId)];
      await tx.item.update({
        where: { id: input.itemId },
        data: { matchSuggestions: Object.keys(sug).length ? sug : Prisma.DbNull },
      });
    }
    return { ok: true, message: "Saved." };
  });
  if (result.ok) {
    revalidatePath("/");
    revalidatePath("/settings");
  }
  return result;
}

// Mark every cadence-due item as "need" in one tap (restock reminder action).
export async function markDueNeededAction() {
  const { householdId } = await requireSession();
  const now = new Date();
  await withHouseholdScope(householdId, async (tx) => {
    const items = await tx.item.findMany({
      where: { householdId, lowStock: false, cadenceDays: { not: null } },
    });
    const dueIds = items.filter((it) => isDue(it, now)).map((it) => it.id);
    if (dueIds.length === 0) return;
    await tx.item.updateMany({ where: { id: { in: dueIds } }, data: { lowStock: true } });
  });
  revalidatePath("/");
  revalidatePath("/inventory");
}

// One-tap −/+ stepper on the dashboard row. Adjusts the item's quantity used
// by staging and cart building, clamped to the same 1..99 range as the forms.
export async function adjustQtyAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const delta = z.coerce.number().int().min(-1).max(1).parse(formData.get("delta"));
  await withHouseholdScope(householdId, async (tx) => {
    const item = await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    const next = Math.min(99, Math.max(1, item.defaultQty + delta));
    if (next !== item.defaultQty) {
      await tx.item.update({ where: { id: itemId }, data: { defaultQty: next } });
    }
  });
  revalidatePath("/");
}

export async function toggleLowStockAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  await withHouseholdScope(householdId, async (tx) => {
    const item = await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    await tx.item.update({ where: { id: itemId }, data: { lowStock: !item.lowStock } });
  });
  revalidatePath("/");
  revalidatePath("/inventory");
}

// One-tap −/+ stepper on the inventory page: units actually in the house.
export async function adjustOnHandAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const delta = z.coerce.number().int().min(-1).max(1).parse(formData.get("delta"));
  await changeOnHand(householdId, itemId, (n) => n + delta);
  revalidatePath("/");
  revalidatePath("/inventory");
}

// Direct count entry for fast shelf-counting sessions.
export async function setOnHandAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  const onHand = z.coerce.number().int().min(0).max(99).parse(formData.get("onHand"));
  await changeOnHand(householdId, itemId, () => onHand);
  revalidatePath("/");
  revalidatePath("/inventory");
}

// Permanently remove an item. Its links and run lines go with it (cascade).
export async function deleteItemAction(formData: FormData) {
  const { householdId } = await requireSession();
  const itemId = id.parse(formData.get("itemId"));
  await withHouseholdScope(householdId, async (tx) => {
    await tx.item.findUniqueOrThrow({ where: { id: itemId } });
    await tx.item.delete({ where: { id: itemId } });
  });
  revalidatePath("/");
  revalidatePath("/inventory");
}

// ---------------------------------------------------------------------------
// Recipes.

export type RecipeActionResult = { ok: boolean; message: string };

export async function generateRecipesAction(_prev: RecipeActionResult | null, formData: FormData): Promise<RecipeActionResult> {
  const { householdId } = await requireSession();
  const text = (name: string) => String(formData.get(name) ?? "");
  try {
    const { generateRecipes } = await import("@/lib/recipes");
    const out = await generateRecipes(householdId, { choice: text("choice"), model: text("model"), effort: text("effort") });
    if ("error" in out) return { ok: false, message: out.error };
    revalidatePath("/recipes");
    revalidatePath("/recipes/favorites");
    return { ok: true, message: `${out.recipes.length} recipes ready.${out.fitNote ? ` ${out.fitNote}` : ""}` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Generation failed." };
  }
}

export async function recipeFavoriteAction(formData: FormData) {
  const { householdId } = await requireSession();
  const recipeId = id.parse(formData.get("recipeId"));
  await withHouseholdScope(householdId, async (tx) => {
    const r = await tx.recipe.findUniqueOrThrow({ where: { id: recipeId } });
    await tx.recipe.update({ where: { id: recipeId }, data: { favorite: !r.favorite } });
  });
  revalidatePath("/recipes");
  revalidatePath("/recipes/favorites");
}

// "Made it" only records when, and how it went. Inventory counts are untouched.
export async function recipeMadeAction(formData: FormData) {
  const { householdId } = await requireSession();
  const recipeId = id.parse(formData.get("recipeId"));
  const verdict = z.enum(VERDICTS).nullable().parse(formData.get("verdict") || null);
  await withHouseholdScope(householdId, async (tx) => {
    await tx.recipe.update({
      where: { id: recipeId },
      data: { madeAt: new Date(), ...(verdict ? { verdict } : {}) },
    });
  });
  revalidatePath("/recipes");
  revalidatePath("/recipes/favorites");
}

export async function deleteRecipeAction(formData: FormData) {
  const { householdId } = await requireSession();
  const recipeId = id.parse(formData.get("recipeId"));
  await withHouseholdScope(householdId, async (tx) => {
    await tx.recipe.delete({ where: { id: recipeId } });
  });
  revalidatePath("/recipes");
  revalidatePath("/recipes/favorites");
}

/** Save a recipe as a favorite meal in Fit, which counts in single servings. */
export async function sendRecipeToFitAction(_prev: RecipeActionResult | null, formData: FormData): Promise<RecipeActionResult> {
  const { householdId } = await requireSession();
  const recipeId = id.safeParse(formData.get("recipeId"));
  const peer = fitPeer();
  if (!peer) return { ok: false, message: fitPeerStatus().hint };
  const recipe = recipeId.success && (await withHouseholdScope(householdId, (tx) => tx.recipe.findUnique({ where: { id: recipeId.data } })));
  if (!recipe) return { ok: false, message: "That recipe is gone. Reload the page." };
  const { nutrition, adultAppeal, ingredients } = storedRecipe(recipe.recipeJson);
  const [kcal, protein] = [numberOrNull(nutrition?.calories), numberOrNull(nutrition?.proteinG)];
  if (kcal === null || protein === null) return { ok: false, message: "This recipe has no calories and protein to send." };
  const description = [adultAppeal, ingredients?.length && `Ingredients: ${ingredients.map((i) => `${i.quantity} ${i.name}`.trim()).join(", ")}.`];
  try {
    await callMcpTool(
      peer,
      "save_favorite_meal",
      {
        sourceId: `recipe:${recipe.id}`,
        title: cleanText(recipe.title, 120),
        description: cleanText(description.filter(Boolean).join(" "), 800) || "From Pantry",
        kcal: Math.round(kcal),
        protein: Math.round(protein),
        nutritionBasis: "per_serving",
      },
      z.unknown(),
      { timeoutMs: WRITE_TIMEOUT_MS },
    );
    return { ok: true, message: "Saved in Fit, as one serving." };
  } catch (err) {
    return { ok: false, message: peerErrorText(err) };
  }
}

const profileText = z.string().trim().max(300).default("");
// A blank number box means "use the default".
const profileCount = (min: number, fallback: number) =>
  z.preprocess((v) => (v === "" || v == null ? fallback : v), z.coerce.number().int().min(min).max(40));
const mealProfileInput = z.object({
  adults: profileCount(1, MEAL_PROFILE_DEFAULTS.adults),
  kids: profileCount(0, MEAL_PROFILE_DEFAULTS.kids),
  servings: profileCount(1, MEAL_PROFILE_DEFAULTS.servings),
  kidAges: profileText,
  allergies: profileText,
  dislikes: profileText,
  likes: profileText,
  adultPreferences: profileText,
  dietaryNotes: profileText,
});

export async function saveMealProfileAction(formData: FormData) {
  const { householdId } = await requireSession();
  const mealProfile = mealProfileInput.parse(Object.fromEntries(formData));
  await withHouseholdScope(householdId, async (tx) => {
    await tx.household.update({ where: { id: householdId }, data: { mealProfile } });
  });
  revalidatePath("/recipes");
  revalidatePath("/recipes/favorites");
}

// ---------------------------------------------------------------------------
// AI settings.

export type AiPrefsResult = { ok: boolean; message: string };

function aiPrefsChanged() {
  revalidatePath("/settings");
  revalidatePath("/recipes");
}

/** The provider to use, and the model and effort for each job. */
export async function saveAiPrefsAction(_prev: AiPrefsResult | null, formData: FormData): Promise<AiPrefsResult> {
  const { householdId } = await requireSession();
  // Before the transaction, which should not wait for programs to start.
  const subs = await checkSubscriptions();
  const out = await updateAiPrefs(householdId, (saved) =>
    changeAiPrefs(saved, {
      choice: formData.get("choice"),
      recipe: formData.get("recipe"), recipeEffort: formData.get("recipeEffort"),
      matcher: formData.get("matcher"), matcherEffort: formData.get("matcherEffort"),
    }, subs),
  );
  if ("error" in out) return { ok: false, message: out.error };
  aiPrefsChanged();
  return { ok: true, message: "Saved. New recipes and matches use this." };
}

/** Puts a model on this household's list for an API provider. No CLI has a say in that, so none is looked at. */
export async function addApiModelAction(_prev: AiPrefsResult | null, formData: FormData): Promise<AiPrefsResult> {
  const { householdId } = await requireSession();
  const model = formData.get("model");
  const out = await updateAiPrefs(householdId, (saved) => addCustomApiModel(saved, formData.get("choice"), model, []));
  if ("error" in out) return { ok: false, message: out.error };
  aiPrefsChanged();
  return { ok: true, message: `${model} is on the list. To use it, pick it above and save.` };
}

/** Takes off a model that was added that way. */
export async function removeApiModelAction(_prev: AiPrefsResult | null, formData: FormData): Promise<AiPrefsResult> {
  const { householdId } = await requireSession();
  const model = formData.get("model");
  const out = await updateAiPrefs(householdId, (saved) => removeCustomApiModel(saved, formData.get("choice"), model, []));
  if ("error" in out) return { ok: false, message: out.error };
  aiPrefsChanged();
  return { ok: true, message: `${model} is off the list.` };
}

/** Turns one subscription CLI on or off for this household. */
export async function setSubscriptionAction(_prev: AiPrefsResult | null, formData: FormData): Promise<AiPrefsResult> {
  const { householdId } = await requireSession();
  const on = formData.get("on") === "1";
  const provider = CLI_PROVIDER.safeParse(formData.get("provider"));
  if (!provider.success) return { ok: false, message: "That is not a subscription Pantry knows. Reload the page and try again." };
  // Turning one off never waits for it.
  const subs = on ? await checkSubscriptions([provider.data]) : [];
  const out = await updateAiPrefs(householdId, (saved) => changeSubscription(saved, provider.data, on, subs));
  if ("error" in out) return { ok: false, message: out.error };
  aiPrefsChanged();
  return { ok: true, message: `${providerLabel(provider.data)} is ${on ? "on" : "off"}.` };
}

/** Looks again at how the subscription CLIs are signed in. Asks none of them a question. */
export async function refreshSubscriptionsAction(): Promise<AiPrefsResult> {
  const { householdId } = await requireSession();
  await withHouseholdScope(householdId, (tx) => tx.household.findUniqueOrThrow({ where: { id: householdId }, select: { id: true } }));
  const connected = (await checkSubscriptions(undefined, true)).filter((s) => s.connected).length;
  aiPrefsChanged();
  return { ok: true, message: `Checked just now: ${connected} connected.` };
}

// ---------------------------------------------------------------------------
// Browser runs: prices, smart plans, cart filling. None of them checks out.

export type ScoutActionResult = { ok: boolean; message: string };

export type SmartRunResult = { ok: boolean; message: string };

// Smart run, step 1: refresh prices, split the list across stores, and park the
// plan for review.
export async function planCartRunAction(): Promise<SmartRunResult> {
  const { householdId } = await requireSession();
  if (!acquireBotLock()) return { ok: false, message: BUSY };
  try {
    startProgress("plan", "starting", { phase: "Checking prices", phaseCount: 2 });
    const out = await planCartRun(householdId, updateProgress, isCancelRequested);
    if ("cancelled" in out) {
      return { ok: false, message: "Plan cancelled. Prices already read were kept, and no cart was touched." };
    }
    if ("error" in out) return { ok: false, message: out.error };
    const failNote =
      out.scout.failed.length > 0
        ? ` Could not price: ${out.scout.failed.map((f) => `${f.name} at ${f.store}`).join(", ")}.`
        : "";
    return {
      ok: true,
      message: `Plan ready: about $${(out.plan.totalCents / 100).toFixed(2)} across ${out.plan.stores.length} store(s). Review it before filling the carts.${failNote}`,
    };
  } catch (err) {
    return { ok: false, message: botErrorMessage(err, "Planning") };
  } finally {
    releaseBotLock();
    endProgress();
    revalidatePath("/");
  }
}

// Smart run, step 2, after review: fill every planned cart and compare each one
// with the plan.
export async function stageCartRunAction(
  _prev: SmartRunResult | null,
  formData: FormData,
): Promise<SmartRunResult> {
  const { householdId } = await requireSession();
  const runId = id.parse(formData.get("runId"));
  if (!acquireBotLock()) return { ok: false, message: BUSY };
  try {
    startProgress("stage", "filling planned carts", { phase: "Filling carts", phaseCount: 2 });
    const out = await stageCartRun(householdId, runId, updateProgress, isCancelRequested);
    if ("error" in out) return { ok: false, message: out.error };
    if (out.status === "CANCELLED") {
      const n = out.added.reduce((a, s) => a + s.count, 0);
      const where = n > 0 ? ` (${out.added.map((s) => `${s.count} at ${s.label}`).join(", ")})` : "";
      const left = out.notAdded > 0 ? ` ${out.notAdded} item(s) were not added and are still marked need.` : "";
      return {
        ok: false,
        message: `Cancelled after adding ${n} item(s)${where}. Nothing was removed from any cart.${left}`,
      };
    }
    return out.status === "CONFIRMED"
      ? { ok: true, message: "Carts filled and checked. Open each store to review and check out." }
      : { ok: false, message: "Carts filled, but something does not match the plan. See the report below." };
  } catch (err) {
    return { ok: false, message: botErrorMessage(err, "Filling the carts") };
  } finally {
    releaseBotLock();
    endProgress();
    revalidatePath("/");
    revalidatePath("/inventory");
  }
}

export async function discardRunAction(formData: FormData) {
  const { householdId } = await requireSession();
  const runId = id.parse(formData.get("runId"));
  await discardRun(householdId, runId);
  revalidatePath("/");
}

// Re-read price and stock for every saved product link that has gone stale.
export async function refreshPricesAction(
  _prev: ScoutActionResult | null,
  formData: FormData,
): Promise<ScoutActionResult> {
  const { householdId } = await requireSession();
  const force = formData.get("force") === "1";
  if (!acquireBotLock()) return { ok: false, message: BUSY };
  try {
    startProgress("scout", "starting up", { phase: "Checking prices", phaseCount: 1 });
    const sum = await scoutPricesForHousehold(householdId, {
      force,
      maxAgeMs: PRICE_MAX_AGE_MS,
      onProgress: updateProgress,
      isCancelled: isCancelRequested,
    });
    revalidatePath("/");
    if (sum.cancelled) return { ok: true, message: `Cancelled. ${sum.updated} price(s) read before the stop were kept.` };
    if (sum.checked === 0) {
      return {
        ok: true,
        message: sum.skippedFresh > 0 ? "All prices were checked in the last 24 hours." : "No saved product links to price yet.",
      };
    }
    const failNote =
      sum.failed.length > 0 ? ` Problems: ${sum.failed.map((f) => `${f.name} at ${f.store} (${f.reason})`).join("; ")}.` : "";
    return {
      ok: sum.failed.length === 0,
      message: `Priced ${sum.updated} of ${sum.checked} link(s); ${sum.skippedFresh} already fresh.${failNote}`,
    };
  } catch (err) {
    return { ok: false, message: botErrorMessage(err, "Checking prices") };
  } finally {
    releaseBotLock();
    endProgress();
  }
}

// Fill one store's cart with everything needed there (logic in lib/pantry.ts).
export async function stageInstacartAction(
  _prev: StageResult | null,
  formData: FormData,
): Promise<StageResult> {
  const { householdId } = await requireSession();
  const storeId = id.parse(formData.get("storeId"));
  const r = await stageStore(householdId, storeId);
  revalidatePath("/");
  revalidatePath("/inventory");
  return r;
}
