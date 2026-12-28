"use client";
import { useActionState } from "react";
import type { StageResult } from "@/lib/pantry";
import { stageInstacartAction } from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";

// Fill one store's Instacart cart. It takes a minute or so, so a progress bar
// shows which item it is on. Reviewing and paying happen on Instacart.
export function StageButton({ storeId, label, count }: { storeId: number; label: string; count: number }) {
  const [state, action, pending] = useActionState<StageResult | null, FormData>(stageInstacartAction, null);
  const progress = useBotProgress(pending);

  return (
    <div style={{ display: "grid", gap: ".4rem" }}>
      <form action={action}>
        <input type="hidden" name="storeId" value={storeId} />
        <button
          disabled={pending}
          style={{
            background: pending ? "#3f3f46" : "#92E393",
            border: "none",
            borderRadius: 8,
            padding: ".55rem .9rem",
            color: pending ? "#fff" : "#0A0A0D",
            fontWeight: 600,
            cursor: pending ? "wait" : "pointer",
            width: "100%",
            textAlign: "center",
          }}
        >
          {pending ? `Filling ${label} cart…` : `Fill ${label} cart (${count})`}
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {state && (
        <p style={{ fontSize: ".82rem", color: state.ok ? "#92E393" : "#f87171", margin: 0 }}>
          {state.message}
          {state.cartUrl && (
            <>
              {" "}
              <a href={state.cartUrl} target="_blank" rel="noreferrer" style={{ color: "#60a5fa" }}>
                Review {label} cart →
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}
