import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { CATEGORY_ORDER } from "@/lib/categories";
import { cleanText } from "@/lib/clean-text";
import { defineTool, McpToolError, type McpTool } from "@/lib/mcp-server";
import { readMealProfile } from "@/lib/meal-profile";
import { numberOrNull, recipeSource, storedRecipe, type StoredRecipe } from "@/lib/recipe-json";
import { DEFAULT_HOUSEHOLD_ID, withHouseholdScope } from "@/lib/tenant";

// The tools Pantry offers over MCP. Each call is one transaction inside the
// household's scope, so the database keeps it to that household's rows. None of
// them opens the browser, picks a store or changes an on-hand count.

/** First keys of the advisory locks. Items share theirs with addPantryItem. */
const ITEM_LOCK = 3008;
/** Also the key of the store settings; those and this at most wait for each other. */
const RECIPE_LOCK = 3009;
const MAX_ROWS = 200;

type Tx = Prisma.TransactionClient;

/** Runs `fn` in the household's scope, and not at all when there is no such household. */
function inHousehold<T>(fn: (tx: Tx, household: { mealProfile: unknown }) => Promise<T>): Promise<T> {
  return withHouseholdScope(DEFAULT_HOUSEHOLD_ID, async (tx) => {
    const household = await tx.household.findUnique({ where: { id: DEFAULT_HOUSEHOLD_ID }, select: { mealProfile: true } });
    if (!household) throw new McpToolError("Pantry has no household set up yet. Run its database setup first.");
    return fn(tx, household);
  });
}
const lock = (tx: Tx, space: number) => tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${space}, ${DEFAULT_HOUSEHOLD_ID})`);

/** Text that is cleaned first and measured after. */
const line = (max: number, min = 1) => z.string().overwrite((s) => cleanText(s)).min(min).max(max);
const key = (name: string) => cleanText(name).toLowerCase();
/** An amount in one serving, kept as a whole number. */
const amount = (max: number) => z.number().min(0).max(max).overwrite((n) => Math.round(n));
/** Without what nobody said: a 0 or a guess in its place would be a claim. */
const known = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const getInventory = defineTool({
  name: "get_pantry_inventory",
  description: `What the household has at home, what it needs to buy, and who it cooks for. At most ${MAX_ROWS} items in each list, by name.`,
  readOnly: true,
  input: z.object({
    includeOutOfStock: z.boolean().default(false).describe("Also list items with 0 on hand under onHand"),
    category: line(40).optional().describe(`Only this section. The usual ones: ${CATEGORY_ORDER.join(", ")}`),
  }),
  run: ({ includeOutOfStock, category }) =>
    inHousehold(async (tx, household) => {
      const inCategory: Prisma.ItemWhereInput = !category
        ? {}
        : { OR: [{ category: { equals: category, mode: "insensitive" } }, ...(key(category) === "other" ? [{ category: null }] : [])] };
      const list = { orderBy: [{ name: "asc" }, { id: "asc" }], take: MAX_ROWS } satisfies Prisma.ItemFindManyArgs;
      const onHand = await tx.item.findMany({
        where: { ...inCategory, ...(includeOutOfStock ? {} : { onHand: { gt: 0 } }) },
        select: { id: true, name: true, onHand: true, category: true },
        ...list,
      });
      const needToBuy = await tx.item.findMany({ where: { ...inCategory, lowStock: true }, select: { id: true, name: true, category: true }, ...list });
      const { adults, kids, servings, allergies, dietaryNotes, likes, dislikes } = readMealProfile(household.mealProfile);
      return { householdServings: servings, onHand, needToBuy, mealProfile: { adults, kids, servings, allergies, dietaryNotes, likes, dislikes } };
    }),
});

const listRecipes = defineTool({
  name: "list_pantry_recipes",
  description: "Dinner recipes saved or suggested in Pantry, newest first. Nutrition is an estimate for one serving; a value nobody knows is null.",
  readOnly: true,
  input: z.object({
    favoritesOnly: z.boolean().default(false),
    limit: z.number().int().min(1).max(30).default(12),
  }),
  run: ({ favoritesOnly, limit }) =>
    inHousehold(async (tx) => {
      const rows = await tx.recipe.findMany({ where: favoritesOnly ? { favorite: true } : {}, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit });
      return {
        recipes: rows.map((r) => {
          const data = storedRecipe(r.recipeJson);
          return {
            id: r.id,
            title: r.title,
            favorite: r.favorite,
            verdict: r.verdict,
            servings: numberOrNull(data.servings),
            prepMinutes: numberOrNull(data.prepMinutes),
            cookMinutes: numberOrNull(data.cookMinutes),
            nutritionBasis: "per_serving",
            calories: numberOrNull(data.nutrition?.calories),
            proteinG: numberOrNull(data.nutrition?.proteinG),
            carbsG: numberOrNull(data.nutrition?.carbsG),
            fatG: numberOrNull(data.nutrition?.fatG),
            ingredients: (data.ingredients ?? []).map(({ name, quantity, fromInventory }) => ({ name, quantity, fromInventory })),
            source: recipeSource(data),
            madeAt: r.madeAt?.toISOString() ?? null,
          };
        }),
      };
    }),
});

const addToGroceryList = defineTool({
  name: "add_to_grocery_list",
  description:
    "Put items on the household's grocery list. An item that is in stock is left alone, and asking twice changes nothing. " +
    "Nothing is ordered, and no store is picked.",
  readOnly: false,
  input: z.object({
    items: z
      .array(
        z.object({
          name: line(120),
          category: line(40, 0).nullish().describe(`For a new item, one of: ${CATEGORY_ORDER.join(", ")}. Anything else counts as none`),
        }),
      )
      .min(1)
      .max(15),
  }),
  run: ({ items }) =>
    inHousehold(async (tx) => {
      await lock(tx, ITEM_LOCK);
      const wanted = new Map<string, (typeof items)[number]>();
      for (const item of items) if (!wanted.has(key(item.name))) wanted.set(key(item.name), item);
      // Compared here and not in the query: there, the % in "2% milk" stands for anything.
      const all = await tx.item.findMany({ select: { id: true, name: true, onHand: true, lowStock: true }, orderBy: { id: "asc" } });

      const out = { added: [] as string[], markedNeeded: [] as string[], alreadyNeeded: [] as string[], alreadyInStock: [] as string[] };
      for (const [k, { name, category }] of wanted) {
        // A household can have the same name twice. One in stock counts first, then one on the list.
        const same = all.filter((i) => key(i.name) === k);
        const found = same.find((i) => i.onHand > 0) ?? same.find((i) => i.lowStock) ?? same[0];
        if (!found) {
          await tx.item.create({
            data: {
              householdId: DEFAULT_HOUSEHOLD_ID, name, onHand: 0, lowStock: true, defaultQty: 1,
              category: CATEGORY_ORDER.find((c) => c.toLowerCase() === category?.toLowerCase()) ?? null,
            },
          });
          out.added.push(name);
        } else if (found.onHand > 0) out.alreadyInStock.push(found.name);
        else if (found.lowStock) out.alreadyNeeded.push(found.name);
        else {
          // Only while it is still at 0: somebody may be restocking it in the app right now.
          const { count } = await tx.item.updateMany({ where: { id: found.id, onHand: 0 }, data: { lowStock: true } });
          (count > 0 ? out.markedNeeded : out.alreadyInStock).push(found.name);
        }
      }
      return out;
    }),
});

const saveRecipeFromFit = defineTool({
  name: "save_recipe_from_fit",
  description:
    "Save a meal from Fit as a Pantry recipe. Nutrition is for one serving. Leave out what you do not know. Saving the same " +
    "sourceId again replaces the recipe with what is sent, and keeps its favorite, its rating and when it was made.",
  readOnly: false,
  input: z.object({
    sourceId: line(100).describe("The meal's own id in Fit"),
    title: line(120),
    slot: z.enum(["breakfast", "lunch", "dinner", "snack"]).optional(),
    dishType: line(60).optional().describe('Short category such as "Pasta". Left out: the slot'),
    description: line(800).describe("What it is. Without stepSections, also how to make it"),
    servings: z.number().int().min(1).max(20).optional().describe("How many the ingredients are for"),
    prepMinutes: z.number().int().min(0).max(600).optional(),
    cookMinutes: z.number().int().min(0).max(600).optional().describe("0: nothing to cook"),
    nutritionBasis: z.literal("per_serving").default("per_serving"),
    kcal: amount(5000),
    proteinG: amount(500),
    carbsG: amount(500).optional(),
    fatG: amount(500).optional(),
    fiberG: amount(500).optional(),
    sodiumMg: amount(10_000).optional(),
    ingredients: z
      .array(
        z.object({
          name: line(120),
          quantity: line(60, 0).default(""),
          fromInventory: z.boolean().optional().describe("Left out: Pantry looks whether it is in stock"),
        }),
      )
      .max(40)
      .default([]),
    stepSections: z
      .array(z.object({ title: line(80), steps: z.array(line(400)).min(1).max(20) }))
      .max(8)
      .optional()
      .describe('How to make it, in sections like "Prep" and "Cook"'),
  }),
  run: (meal) =>
    inHousehold(async (tx) => {
      await lock(tx, RECIPE_LOCK);
      const stocked = meal.ingredients.some((i) => i.fromInventory === undefined)
        ? new Set((await tx.item.findMany({ where: { onHand: { gt: 0 } }, select: { name: true } })).map((i) => key(i.name)))
        : new Set<string>();
      const source = { app: "fit", id: meal.sourceId };
      const recipe = known({
        title: meal.title,
        dishType: meal.dishType ?? (meal.slot ? meal.slot[0].toUpperCase() + meal.slot.slice(1) : "Fit meal"),
        servings: meal.servings,
        prepMinutes: meal.prepMinutes,
        cookMinutes: meal.cookMinutes,
        ingredients: meal.ingredients.map(({ name, quantity, fromInventory }) => ({ name, quantity, fromInventory: fromInventory ?? stocked.has(key(name)) })),
        stepSections: meal.stepSections?.length ? meal.stepSections : [{ title: "Make it", steps: [meal.description] }],
        adultAppeal: meal.description,
        nutrition: known({ calories: meal.kcal, proteinG: meal.proteinG, carbsG: meal.carbsG, fatG: meal.fatG, fiberG: meal.fiberG, sodiumMg: meal.sodiumMg }),
        source,
      } satisfies StoredRecipe);

      const data = { title: meal.title, recipeJson: recipe };
      const saved = await tx.recipe.findFirst({
        where: { AND: [{ recipeJson: { path: ["source", "app"], equals: source.app } }, { recipeJson: { path: ["source", "id"], equals: source.id } }] },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      const { id } = saved
        ? await tx.recipe.update({ where: { id: saved.id }, data, select: { id: true } })
        : await tx.recipe.create({ data: { householdId: DEFAULT_HOUSEHOLD_ID, favorite: false, ...data }, select: { id: true } });
      return { id, title: meal.title, created: !saved };
    }),
});

export const PANTRY_TOOLS: McpTool[] = [getInventory, listRecipes, addToGroceryList, saveRecipeFromFit];
