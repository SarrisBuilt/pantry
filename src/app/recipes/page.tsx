import { Suspense } from "react";
import Link from "next/link";
import { ChevronRight, Dumbbell, KeyRound, TriangleAlert, Users } from "lucide-react";
import { aiForHousehold } from "@/lib/ai-prefs";
import { requireSession } from "@/lib/auth";
import { describeHousehold, readMealProfile } from "@/lib/meal-profile";
import { fitPeerStatus } from "@/lib/mcp-client";
import { isFromFit } from "@/lib/recipe-json";
import { withHouseholdScope } from "@/lib/tenant";
import { saveMealProfileAction } from "../actions";
import { Callout, EnvReloadHint, PageHeader } from "../parts";
import { summaryReset } from "../ui";
import { GenerateButton } from "./GenerateButton";
import { RecipeCard } from "./RecipeCard";
import { RecipeTabs } from "./RecipeTabs";

export const dynamic = "force-dynamic";

export default async function RecipesPage() {
  const { householdId } = await requireSession();

  const data = await withHouseholdScope(householdId, async (tx) => {
    const household = await tx.household.findUniqueOrThrow({ where: { id: householdId } });
    // The current batch only: a new one replaces whatever was not saved,
    // made or rated, except for what was saved from Fit.
    const suggestions = await tx.recipe.findMany({
      where: { favorite: false, madeAt: null, verdict: null },
      orderBy: { createdAt: "desc" },
    });
    const favoriteCount = await tx.recipe.count({ where: { favorite: true } });
    const inventoryCount = await tx.item.count({ where: { onHand: { gt: 0 } } });
    return { aiPrefs: household.aiPrefs, isSet: household.mealProfile !== null, profile: readMealProfile(household.mealProfile), suggestions, favoriteCount, inventoryCount };
  });
  const { profile } = data;
  const who = describeHousehold(profile);
  const fit = fitPeerStatus().state === "configured";

  const texts: [name: "kidAges" | "allergies" | "dietaryNotes" | "dislikes" | "likes" | "adultPreferences", label: string, example: string][] = [
    ["allergies", "Allergies (never used)", "peanuts, shellfish"],
    ["dietaryNotes", "Dietary rules", "vegetarian, low sodium"],
    ["dislikes", "Dislikes", "mushrooms, anything too spicy"],
    ["likes", "Favorites", "pasta, tacos"],
    ["adultPreferences", "Adult preferences", "high protein, spice on the side"],
    ["kidAges", "Kid ages (if any)", "4 and 7"],
  ];

  return (
    <main className="grid gap-5 sm:gap-6">
      <PageHeader title="Recipes">
        Dinner ideas for {who} (each serves {profile.servings}) from the {data.inventoryCount} item(s) you have on hand.
      </PageHeader>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <RecipeTabs active="suggestions" favoriteCount={data.favoriteCount} />
        {/* Only what .env says. Whether Fit answers is tested in Stores & settings. */}
        {fit && (
          <Link href="/settings#fit" className="badge border-brand-line bg-brand-lo text-brand">
            <Dumbbell className="size-3 shrink-0" />
            Fit MCP configured
          </Link>
        )}
      </div>

      <Suspense fallback={<p role="status" className="surface-card p-5 text-sm text-text-3">Checking your AI provider…</p>}>
        <Generate aiPrefs={data.aiPrefs} hasFit={data.suggestions.some((r) => isFromFit(r.recipeJson))} />
      </Suspense>

      <details className="group/profile surface-card">
        <summary className={`${summaryReset} flex min-h-12 items-center gap-2.5 rounded-2xl px-4 py-2.5 text-[0.92rem] font-medium transition-colors hover:bg-bg-2`}>
          <ChevronRight className="size-4 shrink-0 text-text-3 transition-transform group-open/profile:rotate-90" />
          <Users className="size-4 shrink-0 text-text-3" />
          <span className="min-w-0">
            Who you cook for: {who}
            {!data.isSet && <span className="font-normal text-text-3"> (default; worth filling in)</span>}
          </span>
        </summary>
        <form action={saveMealProfileAction} className="grid gap-4 border-t border-line p-4 sm:p-5">
          <div className="grid grid-cols-3 gap-3">
            {([["adults", "Adults", 1], ["kids", "Kids", 0], ["servings", "Servings", 1]] as const).map(([name, label, min]) => (
              <label key={name} className="field">
                {label}
                <input name={name} type="number" min={min} max={40} defaultValue={profile[name]} className="field-input font-mono" />
              </label>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {texts.map(([name, label, example]) => (
              <label key={name} className="field">
                {label}
                <input name={name} maxLength={300} defaultValue={profile[name]} placeholder={`e.g. ${example}`} className="field-input" />
              </label>
            ))}
          </div>
          <button className="btn btn-secondary justify-self-start">Save</button>
        </form>
      </details>

      <section className="grid gap-3">
        <h2 className="text-base font-semibold tracking-tight">Suggestions</h2>
        {data.suggestions.length === 0 && <p className="surface-card p-5 text-sm text-text-3">Nothing yet.</p>}
        {data.suggestions.map((r) => <RecipeCard key={r.id} r={r} kids={profile.kids} fit={fit} />)}
      </section>
    </main>
  );
}

/** The button, or why there is none. On its own, since checking a subscription CLI can take some seconds. */
async function Generate({ aiPrefs, hasFit }: { aiPrefs: unknown; hasFit: boolean }) {
  const ai = await aiForHousehold(aiPrefs);
  return (
    <>
      {ai.state === "disabled" && (
        <Callout tone="warn" icon={KeyRound} title="Recipes need an AI provider">
          <p>
            Set <code>ANTHROPIC_API_KEY</code>, <code>OPENAI_API_KEY</code> or <code>GEMINI_API_KEY</code> in <code>.env</code>,
            or point <code>AI_BASE_URL</code> at a local OpenAI-compatible server such as Ollama. With a key, requests are
            billed to your own account. Or turn on a subscription CLI you are signed in to on this machine (<code>agy</code>,{" "}
            <code>claude</code> or <code>codex</code>; local Node, not Docker) in{" "}
            <Link href="/settings" className="underline">Stores & settings</Link>. Everything else in Pantry works without AI.
          </p>
          <p className="mt-2"><EnvReloadHint /></p>
        </Callout>
      )}
      {ai.state === "invalid" && (
        <Callout tone="warn" icon={TriangleAlert} title="The AI settings need a fix">
          <p>{ai.error} Everything else in Pantry keeps working.</p>
          <p className="mt-2"><EnvReloadHint /></p>
        </Callout>
      )}

      {ai.state === "unavailable" && (
        <Callout tone="warn" icon={TriangleAlert} title="Pick an AI provider to go on">
          <p>{ai.error} Nothing is sent until then.</p>
          <p className="mt-2"><Link href="/settings" className="underline">Open Stores & settings</Link></p>
        </Callout>
      )}

      <section className="grid gap-3">
        <GenerateButton ai={ai.state === "ready" ? ai : null} />
        {ai.state === "ready" && (
          <p className="text-[0.8rem] text-text-3 wrap-anywhere">
            What you pick here is for one batch; <Link href="/settings" className="underline">Stores & settings</Link> has the default ({ai.label}).
          </p>
        )}
        <p className="text-[0.8rem] text-text-3">Each batch replaces this list{hasFit && ", except for what came from Fit"}. Favorites and ratings are kept, and shape the next batch.</p>
      </section>
    </>
  );
}
