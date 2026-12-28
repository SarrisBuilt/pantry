"use client";
import { useActionState, useEffect, useRef } from "react";
import { addItemAction, findMatchesAction, type AddItemResult } from "./actions";
import { submitKeeping } from "./submitKeeping";
import { btn, input, okColor, smallBtn } from "./ui";

export function AddItemForm({ stores, categoryOptions }: { stores: { id: number; label: string }[]; categoryOptions: string[] }) {
  const [state, action, pending] = useActionState<AddItemResult | null, FormData>(addItemAction, null);
  const formRef = useRef<HTMLFormElement>(null);
  // Cleared only once the item is in; a refused form keeps what was typed.
  useEffect(() => {
    if (state?.ok) formRef.current?.reset();
  }, [state]);
  return (
    <div style={{ display: "grid", gap: ".5rem" }}>
      <form ref={formRef} onSubmit={submitKeeping(action)} style={{ display: "flex", gap: ".5rem", flexWrap: "wrap", alignItems: "center" }}>
        <input
          name="productUrl"
          placeholder="Paste an Instacart product link"
          title="Open the product inside one store on instacart.com and copy its address. It is then looked up at your other stores."
          style={{ ...input, flex: "1 1 100%" }}
        />
        <input name="name" placeholder="Name (optional)" style={input} />
        <input name="defaultQty" type="number" min={1} max={99} defaultValue={1} title="quantity" style={{ ...input, width: 64 }} />
        <input name="cadenceDays" type="number" min={1} max={365} placeholder="every N days" title="restock cadence (optional)" style={{ ...input, width: 120 }} />
        <input name="category" list="category-options" autoComplete="off" placeholder="section (optional)" title="grocery section for grouping" style={{ ...input, width: 150 }} />
        <datalist id="category-options">
          {categoryOptions.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
        <select name="storeId" defaultValue="" title="only needed without a link" style={input}>
          <option value="">store (no link)</option>
          {stores.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
        <button disabled={pending} style={btn}>{pending ? "Adding…" : "Add"}</button>
      </form>
      {state && <div role="status" style={{ fontSize: ".8rem", color: okColor(state.ok) }}>{state.message}</div>}
    </div>
  );
}

// `last` is the item's latest store-finder line from the server. The page
// refreshes itself when a run ends (GlobalBotStatus), which brings the outcome.
export function FindAtStoresButton({ itemId, last }: { itemId: number; last: string | null }) {
  const [state, action, pending] = useActionState<AddItemResult | null, FormData>(findMatchesAction, null);
  const refused = state && !state.ok ? state.message : null;
  return (
    <div style={{ display: "grid", gap: ".3rem", marginTop: ".5rem" }}>
      <form action={action}>
        <input type="hidden" name="itemId" value={itemId} />
        <button disabled={pending} style={smallBtn}>Find at other stores</button>
      </form>
      {(refused || last) && (
        <div role="status" style={{ fontSize: ".75rem", color: refused ? okColor(false) : "#AAAAAD" }}>{refused ?? last}</div>
      )}
    </div>
  );
}
