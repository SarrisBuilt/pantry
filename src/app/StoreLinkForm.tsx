"use client";
import { useActionState } from "react";
import { saveMappingAction, type AddItemResult } from "./actions";
import { submitKeeping } from "./submitKeeping";
import { input, okColor, smallBtn } from "./ui";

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
    <form onSubmit={submitKeeping(action)} style={{ display: "flex", gap: ".4rem", alignItems: "center", flexWrap: "wrap" }}>
      <input type="hidden" name="itemId" value={itemId} />
      <input type="hidden" name="storeId" value={store.id} />
      <span style={{ width: 90, fontSize: ".78rem", color: externalRef ? "#EEEEF1" : "#7A7A7D", overflowWrap: "anywhere" }}>{store.label}</span>
      <input
        // Remount when the saved link changes, so the box shows what was stored.
        key={externalRef}
        name="externalRef"
        defaultValue={externalRef}
        placeholder="Instacart product link"
        aria-label={`${store.label} product link`}
        style={{ ...input, flex: 1, minWidth: 140, fontSize: ".78rem" }}
      />
      <button disabled={pending} style={smallBtn}>{pending ? "Saving…" : "Save"}</button>
      {children}
      {state && <span role="status" style={{ flexBasis: "100%", fontSize: ".75rem", color: okColor(state.ok) }}>{state.message}</span>}
    </form>
  );
}
