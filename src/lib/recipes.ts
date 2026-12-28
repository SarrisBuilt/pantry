import "server-only";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { getAnthropicClient, getRecipeModel, isAiConfigured } from "@/lib/ai-config";
import { buildRecipePrompt, readMealProfile } from "@/lib/meal-profile";
import { withHouseholdScope } from "@/lib/tenant";

// Recipe generator. One Claude call per request: current inventory, the meal
// profile and past verdicts in, structured recipes out.

const BaseRecipe = z.object({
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
const FamilyRecipe = BaseRecipe.extend({ kidAppeal: z.string().describe("One sentence on why the kids go for this") });

export type GeneratedRecipe = z.infer<typeof BaseRecipe> & { kidAppeal?: string };

export async function generateRecipes(householdId: number): Promise<{ recipes: GeneratedRecipe[] } | { error: string }> {
  if (!isAiConfigured()) return { error: "Set ANTHROPIC_API_KEY in .env to generate recipes." };

  const ctx = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    const items = await tx.item.findMany({ where: { onHand: { gt: 0 } }, orderBy: { name: "asc" } });
    const history = await tx.recipe.findMany({
      where: { OR: [{ verdict: { not: null } }, { favorite: true }] },
      orderBy: { createdAt: "desc" },
      take: 30,
    });
    return { profile: readMealProfile(household.mealProfile), items, history };
  });
  if (ctx.items.length === 0) {
    return { error: "Nothing in inventory. Set on-hand counts on the inventory page first." };
  }

  const { system, user } = buildRecipePrompt(ctx.profile, ctx.items, ctx.history);
  const response = await getAnthropicClient().messages.parse({
    model: getRecipeModel(),
    max_tokens: 16000,
    system,
    messages: [{ role: "user", content: user }],
    output_config: { format: zodOutputFormat(z.object({ recipes: z.array(ctx.profile.kids > 0 ? FamilyRecipe : BaseRecipe) })) },
  });
  const recipes: GeneratedRecipe[] = response.parsed_output?.recipes ?? [];
  if (response.stop_reason === "refusal" || recipes.length === 0) {
    return { error: "Recipe generation failed. Try again." };
  }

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
