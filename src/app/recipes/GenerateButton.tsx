"use client";
import { useActionState, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import type { AiChoice } from "@/lib/ai";
import { generateRecipesAction, type RecipeActionResult } from "../actions";
import { fieldsKey, ModelFields, ProviderOptions } from "../ModelFields";
import { submitKeeping } from "../submitKeeping";
import { okText } from "../ui";

// A batch takes up to a minute, so this needs a pending state, not a plain form.
/** `ai`: the household's own choice and every other one it has on, or null when there is none to use. */
export function GenerateButton({ ai }: { ai: (AiChoice & { choices: AiChoice[] }) | null }) {
  const [state, action, pending] = useActionState<RecipeActionResult | null, FormData>(
    generateRecipesAction,
    null,
  );
  // Another provider for one batch. Null: the household's own.
  const [picked, setPicked] = useState<string | null>(null);
  const choice = ai && (ai.choices.find((c) => c.key === picked) ?? ai);

  return (
    <div className="grid gap-2">
      <form onSubmit={submitKeeping(action)} className="flex flex-wrap items-end gap-3">
        {ai && choice && (
          <>
            {ai.choices.length > 1 ? (
              <label className="field w-full sm:w-52">
                Provider
                <select name="choice" value={choice.key} onChange={(e) => setPicked(e.target.value)} disabled={pending} className="field-input">
                  <ProviderOptions options={ai.choices} />
                </select>
              </label>
            ) : (
              <input type="hidden" name="choice" value={choice.key} />
            )}
            <div className="w-full sm:w-96">
              <ModelFields key={fieldsKey(choice, "recipe")} choice={choice} role="recipe" names={{ model: "model", effort: "effort" }} disabled={pending} />
            </div>
          </>
        )}
        <button disabled={pending || !ai} aria-busy={pending} className="btn btn-primary w-full sm:w-auto">
          {pending ? <Loader2 className="size-4 shrink-0 animate-spin" /> : <Sparkles className="size-4 shrink-0" />}
          {pending ? "Thinking about dinner… (about a minute)" : "What can we make tonight?"}
        </button>
      </form>
      {state && !pending && <p role="status" className={`text-sm wrap-anywhere ${okText(state.ok)}`}>{state.message}</p>}
    </div>
  );
}
