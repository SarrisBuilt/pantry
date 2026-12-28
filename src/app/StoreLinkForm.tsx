"use client";
import { useActionState } from "react";
import { saveMappingAction, type AddItemResult } from "./actions";
import { submitKeeping } from "./submitKeeping";
import { okText } from "./ui";

// One item's product link at one store. Blank removes the link.
export function StoreLinkForm({
  itemId,
  store,
  externalRef,
  children,
}: {
  itemId: number;
  store: { id: number; label: string };
  externalRef: string;
  children?: React.ReactNode;
}) {
  const [state, action, pending] = useActionState<AddItemResult | null, FormData>(saveMappingAction, null);
  return (
    <form onSubmit={submitKeeping(action)} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="itemId" value={itemId} />
      <input type="hidden" name="storeId" value={store.id} />
      <span className={`basis-full text-[0.8rem] font-medium wrap-anywhere sm:basis-24 ${externalRef ? "text-text-1" : "text-text-3"}`}>{store.label}</span>
      <input
        // Remount when the saved link changes, so the box shows what was stored.
        key={externalRef}
        name="externalRef"
        defaultValue={externalRef}
        placeholder="Instacart product link"
        aria-label={`${store.label} product link`}
        className="field-input min-w-[140px] flex-1 text-[0.8rem] pointer-coarse:text-base"
      />
      <button disabled={pending} className="btn btn-sm btn-secondary">{pending ? "Saving…" : "Save"}</button>
      {children}
      {state && <span role="status" className={`basis-full text-xs ${okText(state.ok)}`}>{state.message}</span>}
    </form>
  );
}
