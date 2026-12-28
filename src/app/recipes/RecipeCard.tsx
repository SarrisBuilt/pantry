import type { Recipe } from "@prisma/client";
import { VERDICTS, verdictLabels } from "@/lib/meal-profile";
import type { GeneratedRecipe } from "@/lib/recipes";
import { recipeFavoriteAction, recipeMadeAction, deleteRecipeAction } from "../actions";
import { smallBtn } from "../ui";

type RecipeDisplay = Partial<GeneratedRecipe>;

export function recipeDisplay(r: Recipe): RecipeDisplay {
  return r.recipeJson as unknown as RecipeDisplay;
}

export function RecipeCard({ r, kids }: { r: Recipe; kids: number }) {
  const data = recipeDisplay(r);
  const labels = verdictLabels(kids);
  const ingredients = data.ingredients ?? [];
  const sections = data.stepSections ?? [];
  const n = data.nutrition;

  return (
    <div style={{ border: "1px solid #262629", borderRadius: 12, padding: "1rem 1.1rem", background: "#111" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: ".6rem", flexWrap: "wrap" }}>
        <h3 style={{ fontSize: "1rem", fontWeight: 700 }}>{r.title}</h3>
        <span style={{ color: "#7A7A7D", fontSize: ".8rem" }}>
          {`${data.prepMinutes ?? 0} min prep · ${data.cookMinutes ?? 0} min cook`}
          {data.servings != null && ` · serves ${data.servings}`}
        </span>
        {r.favorite && <span style={{ color: "#facc15", fontSize: ".8rem" }}>★ favorite</span>}
        {r.madeAt && (
          <span style={{ color: "#7A7A7D", fontSize: ".8rem" }}>
            made {r.madeAt.toLocaleDateString("en-US", { month: "short", day: "numeric" })}
            {r.verdict && ` · ${labels[r.verdict]}`}
          </span>
        )}
      </div>
      <p style={{ color: "#AAAAAD", fontSize: ".85rem", marginTop: ".3rem" }}>
        {data.kidAppeal && (
          <>
            <span style={{ color: "#7A7A7D" }}>Kids:</span> {data.kidAppeal}{" "}
            <span style={{ color: "#7A7A7D" }}>Adults:</span>{" "}
          </>
        )}
        {data.adultAppeal}
      </p>

      {ingredients.length > 0 && (
        <div style={{ marginTop: ".6rem" }}>
          <p style={sectionLabel}>Ingredients</p>
          <ul style={{ margin: ".35rem 0 0", padding: 0, listStyle: "none", display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(220px, 100%), 1fr))", gap: ".2rem .9rem" }}>
            {ingredients.map((ing, i) => (
              <li key={i} style={{ fontSize: ".85rem", display: "flex", gap: ".45rem", alignItems: "baseline" }}>
                <span style={{ color: "#92E393", minWidth: 64, fontVariantNumeric: "tabular-nums" }}>{ing.quantity}</span>
                <span style={{ color: ing.fromInventory ? "#EEEEF1" : "#f59e0b" }}>
                  {ing.name}
                  {!ing.fromInventory && " *"}
                </span>
              </li>
            ))}
          </ul>
          {ingredients.some((i) => !i.fromInventory) && (
            <p style={{ color: "#f59e0b", fontSize: ".75rem", marginTop: ".3rem" }}>* not in inventory; pick it up at the store</p>
          )}
        </div>
      )}

      {/* Nutrition facts (per serving, model estimate) */}
      {n && (
        <div style={{ marginTop: ".6rem" }}>
          <p style={sectionLabel}>Nutrition <span style={{ color: "#8A8A8E", textTransform: "none", letterSpacing: 0 }}>· per serving, estimated</span></p>
          <div style={{ display: "flex", gap: ".4rem", marginTop: ".35rem", flexWrap: "wrap" }}>
            {[
              [`${n.calories}`, "cal"],
              [`${n.proteinG}g`, "protein"],
              [`${n.carbsG}g`, "carbs"],
              [`${n.fatG}g`, "fat"],
              [`${n.fiberG}g`, "fiber"],
              [`${n.sodiumMg}mg`, "sodium"],
            ].map(([val, label]) => (
              <span key={label} style={{ background: "#1a1a1d", border: "1px solid #262629", borderRadius: 8, padding: ".25rem .55rem", fontSize: ".78rem" }}>
                <b style={{ color: "#EEEEF1", fontVariantNumeric: "tabular-nums" }}>{val}</b>{" "}
                <span style={{ color: "#7A7A7D" }}>{label}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Steps grouped by section */}
      <details style={{ marginTop: ".6rem" }}>
        <summary style={{ color: "#92E393", fontSize: ".85rem", cursor: "pointer" }}>steps</summary>
        <div style={{ display: "grid", gap: ".7rem", marginTop: ".5rem" }}>
          {sections.map((sec, si) => (
            <div key={si}>
              {sections.length > 1 && <p style={sectionLabel}>{sec.title}</p>}
              <ol style={{ margin: ".35rem 0 0 1.2rem", display: "grid", gap: ".3rem" }}>
                {sec.steps.map((s, i) => (
                  <li key={i} style={{ color: "#EEEEF1", fontSize: ".9rem" }}>{s}</li>
                ))}
              </ol>
            </div>
          ))}
        </div>
      </details>

      <div style={{ display: "flex", gap: ".5rem", marginTop: ".7rem", alignItems: "center", flexWrap: "wrap" }}>
        <form action={recipeFavoriteAction}>
          <input type="hidden" name="recipeId" value={r.id} />
          <button style={smallBtn}>{r.favorite ? "★ unfavorite" : "☆ favorite"}</button>
        </form>
        <form action={recipeMadeAction} style={{ display: "flex", gap: ".4rem", alignItems: "center" }}>
          <input type="hidden" name="recipeId" value={r.id} />
          <select name="verdict" aria-label="How it went" defaultValue="" style={{ ...smallBtn, padding: ".35rem .5rem" }}>
            <option value="">verdict…</option>
            {VERDICTS.map((v) => <option key={v} value={v}>{labels[v]}</option>)}
          </select>
          <button style={smallBtn}>made it</button>
        </form>
        <form action={deleteRecipeAction} style={{ marginLeft: "auto" }}>
          <input type="hidden" name="recipeId" value={r.id} />
          <button aria-label="Delete recipe" style={{ background: "none", border: "none", color: "#7A7A7D", cursor: "pointer", fontSize: ".9rem", padding: ".5rem .6rem", margin: "-.5rem -.6rem" }}>✕</button>
        </form>
      </div>
    </div>
  );
}

const sectionLabel: React.CSSProperties = {
  color: "#7A7A7D",
  fontSize: ".72rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: ".05em",
};
