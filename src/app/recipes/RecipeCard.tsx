import type { Recipe } from "@prisma/client";
import { ChevronRight, Clock, Dumbbell, Star, Trash2, Users } from "lucide-react";
import { VERDICTS, verdictLabels } from "@/lib/meal-profile";
import { isFromFit, numberOrNull, storedRecipe } from "@/lib/recipe-json";
import { recipeFavoriteAction, recipeMadeAction, deleteRecipeAction } from "../actions";
import { summaryReset } from "../ui";
import { SendToFitButton } from "./SendToFitButton";

/** `fit`: Fit is set up, so a recipe can be sent there. */
export function RecipeCard({ r, kids, fit }: { r: Recipe; kids: number; fit: boolean }) {
  const data = storedRecipe(r.recipeJson);
  const labels = verdictLabels(kids);
  const ingredients = data.ingredients ?? [];
  const sections = data.stepSections ?? [];
  const n = data.nutrition;
  const fromFit = isFromFit(data);
  // Only what is known. A meal from Fit may come without times, or with calories and protein and no more.
  const times = ([["prep", data.prepMinutes], ["cook", data.cookMinutes]] as const)
    .flatMap(([label, minutes]) => (numberOrNull(minutes) === null ? [] : [`${minutes} min ${label}`]));
  const facts = ([["calories", "", "cal"], ["proteinG", "g", "protein"], ["carbsG", "g", "carbs"], ["fatG", "g", "fat"], ["fiberG", "g", "fiber"], ["sodiumMg", "mg", "sodium"]] as const)
    .flatMap(([key, unit, label]) => {
      const value = numberOrNull(n?.[key]);
      return value === null ? [] : [{ label, text: `${value}${unit}` }];
    });

  return (
    <article className="surface-card p-4 sm:p-5">
      <h3 className="text-lg font-semibold leading-snug tracking-tight wrap-anywhere">{r.title}</h3>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {Boolean(data.prepMinutes || data.cookMinutes) && (
          <span className="badge">
            <Clock className="size-3 shrink-0" />
            {times.join(" · ")}
          </span>
        )}
        {data.servings != null && (
          <span className="badge">
            <Users className="size-3 shrink-0" />
            serves {data.servings}
          </span>
        )}
        {fromFit && (
          <span className="badge border-info-line bg-info-lo text-info">
            <Dumbbell className="size-3 shrink-0" />
            From Fit
          </span>
        )}
        {r.favorite && (
          <span className="badge border-brand-line bg-brand-lo text-brand">
            <Star className="size-3 shrink-0 fill-current" />
            favorite
          </span>
        )}
        {r.madeAt && (
          <span className="badge border-info-line bg-info-lo text-info">
            made {r.madeAt.toLocaleDateString("en-US", { month: "short", day: "numeric" })}
            {r.verdict && ` · ${labels[r.verdict]}`}
          </span>
        )}
      </div>

      {(data.kidAppeal || data.adultAppeal) && (
        <div className="mt-3.5 grid gap-1 rounded-xl bg-bg-2 px-3.5 py-2.5 text-sm text-text-2">
          {data.kidAppeal && <p><span className="font-medium text-text-1">Kids:</span> {data.kidAppeal}</p>}
          {data.adultAppeal && (
            <p>
              {data.kidAppeal && <span className="font-medium text-text-1">Adults: </span>}
              {data.adultAppeal}
            </p>
          )}
        </div>
      )}

      {ingredients.length > 0 && (
        <div className="mt-5">
          <h4 className={sectionLabel}>Ingredients</h4>
          <ul className="mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
            {ingredients.map((ing, i) => (
              <li key={i} className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-2.5 text-sm">
                <span className="font-mono text-[0.8rem] tabular-nums text-brand wrap-anywhere">{ing.quantity}</span>
                <span className={`wrap-anywhere ${ing.fromInventory ? "" : "text-warn"}`}>
                  {ing.name}
                  {!ing.fromInventory && " *"}
                </span>
              </li>
            ))}
          </ul>
          {ingredients.some((i) => !i.fromInventory) && (
            <p className="mt-2 text-xs text-warn">* not in inventory; pick it up at the store</p>
          )}
        </div>
      )}

      {/* Nutrition facts (per serving, estimate) */}
      {facts.length > 0 && (
        <div className="mt-5">
          <h4 className={sectionLabel}>
            Nutrition <span className="font-normal normal-case tracking-normal">· per serving, estimated</span>
          </h4>
          <dl className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
            {facts.map(({ label, text }) => (
              <div key={label} className="flex min-w-0 flex-col-reverse rounded-lg border border-line bg-bg-2 px-2.5 py-1.5">
                <dt className="text-xs text-text-3">{label}</dt>
                <dd className="font-mono text-sm font-semibold tabular-nums">{text}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {/* Steps grouped by section */}
      <details className="group/steps mt-4">
        <summary className={`${summaryReset} inline-flex min-h-9 items-center gap-1.5 rounded-md pr-2 text-sm font-medium text-brand`}>
          <ChevronRight className="size-4 transition-transform group-open/steps:rotate-90" />
          Cooking steps
        </summary>
        <div className="mt-2 grid gap-5">
          {sections.map((sec, si) => (
            <div key={si}>
              {sections.length > 1 && <h4 className={sectionLabel}>{sec.title}</h4>}
              <ol className="mt-2 grid gap-2.5">
                {sec.steps.map((s, i) => (
                  <li key={i} className="flex gap-3 text-[0.92rem] leading-relaxed">
                    <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border border-line bg-bg-3 font-mono text-xs font-medium tabular-nums text-text-2">{i + 1}</span>
                    <span className="min-w-0 wrap-anywhere">{s}</span>
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      </details>

      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-4">
        <form action={recipeFavoriteAction}>
          <input type="hidden" name="recipeId" value={r.id} />
          <button aria-pressed={r.favorite} className={`btn btn-sm ${r.favorite ? "border-brand-line bg-brand-lo text-brand" : "btn-secondary"}`}>
            <Star className={`size-3.5 ${r.favorite ? "fill-current" : ""}`} />
            Favorite
          </button>
        </form>
        <form action={recipeMadeAction} className="flex items-center gap-2">
          <input type="hidden" name="recipeId" value={r.id} />
          <select name="verdict" aria-label="How it went" defaultValue="" className="field-input min-h-[34px] w-auto py-1 text-[0.8rem] pointer-coarse:text-base">
            <option value="">verdict…</option>
            {VERDICTS.map((v) => <option key={v} value={v}>{labels[v]}</option>)}
          </select>
          <button className="btn btn-sm btn-secondary">Made it</button>
        </form>
        {/* Not for a recipe from Fit: it has it. */}
        {fit && !fromFit && <SendToFitButton recipeId={r.id} />}
        <form action={deleteRecipeAction} className="ml-auto">
          <input type="hidden" name="recipeId" value={r.id} />
          <button aria-label="Delete recipe" title="Delete recipe" className="btn btn-sm btn-ghost px-2.5 text-text-3 hover:text-bad">
            <Trash2 className="size-4" />
          </button>
        </form>
      </div>
    </article>
  );
}

const sectionLabel = "text-xs font-semibold uppercase tracking-wider text-text-3";
