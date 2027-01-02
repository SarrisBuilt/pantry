"use client";
import { useActionState } from "react";
import { Loader2, Send } from "lucide-react";
import { sendRecipeToFitAction, type RecipeActionResult } from "../actions";
import { okText } from "../ui";

export function SendToFitButton({ recipeId }: { recipeId: number }) {
  const [state, action, pending] = useActionState<RecipeActionResult | null, FormData>(sendRecipeToFitAction, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="recipeId" value={recipeId} />
      <button disabled={pending} aria-busy={pending} className="btn btn-sm btn-secondary">
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
        {pending ? "Sending…" : "Send to Fit"}
      </button>
      {state && !pending && <p role="status" className={`text-[0.8rem] wrap-anywhere ${okText(state.ok)}`}>{state.message}</p>}
    </form>
  );
}
