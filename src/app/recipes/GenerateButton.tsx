"use client";
import { useActionState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { AiChoice } from "@/lib/ai";
import { generateRecipesAction, type RecipeActionResult } from "../actions";
import { submitKeeping } from "../submitKeeping";
import { okText } from "../ui";

// A batch takes up to a minute, so this needs a pending state, not a plain form.
/** `ai`: the household's AI choice, or null when there is none to use. */
export function GenerateButton({ ai }: { ai: AiChoice | null }) {
  const [state, action, pending] = useActionState<RecipeActionResult | null, FormData>(
    generateRecipesAction,
    null,
  );

  return (
    <div className="grid gap-2">
      <form onSubmit={submitKeeping(action)} className="flex flex-wrap items-end gap-3">
        {ai && (
          <>
            <input type="hidden" name="choice" value={ai.key} />
            <label className="field w-full sm:w-64">
              Model
              {/* Starts over when the saved default changes. */}
              <select key={`${ai.key} ${ai.recipeModel}`} name="model" defaultValue={ai.recipeModel} disabled={pending} className="field-input">
                {ai.models.map((m) => <option key={m}>{m}</option>)}
              </select>
            </label>
          </>
        )}
        <button disabled={pending || !ai} aria-busy={pending} className="btn btn-primary w-full sm:w-auto">
          {pending ? <Loader2 className="size-4 shrink-0 animate-spin" /> : <Sparkles className="size-4 shrink-0" />}
          {pending ? "Thinking about dinner… (about a minute)" : "What can we make tonight?"}
        </button>
      </form>
      {state && !pending && <p role="status" className={`text-sm ${okText(state.ok)}`}>{state.message}</p>}
    </div>
  );
}
