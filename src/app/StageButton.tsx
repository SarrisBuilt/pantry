"use client";
import { useActionState } from "react";
import { ExternalLink, ShoppingCart } from "lucide-react";
import type { StageResult } from "@/lib/pantry";
import { stageInstacartAction } from "./actions";
import { useBotProgress, BotProgressBar } from "./BotProgress";
import { okText } from "./ui";

// Fill one store's Instacart cart. It takes a minute or so, so a progress bar
// shows which item it is on. Reviewing and paying happen on Instacart.
export function StageButton({ storeId, label, count }: { storeId: number; label: string; count: number }) {
  const [state, action, pending] = useActionState<StageResult | null, FormData>(stageInstacartAction, null);
  const progress = useBotProgress(pending);

  return (
    <div className="surface-raised grid content-start gap-3 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 font-medium wrap-anywhere">{label}</span>
        <span className="badge shrink-0 border-brand-line bg-brand-lo text-brand">
          <span className="font-mono tabular-nums">{count}</span> {count === 1 ? "item" : "items"}
        </span>
      </div>
      <form action={action}>
        <input type="hidden" name="storeId" value={storeId} />
        <button disabled={pending} aria-busy={pending} className="btn btn-primary w-full">
          <ShoppingCart className="size-4 shrink-0" />
          {pending ? `Filling ${label} cart…` : `Fill ${label} cart`}
        </button>
      </form>
      {pending && progress && <BotProgressBar progress={progress} />}
      {state && (
        <div role="status" className={`grid gap-2 text-[0.8rem] ${okText(state.ok)}`}>
          <p>{state.message}</p>
          {state.cartUrl && (
            <a href={state.cartUrl} target="_blank" rel="noreferrer" className="btn btn-sm btn-secondary justify-self-start">
              Review {label} cart
              <ExternalLink className="size-3.5 shrink-0" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}
