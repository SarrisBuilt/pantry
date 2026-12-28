import Link from "next/link";
import { requireSession } from "@/lib/auth";
import { readMealProfile } from "@/lib/meal-profile";
import { withHouseholdScope } from "@/lib/tenant";
import { RecipeCard, recipeDisplay } from "../RecipeCard";
import { RecipeTabs } from "../RecipeTabs";
import { h1, navLink, pageHeader } from "../../ui";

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

  // Folder by dishType; old recipes without one land under "Other".
  const folders = new Map<string, typeof data.favorites>();
  for (const r of data.favorites) {
    const key = recipeDisplay(r).dishType?.trim() || "Other";
    const list = folders.get(key) ?? [];
    list.push(r);
    folders.set(key, list);
  }
  const folderNames = [...folders.keys()].sort((a, b) =>
    a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b),
  );

  return (
    <main style={{ display: "grid", gap: "1.5rem" }}>
      <header style={pageHeader}>
        <h1 style={h1}>Recipes</h1>
        <Link href="/" style={navLink}>← dashboard</Link>
      </header>

      <RecipeTabs active="favorites" favoriteCount={data.favorites.length} />

      {data.favorites.length === 0 && (
        <p style={{ color: "#7A7A7D", fontSize: ".85rem" }}>
          No favorites yet. Star a suggestion and it lands here, organized by dish type.
        </p>
      )}

      {folderNames.map((name) => (
        <details key={name} open style={{ border: "1px solid #262629", borderRadius: 12, padding: ".8rem 1.1rem", background: "#0d0d0f" }}>
          <summary style={{ color: "#EEEEF1", fontSize: ".95rem", fontWeight: 700, cursor: "pointer" }}>
            {name} <span style={{ color: "#7A7A7D", fontWeight: 400, fontSize: ".8rem" }}>({folders.get(name)!.length})</span>
          </summary>
          <div style={{ display: "grid", gap: ".75rem", marginTop: ".75rem" }}>
            {folders.get(name)!.map((r) => <RecipeCard key={r.id} r={r} kids={data.kids} />)}
          </div>
        </details>
      ))}

      {data.history.length > 0 && (
        <details style={{ border: "1px solid #262629", borderRadius: 12, padding: ".8rem 1.1rem", background: "#0d0d0f" }}>
          <summary style={{ color: "#7A7A7D", fontSize: ".9rem", fontWeight: 600, cursor: "pointer" }}>
            History: made or rated, not saved ({data.history.length})
          </summary>
          <div style={{ display: "grid", gap: ".75rem", marginTop: ".75rem" }}>
            {data.history.map((r) => <RecipeCard key={r.id} r={r} kids={data.kids} />)}
          </div>
        </details>
      )}
    </main>
  );
}
