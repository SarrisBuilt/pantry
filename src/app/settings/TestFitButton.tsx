"use client";
import { useActionState } from "react";
import { Loader2, PlugZap } from "lucide-react";
import { okText } from "../ui";
import { testFitMcpAction, type StoreActionResult } from "./actions";

export function TestFitButton() {
  const [state, action, pending] = useActionState<StoreActionResult | null>(testFitMcpAction, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button disabled={pending} aria-busy={pending} className="btn btn-sm btn-secondary">
        {pending ? <Loader2 className="size-3.5 animate-spin" /> : <PlugZap className="size-3.5" />}
        {pending ? "Asking Fit…" : "Test connection"}
      </button>
      {state && !pending && <p role="status" className={`text-[0.84rem] wrap-anywhere ${okText(state.ok)}`}>{state.message}</p>}
    </form>
  );
}
