// What is kept in Recipe.recipeJson. A generated recipe has every field; one
// saved over MCP has only what the other app knew, and says where it is from.
import type { GeneratedRecipe } from "@/lib/recipes";

export type RecipeSource = { app: string; id: string };
export type StoredRecipe = Partial<Omit<GeneratedRecipe, "nutrition">> & {
  nutrition?: { [K in keyof GeneratedRecipe["nutrition"]]?: number | null };
  source?: RecipeSource | null;
};

export const storedRecipe = (json: unknown): StoredRecipe => (json && typeof json === "object" ? json : {}) as StoredRecipe;

export function recipeSource(json: unknown): RecipeSource | null {
  const { source } = storedRecipe(json);
  return typeof source?.app === "string" && typeof source.id === "string" ? { app: source.app, id: source.id } : null;
}

export const isFromFit = (json: unknown) => recipeSource(json)?.app === "fit";

/** A stored number, or null for one that is missing or is no number. */
export const numberOrNull = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : null);
