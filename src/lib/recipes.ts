import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AI_SETUP_HINT, generateStructuredJson, getAiStatus } from "@/lib/ai";
import { aiForHousehold } from "@/lib/ai-prefs";
import { buildRecipePrompt, readMealProfile } from "@/lib/meal-profile";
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
 * `model`: one of the household's active models, for this batch only. `choice`:
 * the key of the AI choice it was picked from, refused when that has changed.
 */
export async function generateRecipes(
  householdId: number,
  opts: { model?: string; choice?: string } = {},
): Promise<{ recipes: GeneratedRecipe[] } | { error: string }> {
  const status = getAiStatus();
  if (status.state === "disabled") return { error: `${AI_SETUP_HINT} to generate recipes.` };
  if (status.state === "invalid") return { error: status.error };

  const ctx = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    const items = await tx.item.findMany({ where: { onHand: { gt: 0 } }, orderBy: { name: "asc" } });
    const history = await tx.recipe.findMany({
      where: { OR: [{ verdict: { not: null } }, { favorite: true }] },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    return { profile: readMealProfile(household.mealProfile), ai: aiForHousehold(household.aiPrefs), items, history };
  });
  const { ai } = ctx;
  if (ai.state === "disabled") return { error: "The AI settings changed. Try again." };
  if (ai.state !== "ready") return { error: ai.error };
  if (opts.choice && opts.choice !== ai.key) {
    return { error: "The AI provider changed since this page was opened. Reload the page and pick a model again." };
  }
  const model = opts.model || ai.recipeModel;
  if (!ai.models.includes(model)) return { error: `That model is not on the list for ${ai.label}. Reload the page and pick another one.` };
  if (ctx.items.length === 0) {
    return { error: "Nothing in inventory. Set on-hand counts on the inventory page first." };
  }

  const { system, user } = buildRecipePrompt(ctx.profile, ctx.items, ctx.history);
  const { recipes } = await generateStructuredJson({
    role: "recipe",
    name: "recipe_batch",
    system,
    user,
    schema: recipeBatch(ctx.profile.kids > 0),
    maxTokens: 16000,
    target: { mode: ai.mode, provider: ai.provider, model },
    // Four recipes are a long answer, and a local model writes slowly. Node's
    // fetch gives up at 5 minutes without a reply, so stay below that.
    timeoutMs: 280_000,
  });
  if (recipes.length === 0) return { error: "Recipe generation failed. Try again." };

  // Each batch replaces the previous one. Favorites, and recipes that were made
  // or rated, are kept: they teach the next batch.
  await withHouseholdScope(householdId, async (tx) => {
    await tx.recipe.deleteMany({ where: { favorite: false, madeAt: null, verdict: null } });
    await tx.recipe.createMany({
      data: recipes.map((r) => ({ householdId, title: r.title, recipeJson: r as Prisma.InputJsonObject })),
    });
  });
  return { recipes };
}
