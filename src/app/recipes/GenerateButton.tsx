"use client";
import { useActionState } from "react";
import { generateRecipesAction, type RecipeActionResult } from "../actions";

// A batch takes up to a minute, so this needs a pending state, not a plain form.
export function GenerateButton({ enabled }: { enabled: boolean }) {
  const [state, action, pending] = useActionState<RecipeActionResult | null>(
    generateRecipesAction,
    null,
  );

  return (
    <div style={{ display: "grid", gap: ".4rem" }}>
      <form action={action}>
        <button
          disabled={pending || !enabled}
          style={{
            background: pending || !enabled ? "#3f3f46" : "#92E393",
            border: "none",
            borderRadius: 8,
            padding: ".6rem 1rem",
            color: pending || !enabled ? "#a1a1aa" : "#0A0A0D",
            fontWeight: 700,
            cursor: pending ? "wait" : enabled ? "pointer" : "not-allowed",
          }}
        >
          {pending ? "Thinking about dinner… (about a minute)" : "What can we make tonight?"}
        </button>
      </form>
      {state && !pending && (
        <p style={{ color: state.ok ? "#92E393" : "#f87171", fontSize: ".85rem" }}>{state.message}</p>
      )}
    </div>
  );
}
