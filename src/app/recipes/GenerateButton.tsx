"use client";
import { useActionState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { generateRecipesAction, type RecipeActionResult } from "../actions";
import { okText } from "../ui";

// A batch takes up to a minute, so this needs a pending state, not a plain form.
export function GenerateButton({ enabled }: { enabled: boolean }) {
  const [state, action, pending] = useActionState<RecipeActionResult | null>(
    generateRecipesAction,
    null,
  );

  return (
    <div className="grid gap-2">
      <form action={action}>
        <button disabled={pending || !enabled} aria-busy={pending} className="btn btn-primary w-full sm:w-auto">
          {pending ? <Loader2 className="size-4 shrink-0 animate-spin" /> : <Sparkles className="size-4 shrink-0" />}
          {pending ? "Thinking about dinner… (about a minute)" : "What can we make tonight?"}
        </button>
      </form>
      {state && !pending && <p role="status" className={`text-sm ${okText(state.ok)}`}>{state.message}</p>}
    </div>
  );
}
