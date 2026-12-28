"use client";
import { useActionState } from "react";
import { refreshPricesAction, type ScoutActionResult } from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";

// Re-read price and stock for every saved product link. Slow, because it opens
// each page, so it shows live progress.
export function ScoutButton() {
  const [state, action, pending] = useActionState<ScoutActionResult | null, FormData>(
    refreshPricesAction,
    null,
  );
  const progress = useBotProgress(pending);

  return (
    <div style={{ display: "grid", gap: ".4rem" }}>
      <form action={action} style={{ display: "flex", gap: ".5rem" }}>
        <button
          disabled={pending}
          style={{
            background: pending ? "#3f3f46" : "#262629",
            border: "1px solid #333",
            borderRadius: 8,
            padding: ".55rem .9rem",
            color: "#fff",
            fontWeight: 600,
            cursor: pending ? "wait" : "pointer",
            flex: 1,
          }}
        >
          {pending ? "Checking prices…" : "Refresh stale prices"}
        </button>
        <button
          disabled={pending}
          name="force"
          value="1"
          title="re-check everything, even fresh prices"
          style={{
            background: "transparent",
            border: "1px solid #333",
            borderRadius: 8,
            padding: ".55rem .9rem",
            color: "#AAAAAD",
            cursor: pending ? "wait" : "pointer",
          }}
        >
          Force all
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {state && (
        <p style={{ fontSize: ".82rem", color: state.ok ? "#92E393" : "#f87171", margin: 0 }}>
          {state.message}
        </p>
      )}
    </div>
  );
}
