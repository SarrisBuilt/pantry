import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AI_SETUP_HINT, generateStructuredJson, MAX_RUN_MS } from "@/lib/ai";
import { aiForHousehold, targetFor, type AiPick } from "@/lib/ai-prefs";
import { fetchFitTargets, fitPeer, fitPeerStatus, peerErrorText } from "@/lib/mcp-client";
import { buildRecipePrompt, readMealProfile, type FitTargets } from "@/lib/meal-profile";
import { isFromFit } from "@/lib/recipe-json";
import { withHouseholdScope } from "@/lib/tenant";

// Recipe generator. One AI call per request: current inventory, the meal
// profile and past verdicts in, structured recipes out.

export const BaseRecipe = z.object({
  title: z.string(),
  dishType: z.string().describe('Short folder-style category, one or two words: "Pasta", "Chicken", "Tacos & Wraps", "Soup", ...'),
  servings: z.number().describe("The number of servings asked for"),
  prepMinutes: z.number().describe("Hands-on prep time"),
  cookMinutes: z.number().describe("Cook time; 0 for no-cook"),
  ingredients: z
    .array(
      z.object({
        name: z.string().describe("Inventory item names exactly as given; pantry staples by common name"),
        quantity: z.string().describe('Household measure, e.g. "2 cups", "1 lb", "to taste"'),
        fromInventory: z.boolean().describe("true if it maps to an inventory item"),
      }),
    )
    .describe("Everything needed. At most 3 non-inventory items beyond salt, pepper, oil, butter and water."),
  stepSections: z
    .array(z.object({ title: z.string(), steps: z.array(z.string()) }))
    .describe('2-4 sections like "Prep", "Cook", "Serve"; each step one short sentence'),
  adultAppeal: z.string().describe("One sentence on what makes this worth eating"),
  nutrition: z
    .object({
      calories: z.number(),
      proteinG: z.number(),
      carbsG: z.number(),
      fatG: z.number(),
      fiberG: z.number(),
      sodiumMg: z.number(),
    })
    .describe("Estimated per serving, rounded to whole numbers"),
});
// Asked for only when there are kids; without them the field does not exist.
export const FamilyRecipe = BaseRecipe.extend({ kidAppeal: z.string().describe("One sentence on why the kids go for this") });

export type GeneratedRecipe = z.infer<typeof BaseRecipe> & { kidAppeal?: string };

export const recipeBatch = (hasKids: boolean): z.ZodType<{ recipes: GeneratedRecipe[] }> =>
  z.object({ recipes: z.array(hasKids ? FamilyRecipe : BaseRecipe) });

/**
 * What Fit says to aim for. Recipes never depend on it: without an answer there
 * is a note on why, and the batch is made as if Fit was not there.
 */
async function askFit(): Promise<{ targets?: FitTargets; fitNote?: string }> {
  const { state, hint } = fitPeerStatus();
  if (state === "unset") return {};
  const peer = fitPeer();
  if (!peer) return { fitNote: `Made without Fit's targets. ${hint}` };
  try {
    return { targets: await fetchFitTargets(peer) };
  } catch (err) {
    return { fitNote: `Made without Fit's targets. ${peerErrorText(err)}` };
  }
}

/** `pick`: a provider, model and effort for this batch only, out of what the household has on. Blank parts: what it saved. */
export async function generateRecipes(householdId: number, pick: AiPick = {}): Promise<{ recipes: GeneratedRecipe[]; fitNote?: string } | { error: string }> {
  const ctx = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    const items = await tx.item.findMany({ where: { onHand: { gt: 0 } }, orderBy: { name: "asc" } });
    const history = await tx.recipe.findMany({
      where: { OR: [{ verdict: { not: null } }, { favorite: true }] },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    return { profile: readMealProfile(household.mealProfile), aiPrefs: household.aiPrefs, items, history };
  });
  // Outside the transaction: this can mean starting a program.
  const ai = await aiForHousehold(ctx.aiPrefs);
  if (ai.state === "disabled") return { error: `${AI_SETUP_HINT} to generate recipes.` };
  if (ai.state !== "ready") return { error: ai.error };
  const settled = targetFor(ai, "recipe", pick);
  if ("error" in settled) return settled;
  if (ctx.items.length === 0) {
    return { error: "Nothing in inventory. Set on-hand counts on the inventory page first." };
  }

  const { targets, fitNote } = await askFit();
  const { system, user } = buildRecipePrompt(ctx.profile, ctx.items, ctx.history, targets);
  const { recipes } = await generateStructuredJson({
    role: "recipe",
    name: "recipe_batch",
    system,
    user,
    schema: recipeBatch(ctx.profile.kids > 0),
    maxTokens: 16000,
    target: settled.target,
    // Four recipes are a long answer, and a local model writes slowly. Node's
    // fetch gives up at 5 minutes without a reply, so stay below that.
    timeoutMs: MAX_RUN_MS,
  });
  if (recipes.length === 0) return { error: "Recipe generation failed. Try again." };

  // Each batch replaces the previous one. Favorites, and recipes that were made
  // or rated, are kept: they teach the next batch. So are those saved from Fit,
  // which no batch of ours can bring back.
  await withHouseholdScope(householdId, async (tx) => {
    const unsaved = { favorite: false, madeAt: null, verdict: null };
    const old = await tx.recipe.findMany({ where: unsaved, select: { id: true, recipeJson: true } });
    const gone = old.filter((r) => !isFromFit(r.recipeJson)).map((r) => r.id);
    // Asked again: one may have been starred since.
    await tx.recipe.deleteMany({ where: { id: { in: gone }, ...unsaved } });
    await tx.recipe.createMany({
      data: recipes.map((r) => ({ householdId, title: r.title, recipeJson: r as Prisma.InputJsonObject })),
    });
  });
  return { recipes, ...(fitNote && { fitNote }) };
}
