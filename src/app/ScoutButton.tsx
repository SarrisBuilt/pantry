"use client";
import { useActionState } from "react";
import { RefreshCw } from "lucide-react";
import { refreshPricesAction, type ScoutActionResult } from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";
import { okText } from "./ui";

// Re-read price and stock for every saved product link. Slow, because it opens
// each page, so it shows live progress.
export function ScoutButton() {
  const [state, action, pending] = useActionState<ScoutActionResult | null, FormData>(
    refreshPricesAction,
    null,
  );
  const progress = useBotProgress(pending);

  return (
    <div className="grid w-full gap-2 sm:w-auto sm:max-w-sm">
      <form action={action} className="flex gap-2">
        <button disabled={pending} aria-busy={pending} className="btn btn-sm btn-secondary flex-1">
          <RefreshCw className={`size-3.5 ${pending ? "animate-spin" : ""}`} />
          {pending ? "Checking prices…" : "Refresh stale prices"}
        </button>
        <button disabled={pending} name="force" value="1" title="re-check everything, even fresh prices" className="btn btn-sm btn-ghost">
          Force all
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {state && <p role="status" className={`text-[0.8rem] ${okText(state.ok)}`}>{state.message}</p>}
    </div>
  );
}
