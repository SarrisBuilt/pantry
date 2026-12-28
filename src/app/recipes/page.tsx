import Link from "next/link";
import { isAiConfigured } from "@/lib/ai-config";
import { requireSession } from "@/lib/auth";
import { describeHousehold, readMealProfile } from "@/lib/meal-profile";
import { withHouseholdScope } from "@/lib/tenant";
import { saveMealProfileAction } from "../actions";
import { btn, card, h1, input, navLink, pageHeader } from "../ui";
import { GenerateButton } from "./GenerateButton";
import { RecipeCard } from "./RecipeCard";
import { RecipeTabs } from "./RecipeTabs";

export const dynamic = "force-dynamic";

export default async function RecipesPage() {
  const { householdId } = await requireSession();

  const data = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    // The current batch only: a new one replaces whatever was not saved,
    // made or rated.
    const suggestions = await tx.recipe.findMany({
      where: { favorite: false, madeAt: null, verdict: null },
      orderBy: { createdAt: "desc" },
    });
    const favoriteCount = await tx.recipe.count({ where: { favorite: true } });
    const inventoryCount = await tx.item.count({ where: { onHand: { gt: 0 } } });
    return { isSet: household.mealProfile !== null, profile: readMealProfile(household.mealProfile), suggestions, favoriteCount, inventoryCount };
  });
  const { profile } = data;
  const who = describeHousehold(profile);
  const aiReady = isAiConfigured();

  const texts: [name: "kidAges" | "allergies" | "dietaryNotes" | "dislikes" | "likes" | "adultPreferences", label: string, example: string][] = [
    ["allergies", "Allergies (never used)", "peanuts, shellfish"],
    ["dietaryNotes", "Dietary rules", "vegetarian, low sodium"],
    ["dislikes", "Dislikes", "mushrooms, anything too spicy"],
    ["likes", "Favorites", "pasta, tacos"],
    ["adultPreferences", "Adult preferences", "high protein, spice on the side"],
    ["kidAges", "Kid ages (if any)", "4 and 7"],
  ];

  return (
    <main style={{ display: "grid", gap: "1.5rem" }}>
      <header style={pageHeader}>
        <h1 style={h1}>Recipes</h1>
        <Link href="/" style={navLink}>← dashboard</Link>
      </header>

      <RecipeTabs active="suggestions" favoriteCount={data.favoriteCount} />

      {!aiReady && (
        <section style={{ ...card, borderColor: "#b45309" }}>
          <p style={{ color: "#fbbf24", fontSize: ".88rem", fontWeight: 600, marginBottom: ".3rem" }}>Recipes need an Anthropic API key</p>
          <p style={{ color: "#AAAAAD", fontSize: ".85rem" }}>
            Create a key at{" "}
            <a href="https://console.anthropic.com/" target="_blank" rel="noreferrer" style={{ color: "#60a5fa" }}>console.anthropic.com</a>,
            set <code>ANTHROPIC_API_KEY</code> in <code>.env</code> and restart. Requests are billed to your own account.
            Everything else in Pantry works without it.
          </p>
        </section>
      )}

      <section style={{ display: "grid", gap: ".6rem" }}>
        <p style={{ color: "#AAAAAD", fontSize: ".85rem" }}>
          Dinner ideas for {who} (each serves {profile.servings}) from the {data.inventoryCount} item(s) you have on hand.
          Each batch replaces this list. Favorites and ratings are kept, and shape the next batch.
        </p>
        <GenerateButton enabled={aiReady} />
      </section>

      <details style={{ ...card, padding: ".8rem 1.1rem" }}>
        <summary style={{ color: "#EEEEF1", fontSize: ".9rem", fontWeight: 600, cursor: "pointer" }}>
          Who you cook for: {who}
          {!data.isSet && <span style={{ color: "#8A8A8E", fontWeight: 400 }}> (default; worth filling in)</span>}
        </summary>
        <form action={saveMealProfileAction} style={{ display: "grid", gap: ".6rem", marginTop: ".7rem", maxWidth: 480 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: ".5rem" }}>
            {([["adults", "Adults", 1], ["kids", "Kids", 0], ["servings", "Servings", 1]] as const).map(([name, label, min]) => (
              <label key={name} style={field}>
                {label}
                <input name={name} type="number" min={min} max={40} defaultValue={profile[name]} style={{ ...input, width: "100%" }} />
              </label>
            ))}
          </div>
          {texts.map(([name, label, example]) => (
            <label key={name} style={field}>
              {label}
              <input name={name} maxLength={300} defaultValue={profile[name]} placeholder={`e.g. ${example}`} style={{ ...input, width: "100%" }} />
            </label>
          ))}
          <button style={{ ...btn, justifySelf: "start" }}>Save</button>
        </form>
      </details>

      <section style={{ display: "grid", gap: ".75rem" }}>
        <h2 style={{ fontSize: ".95rem", fontWeight: 600 }}>Suggestions</h2>
        {data.suggestions.length === 0 && <p style={{ color: "#8A8A8E", fontSize: ".85rem" }}>Nothing yet.</p>}
        {data.suggestions.map((r) => <RecipeCard key={r.id} r={r} kids={profile.kids} />)}
      </section>
    </main>
  );
}

const field: React.CSSProperties = { display: "grid", gap: ".25rem", color: "#AAAAAD", fontSize: ".78rem" };
