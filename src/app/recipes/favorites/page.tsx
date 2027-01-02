import { ChevronRight, History } from "lucide-react";
import { requireSession } from "@/lib/auth";
import { readMealProfile } from "@/lib/meal-profile";
import { fitPeerStatus } from "@/lib/mcp-client";
import { storedRecipe } from "@/lib/recipe-json";
import { withHouseholdScope } from "@/lib/tenant";
import { RecipeCard } from "../RecipeCard";
import { RecipeTabs } from "../RecipeTabs";
import { PageHeader } from "../../parts";
import { summaryReset } from "../../ui";

export const dynamic = "force-dynamic";

// Favorites tab: saved recipes foldered by dish type, plus a collapsed
// history of made/rated non-favorites (kept because they feed the
// learning loop, hidden from the suggestions list).
export default async function FavoritesPage() {
  const { householdId } = await requireSession();

  const data = await withHouseholdScope(householdId, async (tx) => {
    const favorites = await tx.recipe.findMany({
      where: { favorite: true },
      orderBy: { title: "asc" },
    });
    const history = await tx.recipe.findMany({
      where: { favorite: false, OR: [{ madeAt: { not: null } }, { verdict: { not: null } }] },
      orderBy: { madeAt: "desc" },
      take: 40,
    });
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    return { favorites, history, kids: readMealProfile(household.mealProfile).kids };
  });

  const fit = fitPeerStatus().state === "configured";

  // Folder by dishType; old recipes without one land under "Other".
  const folders = new Map<string, typeof data.favorites>();
  for (const r of data.favorites) {
    const key = storedRecipe(r.recipeJson).dishType?.trim() || "Other";
    const list = folders.get(key) ?? [];
    list.push(r);
    folders.set(key, list);
  }
  const folderNames = [...folders.keys()].sort((a, b) =>
    a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b),
  );

  return (
    <main className="grid gap-5 sm:gap-6">
      <PageHeader title="Recipes">Your saved recipes, organized by dish type.</PageHeader>

      <RecipeTabs active="favorites" favoriteCount={data.favorites.length} />

      {data.favorites.length === 0 && (
        <p className="surface-card p-5 text-sm text-text-3">
          No favorites yet. Star a suggestion and it lands here, organized by dish type.
        </p>
      )}

      {folderNames.map((name) => (
        <details key={name} open className="group/folder">
          <summary className={folderSummary}>
            <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/folder:rotate-90" />
            <span className="min-w-0 wrap-anywhere">{name}</span>
            <span className="badge font-mono tabular-nums">{folders.get(name)!.length}</span>
          </summary>
          <div className="mt-3 grid gap-3">
            {folders.get(name)!.map((r) => <RecipeCard key={r.id} r={r} kids={data.kids} fit={fit} />)}
          </div>
        </details>
      ))}

      {data.history.length > 0 && (
        <details className="group/history border-t border-line pt-4">
          <summary className={`${folderSummary} text-text-2`}>
            <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/history:rotate-90" />
            <History className="size-4 shrink-0 text-text-3" />
            <span className="min-w-0">History: made or rated, not saved</span>
            <span className="badge font-mono tabular-nums">{data.history.length}</span>
          </summary>
          <div className="mt-3 grid gap-3">
            {data.history.map((r) => <RecipeCard key={r.id} r={r} kids={data.kids} fit={fit} />)}
          </div>
        </details>
      )}
    </main>
  );
}

const folderSummary = `${summaryReset} flex min-h-11 items-center gap-2.5 rounded-xl px-2 text-[0.95rem] font-semibold tracking-tight transition-colors hover:bg-bg-2`;
